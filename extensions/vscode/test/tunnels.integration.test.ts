// Integration against dev/sshd (dev/sshd/run.sh): :2222 with SFTP, :2223 without, user dev/dev.
// Run with NT_NET=host so 127.0.0.1:2222 is reachable; skipped when the servers are not up.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as net from "node:net";
import { Client, SFTPWrapper } from "ssh2";
import type { Connection, ServerProfile } from "../src/core/types";
import { startTunnel } from "../src/features/tunnelEngine";
import { openMetricsSource, readDisksAndInfo } from "../src/features/metricsSource";
import { Sampler } from "../src/features/procParse";

const HOST = process.env.NT_TEST_SSH_HOST ?? "127.0.0.1";

function reachable(port: number): Promise<boolean> {
  return new Promise((r) => {
    const s = net.connect(port, HOST);
    s.setTimeout(1000);
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
    s.once("timeout", () => (s.destroy(), r(false)));
  });
}

function connect(port: number): Promise<Client> {
  return new Promise((resolve, reject) => {
    const c = new Client();
    c.once("ready", () => resolve(c));
    c.once("error", reject);
    // Test-only: the throwaway dev server's key is not pinned.
    c.connect({ host: HOST, port, username: "dev", password: "dev", readyTimeout: 10000, hostVerifier: () => true });
  });
}

function fakeConnection(client: Client, port: number): Connection {
  let sftp: Promise<SFTPWrapper> | undefined;
  const server: ServerProfile = { id: "t", name: "test", host: HOST, port, user: "dev", auth: "password" };
  return {
    server,
    client,
    sftp: () => (sftp ??= new Promise((res, rej) => client.sftp((e, s) => (e ? rej(e) : res(s))))),
    exec: (cmd) =>
      new Promise((res, rej) =>
        client.exec(cmd, (e, ch) => {
          if (e) return rej(e);
          let stdout = "";
          let stderr = "";
          ch.on("data", (d: Buffer) => (stdout += d.toString()));
          ch.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
          ch.on("close", (code: number | null) => res({ code, stdout, stderr }));
        }),
      ),
    shell: () => Promise.reject(new Error("unused")),
  };
}

/** Reads until the first line (the SSH identification string). */
function readBanner(sock: net.Socket, prefix?: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let skipped = prefix ? 0 : -1;
    const t = setTimeout(() => reject(new Error(`no banner, got ${JSON.stringify(buf)}`)), 5000);
    sock.on("data", (d: Buffer) => {
      let b = d;
      if (prefix && skipped < prefix.length) {
        const n = Math.min(prefix.length - skipped, b.length);
        skipped += n;
        b = b.subarray(n);
      }
      buf += b.toString("latin1");
      const i = buf.indexOf("\n");
      if (i >= 0) {
        clearTimeout(t);
        resolve(buf.slice(0, i).trim());
      }
    });
    sock.once("error", reject);
  });
}

describe("tunnels against dev sshd :2222", () => {
  let client: Client | undefined;
  beforeAll(async () => {
    if (await reachable(2222)) client = await connect(2222);
  });
  afterAll(() => client?.end());

  it("-L carries a connection to the server's own sshd and counts bytes", async (ctx) => {
    if (!client) return ctx.skip("dev sshd :2222 not running");
    const c = client;
    const t = await startTunnel(c, { id: "l", kind: "local", bindHost: "127.0.0.1", bindPort: 0, targetHost: "127.0.0.1", targetPort: 22 });
    expect(t.listenPort).toBeGreaterThan(0);
    const s = net.connect(t.listenPort, "127.0.0.1");
    expect(await readBanner(s)).toMatch(/^SSH-2\.0-OpenSSH/);
    expect(t.stats.total).toBe(1);
    expect(t.stats.bytesIn).toBeGreaterThan(0);
    s.destroy();
    await t.stop();
    expect(t.stopped).toBe(true);
    await expect(new Promise((res, rej) => net.connect(t.listenPort, "127.0.0.1").once("connect", res).once("error", rej))).rejects.toThrow();
  });

  it("-L to a closed port counts a failure", async (ctx) => {
    if (!client) return ctx.skip("dev sshd :2222 not running");
    const c = client;
    const t = await startTunnel(c, { id: "l2", kind: "local", bindHost: "127.0.0.1", bindPort: 0, targetHost: "127.0.0.1", targetPort: 1 });
    const s = net.connect(t.listenPort, "127.0.0.1");
    await new Promise((r) => s.once("close", r));
    expect(t.stats.failed).toBe(1);
    await t.stop();
  });

  it("-D (SOCKS5) with a domain name and with IPv4 reads the SSH banner", async (ctx) => {
    if (!client) return ctx.skip("dev sshd :2222 not running");
    const c = client;
    const t = await startTunnel(c, { id: "d", kind: "dynamic", bindHost: "127.0.0.1", bindPort: 0 });
    for (const addr of [Buffer.concat([Buffer.from([3, 9]), Buffer.from("localhost")]), Buffer.from([1, 127, 0, 0, 1])]) {
      const s = net.connect(t.listenPort, "127.0.0.1");
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), addr, Buffer.from([0, 22])]));
      // Replies: [5,0] greeting + 10-byte CONNECT reply, then the banner.
      const banner = await readBanner(s, Buffer.alloc(12));
      expect(banner).toMatch(/^SSH-2\.0-OpenSSH/);
      s.destroy();
    }
    expect(t.stats.total).toBe(2);
    await t.stop();
  });

  it("-R: the server listens and connections reach a local server", async (ctx) => {
    if (!client) return ctx.skip("dev sshd :2222 not running");
    const c = client;
    const local = net.createServer((s) => s.end("hello-from-local\n"));
    await new Promise<void>((r) => local.listen(0, "127.0.0.1", r));
    const lp = (local.address() as net.AddressInfo).port;
    const t = await startTunnel(c, { id: "r", kind: "remote", bindHost: "127.0.0.1", bindPort: 0, targetHost: "127.0.0.1", targetPort: lp });
    expect(t.listenPort).toBeGreaterThan(0);
    const conn = fakeConnection(c, 2222);
    const r = await conn.exec(`bash -c 'exec 3<>/dev/tcp/127.0.0.1/${t.listenPort}; head -n1 <&3'`);
    expect(r.stdout.trim()).toBe("hello-from-local");
    expect(t.stats.total).toBe(1);
    await t.stop();
    local.close();
  });

  it("dashboard source: SFTP tier, zero-process sampling, disks via statvfs", async (ctx) => {
    if (!client) return ctx.skip("dev sshd :2222 not running");
    const c = client;
    const conn = fakeConnection(c, 2222);
    const src = await openMetricsSource(conn);
    expect(src.tier).toBe("sftp");
    const sampler = new Sampler();
    sampler.push(await src.sample());
    await new Promise((r) => setTimeout(r, 300));
    const m = sampler.push(await src.sample());
    expect(m.mem.totalKb).toBeGreaterThan(0);
    expect(m.uptimeSecs).toBeGreaterThan(0);
    const d = await readDisksAndInfo(conn, "sftp");
    expect(d.info.os).toMatch(/Ubuntu/);
    expect(d.disks.length).toBeGreaterThan(0);
    src.close();
  });
});

describe("dashboard against dev sshd :2223 (no SFTP)", () => {
  it("falls back to the exec loop and closes it", async (ctx) => {
    if (!(await reachable(2223))) return ctx.skip("dev sshd :2223 not running");
    const client = await connect(2223);
    try {
      const conn = fakeConnection(client, 2223);
      const src = await openMetricsSource(conn);
      expect(src.tier).toBe("exec");
      const s1 = await src.sample();
      const s2 = await src.sample();
      expect(s2.uptimeSecs).toBeGreaterThanOrEqual(s1.uptimeSecs);
      expect(s2.mem.totalKb).toBeGreaterThan(0);
      const d = await readDisksAndInfo(conn, "exec");
      expect(d.info.os).toMatch(/Ubuntu/);
      expect(d.disks.length).toBeGreaterThan(0);
      src.close();
      await expect(src.sample()).rejects.toThrow();
      // The bash loop must be gone shortly after close.
      await new Promise((r) => setTimeout(r, 300));
      const ps = await conn.exec("pgrep -u dev -fc '[m]apfile' || true");
      expect(ps.stdout.trim()).toBe("0");
    } finally {
      client.end();
    }
  });
});
