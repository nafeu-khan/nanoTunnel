import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  VaultImpl,
  VaultLockedError,
  atomicWrite,
  decryptVault,
  detectWeakSecretStorage,
  emptyVault,
  encryptVault,
  unwrapKey,
  wrapKey,
  type VaultUi,
} from "../src/core/vault";
import { fingerprint, hostPortKey, keyType, verifyHostKey, HostKeyMismatchError } from "../src/core/hostkeys";
import { redact, makeLogger } from "../src/core/log";
import { attachScript, attachCommand, LIST_SCRIPT, nextSessionName, parseList, parseScreenLs, validName } from "../src/core/persist";
import { validateServer, applyForm, type FormInput } from "../src/features/serverForm";
import type { Logger } from "../src/core/types";

const FAST = { N: 1024, r: 8, p: 1 };
const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

class MemSecrets {
  m = new Map<string, string>();
  async get(k: string) {
    return this.m.get(k);
  }
  async store(k: string, v: string) {
    this.m.set(k, v);
  }
  async delete(k: string) {
    this.m.delete(k);
  }
}

function ui(answers: { pass?: (string | undefined)[]; newPass?: string } = {}): VaultUi & { asked: number } {
  const q = [...(answers.pass ?? [])];
  const u = {
    asked: 0,
    askPassphrase: async () => {
      u.asked++;
      return q.shift();
    },
    newPassphrase: async () => answers.newPass,
    confirm: async () => true,
    warn: () => undefined,
  };
  return u;
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntvault-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function makeVault(secrets = new MemSecrets(), u: VaultUi = ui(), weak?: string) {
  const ctx = { globalStorageUri: { fsPath: dir }, secrets } as never;
  return new VaultImpl(ctx, silent, { ui: u, autoLockMinutes: () => 0, weakReason: () => weak, scryptParams: FAST });
}

describe("vault crypto", () => {
  it("round-trips and uses the NTVX1 header", () => {
    const key = crypto.randomBytes(32);
    const d = emptyVault();
    d.secrets.s1 = { password: "hunter2" };
    const blob = encryptVault(key, d);
    expect(blob.subarray(0, 5).toString()).toBe("NTVX1");
    expect(blob.includes(Buffer.from("hunter2"))).toBe(false);
    expect(decryptVault(key, blob)).toEqual(d);
  });
  it("detects tampering, wrong key and bad headers", () => {
    const key = crypto.randomBytes(32);
    const blob = encryptVault(key, emptyVault());
    const t = Buffer.from(blob);
    t[t.length - 20] ^= 1;
    expect(() => decryptVault(key, t)).toThrow(/authentication/);
    const h = Buffer.from(blob);
    h[0] = 0x41; // header is AAD and checked
    expect(() => decryptVault(key, h)).toThrow(/header/);
    expect(() => decryptVault(crypto.randomBytes(32), blob)).toThrow(/authentication/);
    expect(() => decryptVault(key, blob.subarray(0, 10))).toThrow();
  });
  it("wraps the data key with a passphrase", async () => {
    const k = crypto.randomBytes(32);
    const w = await wrapKey(k, "correct horse battery", FAST);
    expect((await unwrapKey(w, "correct horse battery"))?.equals(k)).toBe(true);
    expect(await unwrapKey(w, "wrong passphrase!")).toBeUndefined();
    await expect(unwrapKey({ ...w, N: 1 << 30 }, "x")).rejects.toThrow(/out-of-range/);
  });
  it("default scrypt parameters (N=2^17) work within maxmem", async () => {
    const k = crypto.randomBytes(32);
    const w = await wrapKey(k, "a long passphrase");
    expect(w.N).toBe(1 << 17);
    expect((await unwrapKey(w, "a long passphrase"))?.equals(k)).toBe(true);
  });
  it("atomic write: mode 0600, replaces content, leaves no temp files", async () => {
    const f = path.join(dir, "sub", "x.bin");
    await atomicWrite(f, "one");
    await atomicWrite(f, "two");
    expect(fs.readFileSync(f, "utf8")).toBe("two");
    if (process.platform !== "win32") expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(f))).toEqual(["x.bin"]);
  });
});

describe("VaultImpl", () => {
  it("keychain mode: creates, persists, reopens", async () => {
    const secrets = new MemSecrets();
    const v = makeVault(secrets);
    expect(v.initialized).toBe(false);
    let changes = 0;
    v.onDidChange(() => changes++);
    await v.update((d) => {
      d.servers.push({ id: "a", name: "A", host: "h", port: 22, user: "u", auth: "password" });
      d.secrets.a = { password: "pw-secret" };
    });
    expect(changes).toBeGreaterThan(0);
    expect(v.mode).toBe("keychain");
    expect(secrets.m.get("nanotunnel.vaultKey")).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, "vault.bin")).includes(Buffer.from("pw-secret"))).toBe(false);
    v.lock();
    expect(v.unlocked).toBe(false);
    const v2 = makeVault(secrets);
    expect((await v2.read()).secrets.a.password).toBe("pw-secret");
  });
  it("missing keychain key for an existing vault is a clear error", async () => {
    const secrets = new MemSecrets();
    await makeVault(secrets).update(() => undefined);
    await expect(makeVault(new MemSecrets()).read()).rejects.toThrow(/missing from the OS keychain/);
  });
  it("weak keychain forces passphrase mode at first run; wrong passphrase retries", async () => {
    const secrets = new MemSecrets();
    const v = makeVault(secrets, ui({ newPass: "my master passphrase" }), "no keyring");
    await v.update((d) => void d.keys.push({ id: "k", name: "k", privateKey: "PRIV", publicKey: "PUB" }));
    expect(v.mode).toBe("passphrase");
    expect(secrets.m.size).toBe(0);
    v.lock();
    const u = ui({ pass: ["nope", "my master passphrase"] });
    const v2 = makeVault(secrets, u);
    expect((await v2.read()).keys[0].privateKey).toBe("PRIV");
    expect(u.asked).toBe(2);
    v2.lock();
    const v3 = makeVault(secrets, ui({ pass: [undefined] }));
    await expect(v3.read()).rejects.toBeInstanceOf(VaultLockedError);
  });
  it("set / remove master passphrase re-wraps the same key", async () => {
    const secrets = new MemSecrets();
    const v = makeVault(secrets);
    await v.update((d) => void (d.secrets.x = { password: "p" }));
    await v.setPassphrase("passphrase one two");
    expect(v.mode).toBe("passphrase");
    expect(secrets.m.has("nanotunnel.vaultKey")).toBe(false);
    expect(fs.existsSync(path.join(dir, "vault.key"))).toBe(true);
    v.lock();
    const v2 = makeVault(secrets, ui({ pass: ["passphrase one two"] }));
    expect((await v2.read()).secrets.x.password).toBe("p");
    await v2.removePassphrase();
    expect(v2.mode).toBe("keychain");
    expect(fs.existsSync(path.join(dir, "vault.key"))).toBe(false);
    v2.lock();
    expect((await makeVault(secrets).read()).secrets.x.password).toBe("p");
  });
  it("serializes concurrent updates", async () => {
    const v = makeVault();
    await Promise.all(Array.from({ length: 10 }, (_, i) => v.update((d) => void d.servers.push({ id: `s${i}`, name: `${i}`, host: "h", port: 22, user: "u", auth: "agent" }))));
    expect((await v.read()).servers).toHaveLength(10);
  });
  it("auto-locks after idle time", async () => {
    const ctx = { globalStorageUri: { fsPath: dir }, secrets: new MemSecrets() } as never;
    const v = new VaultImpl(ctx, silent, { ui: ui(), autoLockMinutes: () => 0.001, weakReason: () => undefined, scryptParams: FAST });
    await v.read();
    expect(v.unlocked).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(v.unlocked).toBe(false);
  });
});

describe("weak secret storage detection", () => {
  it("flags basic password-store and missing D-Bus on Linux only", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nthome-"));
    expect(detectWeakSecretStorage({ DBUS_SESSION_BUS_ADDRESS: "x" }, "linux", home)).toBeUndefined();
    expect(detectWeakSecretStorage({}, "linux", home)).toMatch(/D-Bus/);
    expect(detectWeakSecretStorage({ DBUS_SESSION_BUS_ADDRESS: "disabled:" }, "linux", home)).toMatch(/D-Bus/);
    expect(detectWeakSecretStorage({}, "darwin", home)).toBeUndefined();
    fs.mkdirSync(path.join(home, ".vscode"));
    fs.writeFileSync(path.join(home, ".vscode", "argv.json"), '{\n  // c\n  "password-store": "basic"\n}');
    expect(detectWeakSecretStorage({ DBUS_SESSION_BUS_ADDRESS: "x" }, "linux", home)).toMatch(/basic/);
    fs.rmSync(home, { recursive: true });
  });
});

describe("host keys", () => {
  const blob = (type: string, extra: string) => {
    const t = Buffer.from(type);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(t.length);
    return Buffer.concat([len, t, Buffer.from(extra)]);
  };
  it("fingerprints like OpenSSH", () => {
    const k = blob("ssh-ed25519", "abc");
    const expected = "SHA256:" + crypto.createHash("sha256").update(k).digest("base64").replace(/=+$/, "");
    expect(fingerprint(k)).toBe(expected);
    expect(fingerprint(k)).not.toMatch(/=$/);
    expect(keyType(k)).toBe("ssh-ed25519");
    expect(keyType(Buffer.from([0, 0]))).toBe("unknown");
    expect(hostPortKey("::1", 22)).toBe("[::1]:22");
  });
  it("TOFU: once / always / cancel, then mismatch is a hard error", async () => {
    const v = makeVault();
    const k1 = blob("ssh-ed25519", "one");
    const k2 = blob("ssh-ed25519", "two");
    let asked = 0;
    expect(await verifyHostKey(v, "h:22", k1, async () => (asked++, undefined))).toBe(false);
    expect(await verifyHostKey(v, "h:22", k1, async () => (asked++, "once"))).toBe(true);
    expect(await verifyHostKey(v, "h:22", k1, async () => (asked++, undefined))).toBe(true); // trusted for the session
    expect((await v.read()).hostKeys["h:22"]).toBeUndefined();
    expect(await verifyHostKey(v, "h2:22", k1, async () => (asked++, "always"))).toBe(true);
    expect((await v.read()).hostKeys["h2:22"][0].fingerprint).toBe(fingerprint(k1));
    const n = asked;
    expect(await verifyHostKey(v, "h2:22", k1, async () => (asked++, undefined))).toBe(true);
    expect(asked).toBe(n);
    const err = await verifyHostKey(v, "h2:22", k2, async () => "always").catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
    expect(err.message).toContain(fingerprint(k1));
    expect(err.message).toContain(fingerprint(k2));
    expect(err.message).toContain("Forget host key");
    // A key of another type on a pinned host prompts with a warning.
    let other: string[] | undefined;
    await verifyHostKey(v, "h2:22", blob("ecdsa-sha2-nistp256", "x"), async (q) => ((other = q.otherTypes), undefined));
    expect(other).toEqual(["ssh-ed25519"]);
  });
});

describe("log redaction", () => {
  it("removes passwords, passphrases, PEM blocks and key blobs", () => {
    const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----";
    const blob = "A".repeat(80);
    const s = redact(`password=hunter2 passphrase: "x y" ${pem} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabcdefghij k ${blob} {"password":"p1"}`);
    expect(s).not.toContain("hunter2");
    expect(s).not.toContain("x y");
    expect(s).not.toContain("b3BlbnNzaC1rZXk");
    expect(s).not.toContain("AAAAC3Nza");
    expect(s).not.toContain(blob);
    expect(s).not.toContain("p1");
    const lines: string[] = [];
    makeLogger((l) => lines.push(l)).error("failed", new Error("password=abc"));
    expect(lines[0]).toMatch(/\[error\] failed: password=\[REDACTED\]/);
  });
});

describe("persist (port of persist.rs)", () => {
  it("validates names", () => {
    for (const ok of ["nt-1", "a", "work.db", "A_b-9", "x".repeat(48)]) expect(validName(ok)).toBe(true);
    for (const bad of ["", "-x", ".x", "a b", "a:b", "x'y", "a;b", "a$b", "é", "x".repeat(49), "a/b"]) expect(validName(bad)).toBe(false);
    expect(() => attachCommand("x'y", 80, 24)).toThrow();
  });
  it("attach script: keeper first, quoted names, never installs", () => {
    const s = attachScript("work.db", 120, 40);
    expect(s).toContain(`exec "$k" attach 'work_db' --cols 120 --rows 40`);
    expect(s).toContain("tmux has-session -t '=work_db'");
    expect(s).toContain("tmux new-session -d -s 'work_db' -x 120 -y 40");
    expect(s).toContain("tmux set-option -t '=work_db:' mouse on");
    expect(s).toContain("exec tmux attach-session -t '=work_db'");
    expect(s).toContain(`exec screen -x "$id"`);
    expect(s).toContain("exec screen -S 'work.db'");
    expect(s).toContain("exit 127");
    expect(s.replace(/echo .*never installs software.*\n/, "")).not.toMatch(/apt|yum|set-option -g|\.tmux\.conf/);
    expect(s.indexOf("nt-keeper")).toBeLessThan(s.indexOf("command -v tmux"));
    expect(attachCommand("nt-1", 80, 24).startsWith("sh -c '")).toBe(true);
  });
  it("scripts are valid sh", () => {
    for (const sc of [attachScript("nt-1", 80, 24), LIST_SCRIPT]) execFileSync("sh", ["-n", "-c", sc]);
  });
  it("parses tmux, screen, keeper and none", () => {
    const tmux = parseList("tool tmux\ns\t1\t3\t1764500000\t1764503000\tnt-1\ns\t0\t1\t1764400000\t1764509000\tnt-10\ns\t2\t2\t1764300000\t\tweird name: x\n");
    expect(tmux.tool).toBe("tmux");
    expect(tmux.sessions.map((s) => s.name)).toEqual(["nt-10", "nt-1", "weird name: x"]);
    expect(tmux.sessions[1]).toEqual({ name: "nt-1", attached: 1, windows: 3, created: 1764500000, activity: 1764503000 });
    const screen = parseList(
      "tool screen\nThere are screens on:\n\t4242.nt-1\t(11/30/2026 10:00:00 AM)\t(Detached)\n\t4243.nt-10\t(Attached)\n\t4244.pts-0.host.example\t(11/30/2026 09:00:00 AM)\t(Multi, attached)\n\t4245.gone\t(Dead ???)\n\t4246.old\t(Remote or dead)\n\t4247.mx\t(Multi, detached)\n6 Sockets in /run/screen/S-dev.\n",
    );
    expect(screen.sessions.map((s) => [s.name, s.attached])).toEqual([["mx", 0], ["nt-1", 0], ["nt-10", 1], ["pts-0.host.example", 1]]);
    expect(parseScreenLs("There is a screen on:\n\t77.solo\t(Detached)\n1 Socket in /run/screen/S-dev.\n")).toHaveLength(1);
    const keeper = parseList('tool nanotunnel\n[{"name":"nt-1","pid":42,"clients":1,"created":1764500000,"activity":1764503000,"cmd":"-bash"},{"name":"nt-2","pid":43,"clients":0,"created":1764500001,"activity":1764509000,"cmd":"sh"}]\n');
    expect(keeper.sessions.map((s) => s.name)).toEqual(["nt-2", "nt-1"]);
    expect(parseList("tool nanotunnel\n").sessions).toEqual([]);
    expect(parseList("tool none\n")).toEqual({ tool: undefined, sessions: [] });
    expect(parseList("")).toEqual({ tool: undefined, sessions: [] });
  });
  it("picks the next free session name", () => {
    expect(nextSessionName([])).toBe("nt-1");
    expect(nextSessionName(["nt-1", "nt-3"])).toBe("nt-2");
  });
});

describe("server form validation", () => {
  const base: FormInput = {
    name: "web",
    host: "example.com",
    port: "22",
    user: "deploy",
    group: "",
    auth: "password",
    keySource: "vault",
    vaultKeyId: "",
    keyPath: "",
    password: "",
    passphrase: "",
    jumpVia: "",
    defaultPath: "",
    persistTerminals: false,
  };
  const servers = [
    { id: "a", name: "A", host: "a", port: 22, user: "u", auth: "agent" as const },
    { id: "b", name: "B", host: "b", port: 22, user: "u", auth: "agent" as const, jumpVia: "a" },
  ];
  it("accepts valid input and rejects bad fields", () => {
    expect(validateServer(base, servers, undefined, [])).toEqual({});
    expect(validateServer({ ...base, host: "10.0.0.5" }, servers, undefined, [])).toEqual({});
    expect(validateServer({ ...base, host: "fe80::1" }, servers, undefined, [])).toEqual({});
    const e = validateServer({ ...base, name: " ", host: "bad host", port: "70000", user: "-oProxyCommand=x", defaultPath: "rel/path" }, servers, undefined, []);
    expect(Object.keys(e).sort()).toEqual(["defaultPath", "host", "name", "port", "user"]);
    expect(validateServer({ ...base, name: "a" }, servers, undefined, []).name).toMatch(/Another/);
    expect(validateServer({ ...base, auth: "key" }, servers, undefined, []).key).toBeTruthy();
    expect(validateServer({ ...base, auth: "key", keySource: "path", keyPath: "~/.ssh/id" }, servers, undefined, [])).toEqual({});
  });
  it("rejects jump loops", () => {
    expect(validateServer({ ...base, name: "A", jumpVia: "b" }, servers, "a", []).jumpVia).toMatch(/loop/);
    expect(validateServer({ ...base, name: "A", jumpVia: "a" }, servers, "a", []).jumpVia).toMatch(/itself/);
  });
  it("applies: keeps secrets when the password field is empty", () => {
    const d = emptyVault();
    const id = applyForm(d, { ...base, password: "pw" }, undefined);
    expect(d.secrets[id].password).toBe("pw");
    applyForm(d, { ...base, name: "web2" }, id);
    expect(d.servers).toHaveLength(1);
    expect(d.servers[0].name).toBe("web2");
    expect(d.secrets[id].password).toBe("pw");
    applyForm(d, { ...base, auth: "agent" }, id);
    expect(d.secrets[id]).toBeUndefined();
  });
});
