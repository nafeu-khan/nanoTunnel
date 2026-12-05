// Integration test against the dev sshd (dev/sshd/run.sh; run with NT_NET=host):
//   127.0.0.1:2222 dev/dev with SFTP, 127.0.0.1:2223 without SFTP.
// Uses a minimal Connection built straight on ssh2, so it does not depend on src/core.
// Skipped when the servers are not reachable.
import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest";
import * as net from "node:net";
import { randomBytes } from "node:crypto";
import { Client, type SFTPWrapper } from "ssh2";
import { NO_SFTP_MESSAGE, RemoteFs, RemoteFsError, copyBetween, toRemoteFsError, type ExecFn } from "../src/features/filesRemote";

const HOST = process.env.NT_SSHD_HOST ?? "127.0.0.1";

function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port, timeout: 1500 });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    s.once("timeout", () => (s.destroy(), resolve(false)));
  });
}

interface MiniConn {
  client: Client;
  sftp(): Promise<SFTPWrapper>;
  exec: ExecFn;
}

function connect(port: number): Promise<MiniConn> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    client.once("error", reject);
    client.once("ready", () => {
      let sftpP: Promise<SFTPWrapper> | undefined;
      resolve({
        client,
        sftp: () => (sftpP ??= new Promise((res, rej) => client.sftp((err, s) => (err ? rej(err) : res(s))))),
        exec: (cmd, opts) =>
          new Promise((res, rej) => {
            client.exec(cmd, (err, ch) => {
              if (err) return rej(err);
              let stdout = "";
              let stderr = "";
              const t = setTimeout(() => (ch.close(), rej(new Error("exec timeout"))), opts?.timeoutMs ?? 30_000);
              ch.on("data", (d: Buffer) => (stdout += d.toString()));
              ch.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
              ch.on("close", (code: number | null) => (clearTimeout(t), res({ code, stdout, stderr })));
            });
          }),
      });
    });
    client.connect({ host: HOST, port, username: "dev", password: "dev", readyTimeout: 10_000 });
  });
}

// Probed once (no top-level await under CommonJS); tests skip themselves when the servers are down.
const upP = Promise.all([reachable(2222), reachable(2223)]).then(([a, b]) => a && b);
let up = false;
const it = (name: string, fn: () => Promise<void>, timeout = 60_000) =>
  vitestIt(name, async (ctx) => {
    if (!up) return ctx.skip();
    await fn();
  }, timeout);

describe("RemoteFs against dev sshd", () => {
  let conn: MiniConn;
  let fs: RemoteFs; // with exec (server-side rm/cp)
  let sftpOnly: RemoteFs; // SFTP-only paths
  let base: string;
  let outside: string;

  beforeAll(async () => {
    up = await upP;
    if (!up) return;
    conn = await connect(2222);
    const sftp = await conn.sftp();
    fs = new RemoteFs(sftp, conn.exec);
    sftpOnly = new RemoteFs(sftp);
    const tag = randomBytes(4).toString("hex");
    base = `/tmp/nt-files-it-${tag}`;
    outside = `/tmp/nt-files-outside-${tag}`;
    await fs.createDirectory(base);
    await fs.createDirectory(outside);
    await fs.writeFile(`${outside}/keep.txt`, Buffer.from("keep me"), { create: true, overwrite: false });
  });

  afterAll(async () => {
    if (!conn) return;
    await conn.exec(`rm -rf -- '${base}' '${outside}'`).catch(() => undefined);
    conn.client.end();
  });

  it("knows home and identity", async () => {
    expect(await fs.home()).toBe("/home/dev");
    const id = await fs.identity();
    expect(id?.exact).toBe(true);
    expect(id?.uid).toBeGreaterThan(0);
  });

  it("create / read / write with VS Code flags", async () => {
    const f = `${base}/a.txt`;
    expect((await fs.writeFile(f, Buffer.from("hello"), { create: true, overwrite: false })).created).toBe(true);
    expect(Buffer.from(await fs.readFile(f)).toString()).toBe("hello");
    await expect(fs.writeFile(f, Buffer.from("x"), { create: true, overwrite: false })).rejects.toMatchObject({ kind: "FileExists" });
    await expect(fs.writeFile(`${base}/missing.txt`, Buffer.from("x"), { create: false, overwrite: true })).rejects.toMatchObject({ kind: "FileNotFound" });
    await expect(fs.writeFile(`${base}/no/parent.txt`, Buffer.from("x"), { create: true, overwrite: true })).rejects.toMatchObject({ kind: "FileNotFound" });
    await fs.writeFile(f, Buffer.from("hi"), { create: false, overwrite: true });
    expect(Buffer.from(await fs.readFile(f)).toString()).toBe("hi"); // truncated
    await expect(fs.writeFile(base, Buffer.from("x"), { create: true, overwrite: true })).rejects.toMatchObject({ kind: "FileIsADirectory" });
    await expect(fs.readFile(`${base}/nope`)).rejects.toMatchObject({ kind: "FileNotFound" });
    const st = await fs.stat(f);
    expect(st).toMatchObject({ kind: "file", symlink: false, size: 2 });
  });

  it("round-trips a multi-chunk binary file", async () => {
    const data = randomBytes(3 * 1024 * 1024 + 12345);
    let progressed = 0;
    await fs.writeFile(`${base}/big.bin`, data, { create: true, overwrite: true }, { onProgress: (n) => (progressed += n) });
    expect(progressed).toBe(data.length);
    const back = Buffer.from(await fs.readFile(`${base}/big.bin`));
    expect(back.equals(data)).toBe(true);
  });

  it("cancels a transfer", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(fs.readFile(`${base}/big.bin`, { signal: ac.signal })).rejects.toMatchObject({ kind: "Cancelled" });
  });

  it("directories, readDirectory and symlink stat", async () => {
    await fs.createDirectory(`${base}/d`);
    await expect(fs.createDirectory(`${base}/d`)).rejects.toMatchObject({ kind: "FileExists" });
    await expect(fs.createDirectory(`${base}/x/y`)).rejects.toMatchObject({ kind: "FileNotFound" });
    await conn.exec(`ln -s '${outside}' '${base}/d/link-dir' && ln -s '${base}/nowhere' '${base}/d/broken'`);
    const entries = new Map(await fs.readDirectory(`${base}/d`));
    expect(entries.get("link-dir")).toMatchObject({ kind: "directory", symlink: true });
    expect(entries.get("broken")).toMatchObject({ kind: "unknown", symlink: true });
    expect(await fs.stat(`${base}/d/link-dir`)).toMatchObject({ kind: "directory", symlink: true });
    await fs.delete(`${base}/d`, { recursive: true });
  });

  it("rename with and without overwrite", async () => {
    await fs.writeFile(`${base}/r1`, Buffer.from("one"), { create: true, overwrite: true });
    await fs.writeFile(`${base}/r2`, Buffer.from("two"), { create: true, overwrite: true });
    await expect(fs.rename(`${base}/r1`, `${base}/r2`, { overwrite: false })).rejects.toMatchObject({ kind: "FileExists" });
    await fs.rename(`${base}/r1`, `${base}/r2`, { overwrite: true });
    expect(Buffer.from(await fs.readFile(`${base}/r2`)).toString()).toBe("one");
    expect(await fs.exists(`${base}/r1`)).toBeUndefined();
    await fs.rename(`${base}/r2`, `${base}/r3`, { overwrite: false });
    expect(await fs.exists(`${base}/r3`)).toBeDefined();
    // folder onto existing folder with overwrite
    await fs.createDirectory(`${base}/rd1`);
    await fs.writeFile(`${base}/rd1/f`, Buffer.from("f"), { create: true, overwrite: false });
    await fs.createDirectory(`${base}/rd2`);
    await fs.writeFile(`${base}/rd2/g`, Buffer.from("g"), { create: true, overwrite: false });
    await fs.rename(`${base}/rd1`, `${base}/rd2`, { overwrite: true });
    expect((await fs.readDirectory(`${base}/rd2`)).map(([n]) => n)).toEqual(["f"]);
    await expect(fs.rename(`${base}/rd2`, `${base}/rd2/inside`, { overwrite: false })).rejects.toThrow(/into itself/);
  });

  it("copy: server-side and streamed, keeping symlinks as links", async () => {
    await fs.createDirectory(`${base}/c`);
    await fs.writeFile(`${base}/c/f.txt`, Buffer.from("copy me"), { create: true, overwrite: false });
    await conn.exec(`ln -s '${outside}' '${base}/c/out'`);
    for (const [impl, name] of [
      [fs, "c-exec"],
      [sftpOnly, "c-sftp"],
    ] as const) {
      await impl.copy(`${base}/c`, `${base}/${name}`, { overwrite: false });
      expect(Buffer.from(await impl.readFile(`${base}/${name}/f.txt`)).toString()).toBe("copy me");
      expect(await impl.exists(`${base}/${name}/out`)).toMatchObject({ symlink: true });
      await expect(impl.copy(`${base}/c`, `${base}/${name}`, { overwrite: false })).rejects.toMatchObject({ kind: "FileExists" });
    }
    await expect(fs.copy(`${base}/c`, `${base}/c/sub`, { overwrite: false })).rejects.toThrow(/into itself/);
  });

  it("copies between two sessions (cross-server path), skipping symlinked folders", async () => {
    const other = await connect(2222);
    try {
      const dst = new RemoteFs(await other.sftp(), other.exec);
      await copyBetween(fs, `${base}/c`, dst, `${base}/c-x`, { overwrite: false });
      expect(Buffer.from(await dst.readFile(`${base}/c-x/f.txt`)).toString()).toBe("copy me");
      expect(await dst.exists(`${base}/c-x/out`)).toBeUndefined();
      await expect(copyBetween(fs, `${base}/c`, dst, `${base}/c-x`, { overwrite: false })).rejects.toMatchObject({ kind: "FileExists" });
      await copyBetween(fs, `${base}/c/f.txt`, dst, `${base}/c-x`, { overwrite: true });
      expect(await dst.stat(`${base}/c-x`)).toMatchObject({ kind: "file", size: 7 });
    } finally {
      other.client.end();
    }
  });

  for (const which of ["exec rm -rf", "SFTP walk"] as const) {
    it(`recursive delete (${which}) never follows a symlink to an outside folder`, async () => {
      const impl = which === "SFTP walk" ? sftpOnly : fs;
      const t = `${base}/del-${which === "SFTP walk" ? "sftp" : "exec"}`;
      await impl.createDirectory(t);
      await impl.createDirectory(`${t}/sub`);
      await impl.writeFile(`${t}/sub/x.txt`, Buffer.from("x"), { create: true, overwrite: false });
      await conn.exec(`ln -s '${outside}' '${t}/sub/escape' && ln -s '${outside}/keep.txt' '${t}/file-link'`);
      await expect(impl.delete(t, { recursive: false })).rejects.toThrow(/not empty/);
      await impl.delete(t, { recursive: true });
      expect(await impl.exists(t)).toBeUndefined();
      expect(Buffer.from(await impl.readFile(`${outside}/keep.txt`)).toString()).toBe("keep me");
    });
  }

  it("delete of a symlink removes only the link", async () => {
    await conn.exec(`ln -s '${outside}' '${base}/lnk'`);
    await fs.delete(`${base}/lnk`, { recursive: true });
    expect(await fs.exists(`${base}/lnk`)).toBeUndefined();
    expect(await fs.exists(`${outside}/keep.txt`)).toBeDefined();
  });

  it("refuses /, home and parents of home", async () => {
    for (const impl of [fs, sftpOnly]) {
      await expect(impl.delete("/", { recursive: true })).rejects.toThrow(/root directory/);
      await expect(impl.delete("/home/dev", { recursive: true })).rejects.toThrow(/home directory/);
      await expect(impl.delete("/home/dev/", { recursive: true })).rejects.toThrow(/home directory/);
      await expect(impl.delete("/home", { recursive: true })).rejects.toThrow(/parent of your home/);
      await expect(impl.rename("/home/dev", "/tmp/stolen-home", { overwrite: false })).rejects.toThrow(/home directory/);
      await impl.writeFile(`${base}/f-${impl === fs ? 1 : 2}`, Buffer.from("x"), { create: true, overwrite: true });
      await expect(impl.rename(`${base}/f-${impl === fs ? 1 : 2}`, "/home/dev", { overwrite: true })).rejects.toThrow(/home directory/);
    }
    expect(await fs.exists("/home/dev")).toBeDefined();
  });

  it("maps permission errors", async () => {
    await expect(fs.writeFile("/etc/nt-should-not-exist", Buffer.from("x"), { create: true, overwrite: false })).rejects.toMatchObject({ kind: "NoPermissions" });
    await expect(sftpOnly.delete("/etc/hostname", { recursive: false })).rejects.toMatchObject({ kind: "NoPermissions" });
  });
});

describe("server without SFTP (:2223)", () => {
  beforeAll(async () => {
    up = await upP;
  });
  it("fails with the clear no-SFTP message", async () => {
    const conn = await connect(2223);
    try {
      const err = await conn.sftp().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeDefined();
      const mapped = toRemoteFsError(err);
      expect(mapped).toBeInstanceOf(RemoteFsError);
      expect(mapped.kind).toBe("Unavailable");
      expect(mapped.message).toBe(NO_SFTP_MESSAGE);
    } finally {
      conn.client.end();
    }
  });
});
