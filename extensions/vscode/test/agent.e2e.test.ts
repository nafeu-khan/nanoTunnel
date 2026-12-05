// End-to-end: our AgentServer logs in to the dev sshd (dev/sshd/run.sh, :2222) for ssh2's Client
// (`agent: <socket>`) and for the real OpenSSH client using a generated hand-off config.
// Run with NT_NET=host; skipped when the server is not up. The test keys are added to dev's
// ~/.ssh/authorized_keys on that throwaway container only, tagged, and removed afterwards.
import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, utils } from "ssh2";
import { Reader, agentSign, blobFromPublicLine } from "../src/features/agentProtocol";
import { AgentServer, type SignContext } from "../src/features/agentServer";
import { handoffBlock, knownHostsLines } from "../src/features/sshConfig";

const HOST = process.env.NT_TEST_SSH_HOST ?? "127.0.0.1";
const PORT = 2222;
const TAG = `nanotunnel-agent-test-${crypto.randomBytes(4).toString("hex")}`;

function reachable(): Promise<boolean> {
  return new Promise((r) => {
    const s = net.connect(PORT, HOST);
    s.setTimeout(1000);
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
    s.once("timeout", () => (s.destroy(), r(false)));
  });
}

function login(cfg: Record<string, unknown>): Promise<{ client: Client; hostKey: Buffer }> {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let hostKey: Buffer = Buffer.alloc(0);
    c.once("ready", () => resolve({ client: c, hostKey }));
    c.once("error", reject);
    c.connect({
      host: HOST,
      port: PORT,
      username: "dev",
      readyTimeout: 10000,
      // Test-only: the throwaway dev server's key is captured, not verified.
      hostVerifier: (k: Buffer) => ((hostKey = Buffer.from(k)), true),
      ...cfg,
    });
  });
}

function run(client: Client, cmd: string): Promise<string> {
  return new Promise((resolve, reject) =>
    client.exec(cmd, (err, ch) => {
      if (err) return reject(err);
      let out = "";
      ch.on("data", (d: Buffer) => (out += d.toString()));
      ch.stderr.on("data", () => undefined);
      ch.on("close", () => resolve(out));
    }),
  );
}

type Key = { name: string; private: string; public: string };
function gen(name: string, type: "ed25519" | "ecdsa" | "rsa", bits?: number): Key {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const k = (utils as any).generateKeyPairSync(type, { comment: `${TAG} ${name}`, ...(bits ? { bits } : {}) });
  return { name, private: k.private, public: k.public };
}

describe("agent end-to-end against dev sshd :2222", () => {
  let up = false;
  const keys = [gen("ed25519", "ed25519"), gen("ecdsa", "ecdsa", 256), gen("rsa", "rsa", 2048)];
  let only = "";
  const signed: SignContext[] = [];
  const agent = new AgentServer({
    identities: async () => keys.filter((k) => !only || k.name === only).map((k) => ({ blob: blobFromPublicLine(k.public)!, comment: k.name })),
    sign: async (req) => {
      const k = keys.find((x) => blobFromPublicLine(x.public)!.equals(req.blob));
      if (!k) return undefined;
      signed.push(req);
      return agentSign(k.private, undefined, req.data, req.flags, req.blob);
    },
  });
  let tmp = "";
  let hostKey: Buffer = Buffer.alloc(0);

  beforeAll(async () => {
    up = await reachable();
    if (!up) return;
    const { client, hostKey: hk } = await login({ password: "dev" });
    hostKey = hk;
    const lines = keys.map((k) => k.public.trim()).join("\n");
    await run(client, `umask 077; mkdir -p ~/.ssh && printf '%s\\n' '${lines}' >> ~/.ssh/authorized_keys`);
    client.end();
    await agent.listen();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nt-e2e-"));
  });

  afterAll(async () => {
    await agent.close();
    if (!up) return;
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    try {
      const { client } = await login({ password: "dev" });
      await run(client, `sed -i '/${TAG}/d' ~/.ssh/authorized_keys`);
      client.end();
    } catch {
      /* the container is throwaway */
    }
  });

  it("socket is 0600 inside a 0700 directory", (ctx) => {
    if (!up) return ctx.skip("dev sshd :2222 not running");
    if (process.platform === "win32") return;
    expect(fs.statSync(agent.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(agent.path)).mode & 0o777).toBe(0o700);
  });

  for (const name of ["ed25519", "ecdsa", "rsa"]) {
    it(`ssh2 Client logs in with the ${name} key through the agent`, async (ctx) => {
      if (!up) return ctx.skip("dev sshd :2222 not running");
      only = name;
      signed.length = 0;
      const { client } = await login({ agent: agent.path });
      expect((await run(client, "echo ok")).trim()).toBe("ok");
      client.end();
      expect(signed.length).toBe(1);
      expect(signed[0].user).toBe("dev");
      if (name === "rsa") expect(signed[0].flags & 6).not.toBe(0); // rsa-sha2-256/512, never SHA-1
    });
  }

  it("OpenSSH logs in with the generated hand-off config (agent + pinned known_hosts)", async (ctx) => {
    if (!up) return ctx.skip("dev sshd :2222 not running");
    only = "ed25519";
    signed.length = 0;
    const pub = path.join(tmp, "k.pub");
    fs.writeFileSync(pub, keys[0].public, { mode: 0o600 });
    const kh = path.join(tmp, "known_hosts");
    const type = new Reader(hostKey).string().toString();
    fs.writeFileSync(kh, knownHostsLines([{ host: HOST, port: PORT, type, key: hostKey.toString("base64") }]), { mode: 0o600 });
    const cfg = path.join(tmp, "ssh_config");
    const block = handoffBlock({ alias: "nanotunnel-test", host: HOST, port: PORT, user: "dev", identityAgent: agent.path, identityFile: pub, identitiesOnly: true, knownHostsFile: kh });
    fs.writeFileSync(cfg, block, { mode: 0o600 });
    const ssh = (extra: string[] = []) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) =>
        execFile("ssh", ["-F", cfg, "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ...extra, "nanotunnel-test", "echo", "hello"], { env: { ...process.env, SSH_AUTH_SOCK: "" } }, (e, out, err) =>
          resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out, err }),
        ),
      );
    const okRun = await ssh();
    expect(okRun.err).toBe("");
    expect(okRun.out.trim()).toBe("hello");
    expect(signed.length).toBe(1);
    // OpenSSH >= 8.9 binds the session to the host key: the agent knows which server it signs for.
    expect(signed[0].hostKey?.equals(hostKey)).toBe(true);

    // A different pinned key: StrictHostKeyChecking refuses, nothing is signed.
    signed.length = 0;
    const other = (utils as any).generateKeyPairSync("ed25519") as { public: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
    fs.writeFileSync(kh, knownHostsLines([{ host: HOST, port: PORT, type: "ssh-ed25519", key: other.public.split(" ")[1] }]));
    const bad = await ssh();
    expect(bad.code).not.toBe(0);
    expect(bad.err).toMatch(/host key/i);
    expect(signed.length).toBe(0);
  });

  it("answers FAILURE for keys it does not serve", async (ctx) => {
    if (!up) return ctx.skip("dev sshd :2222 not running");
    only = "none";
    await expect(login({ agent: agent.path })).rejects.toThrow();
  });
});
