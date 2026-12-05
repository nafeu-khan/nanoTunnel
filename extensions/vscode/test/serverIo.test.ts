// Plain JSON/CSV formats and backup mapping, mirroring src-tauri/src/serverio.rs and backup.rs tests.
import { describe, expect, it } from "vitest";
import type { ServerProfile } from "../src/core/types";
import {
  buildBackupJson,
  csvRecords,
  exportCsv,
  exportJson,
  fromDesktop,
  mergeServers,
  parseBackupJson,
  parseServers,
  sameEndpoint,
  toDesktop,
} from "../src/features/serverIo";

const srv = (id: string, name: string, host = "h", extra: Partial<ServerProfile> = {}): ServerProfile => ({ id, name, host, port: 22, user: "root", auth: "password", ...extra });

describe("plain JSON", () => {
  it("bare array", () => {
    const l = parseServers('[{"name":"web","host":"10.0.0.1","port":2222,"user":"deploy"},{"host":"db","port":"22","user":"pg"}]').servers;
    expect(l.length).toBe(2);
    expect([l[0].name, l[0].host, l[0].port, l[0].user]).toEqual(["web", "10.0.0.1", 2222, "deploy"]);
    expect(l[1].name).toBe("db");
    expect(l[1].port).toBe(22);
    expect(l[0].id).not.toBe(l[1].id);
    expect(l[0].id.length).toBe(36);
  });

  it("export round trip remaps jumpVia; keyPath and agent survive", () => {
    const b = srv("old-b", "B", "b.example", { jumpVia: "old-a", auth: "key", keyRef: { path: "/k/id" } });
    const c = srv("old-c", "C", "c.example", { jumpVia: "gone", auth: "agent" });
    const text = exportJson([srv("old-a", "A", "a.example"), b, c]);
    expect(JSON.parse(text).format).toBe("nanotunnel-servers");
    const l = parseServers(text).servers;
    expect(l.length).toBe(3);
    expect(l[0].id).not.toBe("old-a");
    expect(l[1].jumpVia).toBe(l[0].id);
    expect(l[1].keyRef?.path).toBe("/k/id");
    expect(l[1].auth).toBe("key");
    expect(l[2].jumpVia).toBeUndefined();
    expect(l[2].auth).toBe("agent");
  });

  it("errors", () => {
    expect(() => parseServers('[{"name":"x","user":"u"}]')).toThrow(/no host/);
    expect(() => parseServers('[{"host":"h","user":"u","port":70000}]')).toThrow(/bad port/);
    expect(() => parseServers('{"foo":1}')).toThrow();
    expect(() => parseServers("[]")).toThrow();
  });

  it("skips non-SSH desktop entries", () => {
    const r = parseServers('[{"host":"h","user":"u"},{"name":"tty","host":"","user":"","protocol":"serial"}]');
    expect(r.servers.length).toBe(1);
    expect(r.skipped).toBe(1);
  });
});

describe("CSV", () => {
  it("quoted fields, BOM, CRLF", () => {
    const text = '﻿name,host,port,user,keyPath,group\r\n"web, prod",10.0.0.1,2222,deploy,"/home/me/My Keys/id",prod\r\n\r\n"say ""hi""",h2,,root,,\r\n';
    const l = parseServers(text).servers;
    expect(l.length).toBe(2);
    expect(l[0].name).toBe("web, prod");
    expect(l[0].port).toBe(2222);
    expect(l[0].keyRef?.path).toBe("/home/me/My Keys/id");
    expect(l[0].auth).toBe("key");
    expect(l[0].group).toBe("prod");
    expect(l[1].name).toBe('say "hi"');
    expect(l[1].port).toBe(22);
    expect(l[1].keyRef).toBeUndefined();
  });

  it("multi-line field and column order", () => {
    const l = parseServers('user,Host,name\nroot,h1,"two\nlines"\nadmin,h2,n2').servers;
    expect(l[0].name).toBe("two\nlines");
    expect([l[1].host, l[1].user]).toEqual(["h2", "admin"]);
  });

  it("errors", () => {
    expect(() => parseServers("name,port\nx,22")).toThrow(/header/);
    expect(() => parseServers('host,user\n"open,root')).toThrow(/not closed/);
    expect(() => parseServers("host,user\n,root")).toThrow(/row 2/);
  });

  it("export parses back", () => {
    const list = [srv("a", 'we,ird "name"', "h1", { group: "g", auth: "key", keyRef: { path: "/p q/id" } }), srv("b", "plain", "h2", { port: 2200 })];
    const text = exportCsv(list);
    expect(text.split("\r\n")[0]).toBe("name,host,port,user,keyPath,group");
    const back = parseServers(text).servers;
    expect(back.map((s) => [s.name, s.host, s.port, s.user, s.keyRef?.path, s.group])).toEqual([
      ['we,ird "name"', "h1", 22, "root", "/p q/id", "g"],
      ["plain", "h2", 2200, "root", undefined, undefined],
    ]);
    expect(csvRecords("a,b\n\n1,2\n")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("duplicates and merge", () => {
  it("host (case-insensitive) + port + user", () => {
    const a = srv("a", "A", "Example.com");
    const b = srv("b", "B", "example.com");
    expect(sameEndpoint(a, b)).toBe(true);
    expect(sameEndpoint(a, { ...b, port: 2222 })).toBe(false);
    expect(sameEndpoint(a, { ...b, user: "x" })).toBe(false);
  });

  it("modes, like the desktop", () => {
    const cur = () => [srv("a", "old A", "ha"), srv("b", "B", "hb")];
    const inc = () => [srv("a", "new A", "ha"), srv("c", "C", "hc")];
    let r = mergeServers(cur(), inc(), "skip");
    expect(r.servers.map((s) => s.name)).toEqual(["old A", "B", "C"]);
    expect([...r.taken.keys()]).toEqual(["c"]);
    r = mergeServers(cur(), inc(), "overwrite");
    expect(r.servers.map((s) => s.name)).toEqual(["new A", "B", "C"]);
    expect([...r.taken.keys()]).toEqual(["a", "c"]);
    r = mergeServers(cur(), inc(), "replace");
    expect(r.servers.map((s) => s.name)).toEqual(["new A", "C"]);
    expect(r.removed).toEqual(["b"]);
  });

  it("an endpoint duplicate with another id counts as the existing server; jumps are remapped", () => {
    const cur = [srv("mine", "jump", "j.example")];
    const inc = [srv("theirs", "jump (backup)", "J.example"), srv("t", "target", "t.example", { jumpVia: "theirs" })];
    let r = mergeServers(cur, inc, "skip");
    expect(r.servers.map((s) => s.id)).toEqual(["mine", "t"]);
    expect(r.servers[1].jumpVia).toBe("mine");
    r = mergeServers(cur, inc, "overwrite");
    expect(r.servers[0]).toMatchObject({ id: "mine", name: "jump (backup)" });
    expect(r.taken.get("theirs")).toBe("mine");
    expect(r.servers[1].jumpVia).toBe("mine");
  });
});

describe("desktop mapping and backup JSON", () => {
  it("maps both ways", () => {
    const d = {
      id: "x",
      name: "web",
      host: "h",
      port: 22,
      user: "u",
      keyPath: "/k",
      group: null,
      useAgent: false,
      jumpVia: "j",
      tunnels: [{ kind: "dynamic" as const, bindHost: "127.0.0.1", localPort: 1080, remoteHost: "", remotePort: 0, autoStart: true }],
      styledShell: false,
      protocol: "ssh",
    };
    const p = fromDesktop(d)!;
    expect(p).toMatchObject({ id: "x", auth: "key", keyRef: { path: "/k" }, jumpVia: "j" });
    expect(p.tunnels?.[0]).toMatchObject({ kind: "dynamic", bindPort: 1080, autoStart: true });
    expect(toDesktop(p)).toMatchObject({ id: "x", keyPath: "/k", useAgent: false, jumpVia: "j", protocol: "ssh", tunnels: [{ kind: "dynamic", localPort: 1080 }] });
    expect(fromDesktop({ ...d, protocol: "serial" })).toBeUndefined();
    // Vault keys have no desktop equivalent.
    expect(toDesktop(srv("v", "v", "h", { auth: "key", keyRef: { vaultKeyId: "k1" } })).keyPath).toBeNull();
  });

  it("backup JSON has the desktop's shape", () => {
    const buf = buildBackupJson([srv("a", "A")], { a: "pw" }, 5000);
    const o = JSON.parse(buf.toString());
    expect(Object.keys(o)).toEqual(["app", "created", "servers", "secrets"]);
    expect(o).toMatchObject({ app: "nanoTunnel", created: 5, secrets: { a: "pw" } });
    expect(parseBackupJson(buf).servers[0].name).toBe("A");
    expect(() => parseBackupJson(Buffer.from('{"servers":[{"id":1}]}'))).toThrow(/damaged/);
  });
});
