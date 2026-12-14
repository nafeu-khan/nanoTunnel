// Server-list sync (docs/SYNC.md): link code, canonical JSON, merge rounds, file + lock,
// and the interop fixtures shared with the desktop app.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  base32,
  canonicalJson,
  codeOpensFile,
  createDocFile,
  emptyDoc,
  emptyState,
  formatCode,
  generateCode,
  mergeRound,
  normalizeCode,
  openSealed,
  parseDoc,
  readDoc,
  runRound,
  sealDoc,
  withLock,
  type LocalData,
  type SyncDoc,
  type SyncState,
} from "../src/core/syncCore";
import { readHeader } from "../src/features/ntbackup";
import type { ServerProfile } from "../src/core/types";

const CODE = normalizeCode("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567")!;
const FIX = path.join(__dirname, "fixtures");
const APP_FIXTURE = path.resolve(__dirname, "../../../src-tauri/tests/fixtures/sync-sample.ntsync");
const EXT_FIXTURE = path.join(FIX, "sync-from-ext.ntsync");
const PUB = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake";
const PRIV = "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n";

const srv = (id: string, name: string, host: string, extra: Partial<ServerProfile> = {}): ServerProfile => ({ id, name, host, port: 22, user: "root", auth: "password", ...extra });
const local = (servers: ServerProfile[], secrets: LocalData["secrets"] = {}, keys: LocalData["keys"] = []): LocalData => ({ servers, secrets, keys });
const appEntry = (id: string, name: string, host: string, rev: number, extra: Record<string, unknown> = {}, secret?: string) => ({
  rev,
  by: "app",
  server: { id, name, host, port: 22, user: "root", keyPath: null, group: null, useAgent: false, jumpVia: null, tunnels: [], styledShell: false, protocol: "ssh", ...extra },
  ...(secret ? { secret } : {}),
});

describe("link code", () => {
  it("normalize and format", () => {
    expect(CODE).toBe("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567");
    expect(normalizeCode(" abcd efgh-ijkl_mnop.qrst uvwx yz23 4567 ")).toBe(CODE);
    expect(normalizeCode("ABCD-EFGH")).toBeUndefined();
    expect(normalizeCode(CODE + "A")).toBeUndefined();
    expect(normalizeCode("ABCDEFGHIJKLMNOPQRSTUVWXYZ23456 8")).toBeUndefined(); // 8 dropped -> 31
    expect(formatCode(CODE)).toBe("ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
  });
  it("generate: 20 bytes base32 (RFC 4648 vectors)", () => {
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32(Buffer.from("f"))).toBe("MY");
    const c = generateCode();
    expect(c).toMatch(/^[A-Z2-7]{32}$/);
    expect(normalizeCode(formatCode(c))).toBe(c);
    expect(generateCode(() => Buffer.alloc(20, 0xff))).toBe("7".repeat(32));
  });
  it("canonical JSON", () => {
    expect(canonicalJson({ b: 1, a: { d: "", c: [null, 2], e: false, f: {}, g: [] }, h: null, i: true })).toBe('{"a":{"c":[2]},"b":1,"i":true}');
  });
});

/** Two sides on the same doc: run rounds by hand. */
function side(l: LocalData, state: SyncState = emptyState()) {
  return { l, state };
}
function round(doc: SyncDoc, s: { l: LocalData; state: SyncState }, now: number) {
  const r = mergeRound(doc, s.state, s.l, CODE, now);
  s.l = r.local;
  s.state = r.state;
  return r;
}

describe("merge round", () => {
  it("first link dedupes same host/port/user/name and adds the rest", () => {
    const doc: SyncDoc = { ...emptyDoc(), servers: { A1: appEntry("A1", "web", "web.example", 100, {}, "app-pw"), A2: appEntry("A2", "db", "db.example", 100) } };
    const me = side(local([srv("L1", "web", "WEB.example"), srv("L2", "jumper", "j.example", { jumpVia: "L1" })], { L1: { password: "ext-pw" } }));
    const r = round(doc, me, 200);
    expect(me.l.servers.map((s) => s.id).sort()).toEqual(["A1", "A2", "L2"]);
    expect(me.l.servers.find((s) => s.id === "L2")!.jumpVia).toBe("A1");
    expect(me.l.secrets.A1).toEqual({ password: "ext-pw" });
    expect(Object.keys(r.doc.servers).sort()).toEqual(["A1", "A2", "L2"]);
    expect(r.doc.servers.A1.by).toBe("vscode");
    expect(r.doc.servers.A1.secret).toBe("ext-pw");
    expect(r.doc.servers.A1.server.styledShell).toBe(false);
    expect(r.docChanged && r.localChanged).toBe(true);
    // Second round: nothing to do.
    const r2 = round(r.doc, me, 300);
    expect(r2.docChanged || r2.localChanged).toBe(false);
  });

  it("edit on the app side reaches the extension; edit here reaches the doc", () => {
    let doc: SyncDoc = { ...emptyDoc(), servers: { A1: appEntry("A1", "web", "web.example", 100) } };
    const me = side(local([]));
    doc = round(doc, me, 150).doc;
    expect(me.l.servers[0].name).toBe("web");
    // app edits
    doc.servers.A1 = appEntry("A1", "web2", "web.example", 200, { port: 2200 }, "pw2");
    let r = round(doc, me, 250);
    expect(r.docChanged).toBe(false);
    expect(me.l.servers[0]).toMatchObject({ name: "web2", port: 2200 });
    expect(me.l.secrets.A1).toEqual({ password: "pw2" });
    // extension edits
    me.l.servers[0].name = "web3";
    me.l.servers[0].defaultPath = "/srv";
    r = round(r.doc, me, 300);
    expect(r.localChanged).toBe(false);
    expect(r.doc.servers.A1).toMatchObject({ rev: 300, by: "vscode", ext: { defaultPath: "/srv" } });
    expect(r.doc.servers.A1.server).toMatchObject({ name: "web3", port: 2200 });
    expect(r.doc.servers.A1.secret).toBe("pw2");
  });

  it("delete here makes a tombstone; tombstone from the app deletes here", () => {
    const me = side(local([srv("L1", "a", "a"), srv("L2", "b", "b")], { L2: { password: "x" } }));
    let r = round(emptyDoc(), me, 100);
    me.l.servers = me.l.servers.filter((s) => s.id !== "L1");
    r = round(r.doc, me, 200);
    expect(r.doc.servers.L1).toBeUndefined();
    expect(r.doc.deleted.L1).toBe(200);
    // app deletes L2
    const doc = r.doc;
    delete doc.servers.L2;
    doc.deleted.L2 = 300;
    r = round(doc, me, 400);
    expect(me.l.servers).toEqual([]);
    expect(me.l.secrets.L2).toBeUndefined();
    // old tombstones pruned when the doc is written
    me.l.servers.push(srv("L3", "c", "c"));
    r = round(r.doc, me, 300 + 91 * 24 * 3600 * 1000);
    expect(r.doc.deleted.L1).toBeUndefined();
    expect(r.doc.deleted.L2).toBeUndefined();
  });

  it("overlay keeps unknown desktop fields and tunnel fields; tunnel ids stay stable", () => {
    const doc: SyncDoc = {
      ...emptyDoc(),
      servers: {
        A1: appEntry("A1", "web", "w", 100, { styledShell: true, futureField: { x: 1 }, tunnels: [{ kind: "local", bindHost: "127.0.0.1", localPort: 8080, remoteHost: "localhost", remotePort: 80, autoStart: false, label: "keep" }] }),
      },
    };
    const me = side(local([]));
    let r = round(doc, me, 150);
    const tid = me.l.servers[0].tunnels![0].id;
    me.l.servers[0].name = "web!";
    r = round(r.doc, me, 200);
    const s = r.doc.servers.A1.server as Record<string, unknown>;
    expect(s.futureField).toEqual({ x: 1 });
    expect(s.styledShell).toBe(true);
    expect((s.tunnels as Record<string, unknown>[])[0]).toMatchObject({ label: "keep", localPort: 8080 });
    // app changes the server again: tunnel id unchanged
    r.doc.servers.A1 = { ...r.doc.servers.A1, rev: 300, by: "app", server: { ...r.doc.servers.A1.server, name: "web?" } };
    round(r.doc, me, 350);
    expect(me.l.servers[0].name).toBe("web?");
    expect(me.l.servers[0].tunnels![0].id).toBe(tid);
  });

  it("secret kept when the writer has none", () => {
    const doc: SyncDoc = { ...emptyDoc(), servers: { A1: appEntry("A1", "web", "w", 100, {}, "app-secret") } };
    const me = side(local([]));
    let r = round(doc, me, 150);
    delete me.l.secrets.A1;
    me.l.servers[0].group = "prod";
    r = round(r.doc, me, 200);
    expect(r.doc.servers.A1.secret).toBe("app-secret");
    expect(r.doc.servers.A1.server.group).toBe("prod");
  });

  it("vault key -> key entry and back, matched by publicKey", () => {
    const keys = [{ id: "K1", name: "laptop", privateKey: PRIV, publicKey: PUB + " me@laptop" }];
    const me = side(local([srv("L1", "k", "k", { auth: "key", keyRef: { vaultKeyId: "K1" } })], { L1: { passphrase: "kp" } }, keys));
    let r = round(emptyDoc(), me, 100);
    const e = r.doc.servers.L1;
    expect(e.key).toEqual({ name: "laptop", privateKey: PRIV, publicKey: PUB + " me@laptop" });
    expect(e.secret).toBe("kp");
    expect(e.server.keyPath).toBeNull();
    // the app stores the key in its own file and pushes the entry back (key kept)
    r.doc.servers.L1 = { ...e, rev: 200, by: "app", server: { ...e.server, keyPath: "/app/keys/L1.key", name: "k2" } };
    r = round(r.doc, me, 250);
    expect(me.l.keys.length).toBe(1);
    expect(me.l.servers[0]).toMatchObject({ name: "k2", auth: "key", keyRef: { vaultKeyId: "K1" } });
    // edit here keeps the app's keyPath since the key is the same
    me.l.servers[0].name = "k3";
    r = round(r.doc, me, 300);
    expect(r.doc.servers.L1.server.keyPath).toBe("/app/keys/L1.key");
    // a new extension side (empty vault) imports the key once
    const other = side(local([]));
    round(r.doc, other, 400);
    expect(other.l.keys.length).toBe(1);
    expect(other.l.keys[0].publicKey).toBe(PUB + " me@laptop");
    expect(other.l.servers[0].keyRef?.vaultKeyId).toBe(other.l.keys[0].id);
    expect(other.l.secrets.L1).toEqual({ passphrase: "kp" });
    // existing key with another comment is reused
    const third = side(local([], {}, [{ id: "KX", name: "x", privateKey: PRIV, publicKey: PUB + " other" }]));
    round(r.doc, third, 400);
    expect(third.l.keys.length).toBe(1);
    expect(third.l.servers[0].keyRef?.vaultKeyId).toBe("KX");
  });

  it("non-SSH desktop entries are left alone", () => {
    const doc: SyncDoc = { ...emptyDoc(), servers: { T: appEntry("T", "tel", "t", 100, { protocol: "telnet" }) } };
    const me = side(local([]));
    const r = round(doc, me, 150);
    expect(me.l.servers).toEqual([]);
    expect(r.doc.servers.T).toBeDefined();
    expect(r.docChanged).toBe(false);
  });
});

describe("file, lock and round", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ntsync-"));

  it("create, open, wrong code, round trip", async () => {
    const dir = tmp();
    expect(await createDocFile(dir, CODE)).toBe(true);
    expect(await createDocFile(dir, CODE)).toBe(false);
    expect(readHeader(fs.readFileSync(path.join(dir, "servers.ntsync"))).kdf).toEqual({ mCost: 8192, tCost: 1, pCost: 1 });
    if (process.platform !== "win32") expect(fs.statSync(path.join(dir, "servers.ntsync")).mode & 0o777).toBe(0o600);
    expect(await codeOpensFile(dir, CODE)).toBe(true);
    expect(await codeOpensFile(dir, generateCode())).toBe(false);
    let vault = local([srv("L1", "a", "a")], { L1: { password: "p" } });
    const deps = {
      dir,
      code: CODE,
      readLocal: async () => JSON.parse(JSON.stringify(vault)) as LocalData,
      commitLocal: async (_p: LocalData, n: LocalData) => ((vault = n), true),
    };
    const r = await runRound({ ...deps, state: emptyState() });
    expect(r.status).toBe("ok");
    expect((await readDoc(dir, CODE)).servers.L1.secret).toBe("p");
    expect(fs.existsSync(path.join(dir, "lock"))).toBe(false);
    const bad = await runRound({ ...deps, code: generateCode(), state: emptyState() });
    expect(bad.status).toBe("badCode");
  });

  it("busy lock gives up; stale lock is taken over", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "lock"), "");
    expect(await withLock(dir, async () => 1, 300)).toBeUndefined();
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(path.join(dir, "lock"), old, old);
    expect(await withLock(dir, async () => 2, 300)).toEqual({ value: 2 });
    expect(fs.existsSync(path.join(dir, "lock"))).toBe(false);
  });
});

describe("interop with the desktop app", () => {
  it.skipIf(!fs.existsSync(APP_FIXTURE) || fs.statSync(APP_FIXTURE).size === 0)("opens the app's sync-sample.ntsync", async () => {
    const data = fs.readFileSync(APP_FIXTURE);
    expect(readHeader(data).kdf).toEqual({ mCost: 8192, tCost: 1, pCost: 1 });
    const doc = parseDoc(await openSealed(data, CODE));
    const entries = Object.values(doc.servers);
    expect(entries.length).toBe(2);
    expect(entries.some((e) => typeof e.secret === "string" && e.secret)).toBe(true);
    expect(entries.some((e) => Array.isArray(e.server.tunnels) && e.server.tunnels.length > 0)).toBe(true);
    expect(Object.keys(doc.deleted).length).toBeGreaterThanOrEqual(1);
    // and it applies cleanly to an empty vault
    const r = mergeRound(doc, emptyState(), local([]), CODE, Date.now());
    expect(r.local.servers.length).toBe(2);
    expect(r.local.servers.some((s) => (s.tunnels ?? []).length > 0)).toBe(true);
    expect(Object.keys(r.local.secrets).length).toBe(1);
  });

  // NT_WRITE_FIXTURE=1 regenerates test/fixtures/sync-from-ext.ntsync for the app's test.
  it("our fixture opens and has the agreed contents", async () => {
    if (process.env.NT_WRITE_FIXTURE === "1" || !fs.existsSync(EXT_FIXTURE)) {
      const keys = [{ id: "K1", name: "laptop", privateKey: PRIV, publicKey: PUB }];
      const l = local(
        [
          srv("11111111-1111-4111-8111-111111111111", "web", "web.example", { group: "prod", defaultPath: "/srv/www" }),
          srv("22222222-2222-4222-8222-222222222222", "db", "db.example", {
            port: 2222,
            user: "pg",
            auth: "key",
            keyRef: { vaultKeyId: "K1" },
            jumpVia: "11111111-1111-4111-8111-111111111111",
            persistTerminals: true,
            tunnels: [
              { id: "t1", kind: "local", bindHost: "127.0.0.1", bindPort: 5433, targetHost: "localhost", targetPort: 5432 },
              { id: "t2", kind: "dynamic", bindHost: "127.0.0.1", bindPort: 1080, autoStart: true },
            ],
          }),
        ],
        { "11111111-1111-4111-8111-111111111111": { password: "web-pw" } },
        keys,
      );
      const now = 1765700000000;
      const doc = mergeRound({ ...emptyDoc(), deleted: { "33333333-3333-4333-8333-333333333333": now - 1000 } }, emptyState(), l, CODE, now).doc;
      fs.writeFileSync(EXT_FIXTURE, await sealDoc(doc, CODE));
    }
    const doc = parseDoc(await openSealed(fs.readFileSync(EXT_FIXTURE), CODE));
    expect(doc.app).toBe("nanoTunnel-sync");
    const web = doc.servers["11111111-1111-4111-8111-111111111111"];
    const db = doc.servers["22222222-2222-4222-8222-222222222222"];
    expect(web.secret).toBe("web-pw");
    expect(web.ext).toEqual({ defaultPath: "/srv/www" });
    expect(db.key?.publicKey).toBe(PUB);
    expect(db.server.tunnels?.length).toBe(2);
    expect(db.server.jumpVia).toBe("11111111-1111-4111-8111-111111111111");
    expect(doc.deleted["33333333-3333-4333-8333-333333333333"]).toBeTypeOf("number");
  });
});
