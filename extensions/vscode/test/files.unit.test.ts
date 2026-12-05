import { describe, expect, it } from "vitest";
import {
  NO_SFTP_MESSAGE,
  RemoteFsError,
  canWrite,
  classifyError,
  expandHome,
  isNoSftpError,
  isWithin,
  joinRemote,
  normalizeRemotePath,
  parseIdOutput,
  protectedReason,
  safeLocalJoin,
  shellQuote,
  toRemoteFsError,
} from "../src/features/filesRemote";

describe("normalizeRemotePath", () => {
  it.each([
    ["/", "/"],
    ["", "/"],
    ["/a/b/", "/a/b"],
    ["/a//b///c", "/a/b/c"],
    ["/a/./b/../c", "/a/c"],
    ["/../../etc", "/etc"],
    ["//srv", "/srv"],
    ["relative/x", "/relative/x"],
    ["/with space/ünï", "/with space/ünï"],
    ["/back\\slash", "/back\\slash"],
  ])("%j → %j", (input, out) => {
    expect(normalizeRemotePath(input)).toBe(out);
  });
  it("rejects NUL bytes", () => {
    expect(() => normalizeRemotePath("/a\0b")).toThrow(RemoteFsError);
  });
});

describe("path helpers", () => {
  it("expandHome", () => {
    expect(expandHome("~", "/home/dev")).toBe("/home/dev");
    expect(expandHome("~/x/../y", "/home/dev")).toBe("/home/dev/y");
    expect(expandHome(" /srv/www/ ", "/home/dev")).toBe("/srv/www");
  });
  it("joinRemote refuses escaping names", () => {
    expect(joinRemote("/", "a")).toBe("/a");
    expect(joinRemote("/x", "a b")).toBe("/x/a b");
    for (const bad of ["", ".", "..", "a/b", "x\0"]) expect(() => joinRemote("/x", bad)).toThrow(RemoteFsError);
  });
  it("isWithin", () => {
    expect(isWithin("/a/b", "/a")).toBe(true);
    expect(isWithin("/a", "/a")).toBe(true);
    expect(isWithin("/ab", "/a")).toBe(false);
    expect(isWithin("/anything", "/")).toBe(true);
  });
  it("protectedReason refuses /, home and its parents", () => {
    expect(protectedReason("/", "/home/dev")).toMatch(/root/);
    expect(protectedReason("/home/dev/", "/home/dev")).toMatch(/home directory/);
    expect(protectedReason("/home", "/home/dev")).toMatch(/parent/);
    expect(protectedReason("/home/dev/x", "/home/dev")).toBeUndefined();
    expect(protectedReason("/tmp/x", undefined)).toBeUndefined();
    expect(protectedReason("/home/../", "/home/dev")).toMatch(/root/);
  });
  it("shellQuote", () => {
    expect(shellQuote("a b")).toBe("'a b'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("$(rm -rf /)")).toBe("'$(rm -rf /)'");
  });
  it("safeLocalJoin blocks traversal on each platform", () => {
    expect(safeLocalJoin("/tmp/d", "ok.txt", "linux")).toBe("/tmp/d/ok.txt");
    expect(safeLocalJoin("/tmp/d", "..", "linux")).toBeUndefined();
    expect(safeLocalJoin("/tmp/d", "a\\b", "linux")).toBe("/tmp/d/a\\b"); // a valid Linux name
    expect(safeLocalJoin("C:\\d", "..\\..\\evil", "win32")).toBeUndefined();
    expect(safeLocalJoin("C:\\d", "c:evil", "win32")).toBeUndefined();
    expect(safeLocalJoin("C:\\d", "CON", "win32")).toBeUndefined();
    expect(safeLocalJoin("C:\\d", "fine.txt", "win32")).toBe("C:\\d\\fine.txt");
  });
});

describe("error mapping", () => {
  const sftpErr = (code: number, message: string) => Object.assign(new Error(message), { code });
  it.each([
    [sftpErr(2, "No such file"), "FileNotFound"],
    [sftpErr(3, "Permission denied"), "NoPermissions"],
    [sftpErr(11, "File already exists"), "FileExists"],
    [sftpErr(4, "Failure"), "Unknown"],
    [sftpErr(7, "Connection lost"), "Unavailable"],
    [Object.assign(new Error("x"), { code: "ENOENT" }), "FileNotFound"],
    [Object.assign(new Error("x"), { code: "EACCES" }), "NoPermissions"],
    [Object.assign(new Error("x"), { code: "EEXIST" }), "FileExists"],
    [Object.assign(new Error("x"), { code: "ENOTDIR" }), "FileNotADirectory"],
    [Object.assign(new Error("x"), { code: "EISDIR" }), "FileIsADirectory"],
    [new Error("No response from server"), "Unavailable"],
    [new Error("Unable to start subsystem: sftp"), "Unavailable"],
    [new RemoteFsError("Cancelled", "Cancelled"), "Cancelled"],
    [new Error("something odd"), "Unknown"],
  ] as const)("%s → %s", (err, kind) => {
    expect(classifyError(err)).toBe(kind);
  });
  it("detects missing SFTP subsystems", () => {
    expect(isNoSftpError(new Error("Unable to start subsystem: sftp"))).toBe(true);
    expect(isNoSftpError(new Error("SFTP subsystem is not available on this server"))).toBe(true);
    expect(isNoSftpError(new Error("No such file"))).toBe(false);
    expect(toRemoteFsError(new Error("Unable to start subsystem: sftp")).message).toBe(NO_SFTP_MESSAGE);
  });
  it("names the path in messages", () => {
    const e = toRemoteFsError(Object.assign(new Error("Permission denied"), { code: 3 }), "/etc/shadow");
    expect(e.kind).toBe("NoPermissions");
    expect(e.message).toContain("/etc/shadow");
  });
});

describe("permissions", () => {
  const me = { uid: 1000, gids: [1000, 27], exact: true };
  it("canWrite", () => {
    expect(canWrite({ mode: 0o100644, uid: 1000, gid: 1000 }, me)).toBe(true);
    expect(canWrite({ mode: 0o100444, uid: 1000, gid: 1000 }, me)).toBe(false);
    expect(canWrite({ mode: 0o100664, uid: 0, gid: 27 }, me)).toBe(true);
    expect(canWrite({ mode: 0o100664, uid: 0, gid: 5 }, me)).toBe(false);
    expect(canWrite({ mode: 0o100666, uid: 0, gid: 0 }, me)).toBe(true);
    expect(canWrite({ mode: 0o100644, uid: 0, gid: 0 }, me)).toBe(false);
    expect(canWrite({ mode: 0o100400, uid: 5, gid: 5 }, { uid: 0, gids: [0], exact: true })).toBe(true);
    expect(canWrite({ mode: 0o100664, uid: 0, gid: 5 }, { ...me, exact: false })).toBe(true);
  });
  it("parseIdOutput", () => {
    expect(parseIdOutput("1000\n1000 27 100\n")).toEqual({ uid: 1000, gids: [1000, 27, 100], exact: true });
    expect(parseIdOutput("oops")).toBeUndefined();
  });
});
