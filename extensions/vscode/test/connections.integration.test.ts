// ConnectionManager against the dev sshd (dev/sshd/run.sh, run the tests with NT_NET=host):
// 127.0.0.1:2222 dev/dev with SFTP, :2223 without SFTP. Skipped when not reachable.
// Uses the real VaultImpl (temp dir, in-memory SecretStorage) and injected prompts.
import { afterAll, beforeAll, describe, expect, it as vitestIt } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { VaultImpl } from "../src/core/vault";
import { ConnectionManagerImpl } from "../src/core/connections";
import { HostKeyMismatchError, type HostKeyQuestion } from "../src/core/hostkeys";
import type { AuthPrompts } from "../src/core/prompts";
import type { Logger } from "../src/core/types";
import { attachCommand, LIST_COMMAND, parseList } from "../src/core/persist";

const HOST = process.env.NT_SSHD_HOST ?? "127.0.0.1";
const reachable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: HOST, port, timeout: 1500 });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    s.once("timeout", () => (s.destroy(), resolve(false)));
  });
let up = false;
/** Skips at runtime when the dev sshd is not running. */
const it = (name: string, fn: () => Promise<void> | void) =>
  vitestIt(name, async (ctx) => {
    if (!up) ctx.skip();
    await fn();
  });

const logs: string[] = [];
const log: Logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m, e) => logs.push(`${m} ${String(e)}`) };
const questions: HostKeyQuestion[] = [];
let passwordPrompts = 0;
const auth: AuthPrompts = {
  password: async () => (passwordPrompts++, { secret: "dev", remember: true }),
  passphrase: async () => undefined,
  keyboardInteractive: async (_s, _n, _i, prompts) => prompts.map(() => "dev"),
};

describe("ConnectionManager (dev sshd)", () => {
  let dir: string;
  let vault: VaultImpl;
  let cm: ConnectionManagerImpl;
  const secrets = new Map<string, string>();

  beforeAll(async () => {
    up = (await reachable(2222)) && (await reachable(2223));
    if (!up) return;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntconn-"));
    vault = new VaultImpl(
      {
        globalStorageUri: { fsPath: dir },
        secrets: { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => void secrets.set(k, v), delete: async (k: string) => void secrets.delete(k) },
      } as never,
      log,
      { autoLockMinutes: () => 0, weakReason: () => undefined },
    );
    await vault.update((d) => {
      d.servers.push(
        { id: "a", name: "sshd-a", host: HOST, port: 2222, user: "dev", auth: "password" },
        { id: "b", name: "sshd-b", host: HOST, port: 2223, user: "dev", auth: "password" },
        // Jump through A to A's own sshd (inside the container it listens on 127.0.0.1:22).
        { id: "j", name: "via-a", host: "127.0.0.1", port: 22, user: "dev", auth: "password", jumpVia: "a" },
      );
      d.secrets.b = { password: "dev" };
    });
    cm = new ConnectionManagerImpl({ vault, log, auth, hostKeyPrompt: async (q) => (questions.push(q), "always") });
  });
  afterAll(async () => {
    cm?.dispose();
    vault?.dispose();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("connects with TOFU, remembers the prompted password, exec works", async () => {
    const states: string[] = [];
    const sub = cm.onDidChangeState((e) => e.serverId === "a" && states.push(e.state));
    const c = await cm.connect("a");
    sub.dispose();
    expect(states).toEqual(["connecting", "connected"]);
    expect(questions[0].hostPort).toBe(`${HOST}:2222`);
    expect(questions[0].fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(passwordPrompts).toBe(1);
    const d = await vault.read();
    expect(d.secrets.a.password).toBe("dev");
    expect(d.hostKeys[`${HOST}:2222`]).toHaveLength(1);
    const r = await c.exec("echo hello; echo err >&2; exit 3");
    expect(r).toEqual({ code: 3, stdout: "hello\n", stderr: "err\n" });
    await expect(c.exec("sleep 5", { timeoutMs: 500 })).rejects.toThrow(/timed out/);
    expect(cm.get("a")).toBe(c);
    expect(await cm.connect("a")).toBe(c);
  });

  it("opens a PTY shell and resizes it", async () => {
    const c = await cm.connect("a");
    const ch = await c.shell({ cols: 100, rows: 30 });
    let out = "";
    ch.on("data", (b: Buffer) => (out += b.toString()));
    ch.setWindow(40, 120, 0, 0);
    ch.write("echo TERM=$TERM; stty size; exit\n");
    await new Promise((r) => ch.on("close", r));
    expect(out).toContain("TERM=xterm-256color");
    expect(out).toMatch(/40 120/);
  });

  it("SFTP is cached; a server without SFTP gives a clear error", async () => {
    const c = await cm.connect("a");
    const s1 = await c.sftp();
    expect(await c.sftp()).toBe(s1);
    const list = await new Promise<unknown[]>((res, rej) => s1.readdir(".", (e, l) => (e ? rej(e) : res(l))));
    expect(Array.isArray(list)).toBe(true);
    const b = await cm.connect("b");
    await expect(b.sftp()).rejects.toThrow(/has no SFTP/);
    expect(passwordPrompts).toBe(1); // b used its vault password
  });

  it("persistent session: list works, attach without tmux/screen explains and exits 127", async () => {
    const c = await cm.connect("a");
    const info = parseList((await c.exec(LIST_COMMAND)).stdout);
    if (info.tool) return; // the image has tmux/screen: covered by the desktop app's tests
    const ch = await c.shell({ cols: 80, rows: 24, command: attachCommand("nt-1", 80, 24) });
    let out = "";
    let code: number | undefined;
    ch.on("data", (b: Buffer) => (out += b.toString()));
    ch.stderr.on("data", (b: Buffer) => (out += b.toString()));
    ch.on("exit", (c2: number) => (code = c2));
    await new Promise((r) => ch.on("close", r));
    expect(code).toBe(127);
    expect(out).toContain("never installs software");
  });

  it("jumps through A, verifying the target's host key separately", async () => {
    const before = questions.length;
    const j = await cm.connect("j");
    expect(questions.length).toBe(before + 1);
    expect(questions.at(-1)?.hostPort).toBe("127.0.0.1:22");
    expect(questions.at(-1)?.role).toMatch(/via sshd-a/);
    expect((await j.exec("echo jumped")).stdout).toBe("jumped\n");
  });

  it("disconnect closes dependents; a changed host key is a hard error", async () => {
    await cm.disconnect("a");
    expect(cm.state("a")).toBe("disconnected");
    expect(cm.get("j")).toBeUndefined();
    await vault.update((d) => {
      d.hostKeys[`${HOST}:2222`][0].key = Buffer.from("tampered").toString("base64");
    });
    const err = await cm.connect("a").catch((e) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
    expect(cm.state("a")).toBe("error");
  });

  it("never logs secrets", () => {
    expect(logs.join("\n")).not.toMatch(/\bdev\b.*password|password.*\bdev\b/);
  });
});
