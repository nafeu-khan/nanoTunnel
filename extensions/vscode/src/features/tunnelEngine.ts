// Port forwarding over a server's existing ssh2 connection (no vscode import, so it can be
// tested directly against dev/sshd). Mirrors crates/ssh-core/src/tunnel.rs:
//  - local   (ssh -L): we listen on bindHost:bindPort, each connection becomes a direct-tcpip
//                      channel to targetHost:targetPort as seen from the server.
//  - remote  (ssh -R): the server listens on bindHost:bindPort, each connection arrives as a
//                      forwarded-tcpip channel and is connected to targetHost:targetPort here.
//  - dynamic (ssh -D): a SOCKS5 proxy here; every proxied connection leaves from the server.
import * as net from "node:net";
import type { Client, ClientChannel, TcpConnectionDetails, AcceptConnection, RejectConnection } from "ssh2";
import type { TunnelSpec } from "../core/types";
import { socks5Handshake, SOCKS_OK, SOCKS_REFUSED } from "./socks5";

export interface TunnelStats {
  /** Connections open right now. */
  active: number;
  /** Connections carried since start. */
  total: number;
  /** Bytes from this computer to the server. */
  bytesOut: number;
  /** Bytes from the server to this computer. */
  bytesIn: number;
  /** Connections that could not be opened (target refused / unreachable, bad SOCKS request…). */
  failed: number;
}

export interface EngineLog {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface RunningTunnel {
  readonly spec: TunnelSpec;
  /** Listening address: on this computer for local/dynamic, on the server for remote. */
  readonly listenHost: string;
  /** Actual listening port (the assigned one when 0 was requested). */
  readonly listenPort: number;
  readonly stats: TunnelStats;
  readonly stopped: boolean;
  /** Stops listening and closes every connection of this tunnel. Idempotent. */
  stop(): Promise<void>;
}

const nullLog: EngineLog = { info: () => undefined, warn: () => undefined };

export function isLoopbackHost(h: string): boolean {
  const s = h.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return s === "localhost" || s === "::1" || /^127(\.\d{1,3}){3}$/.test(s) || s === "::ffff:127.0.0.1";
}

/** host:port with brackets around IPv6 literals. */
export function formatHostPort(host: string, port: number): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

export function validateSpec(spec: TunnelSpec): string | undefined {
  const portOk = (p: unknown, allowZero: boolean): boolean =>
    typeof p === "number" && Number.isInteger(p) && p >= (allowZero ? 0 : 1) && p <= 65535;
  if (!spec.bindHost?.trim()) return "bind address is empty";
  if (!portOk(spec.bindPort, true)) return `invalid listening port ${String(spec.bindPort)}`;
  if (spec.kind !== "dynamic") {
    if (!spec.targetHost?.trim()) return "target host is empty";
    if (!portOk(spec.targetPort, false)) return `invalid target port ${String(spec.targetPort)}`;
  }
  return undefined;
}

/**
 * Accept errors (EMFILE, ENFILE, ENOBUFS…) mean we are out of resources: shed new connections
 * for a while instead of spinning on them, doubling the pause up to 1 s, reset on success.
 */
class Backoff {
  private ms = 0;
  private until = 0;
  hit(): number {
    this.ms = Math.min(1000, Math.max(10, this.ms * 2));
    this.until = Date.now() + this.ms;
    return this.ms;
  }
  reset(): void {
    this.ms = 0;
  }
  get active(): boolean {
    return Date.now() < this.until;
  }
}

/** Copies both ways between a local socket and a channel, counting bytes as they move. */
function pipe(sock: net.Socket, ch: ClientChannel, st: TunnelStats, track: Set<() => void>, initial?: Buffer): void {
  st.active++;
  st.total++;
  let closed = false;
  const kill = (): void => {
    if (closed) return;
    closed = true;
    st.active--;
    track.delete(kill);
    sock.destroy();
    try {
      ch.close();
    } catch {
      /* already closed */
    }
  };
  track.add(kill);
  sock.on("data", (b: Buffer) => (st.bytesOut += b.length));
  ch.on("data", (b: Buffer) => (st.bytesIn += b.length));
  sock.on("error", kill);
  ch.on("error", kill);
  sock.on("close", kill);
  ch.on("close", kill);
  if (initial?.length) {
    st.bytesOut += initial.length;
    ch.write(initial);
  }
  sock.pipe(ch);
  ch.pipe(sock);
  sock.resume();
}

function forwardOut(client: Client, srcIP: string, srcPort: number, host: string, port: number): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    try {
      client.forwardOut(srcIP, srcPort, host, port, (err, ch) => (err ? reject(err) : resolve(ch)));
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

type ForwardHandler = (info: TcpConnectionDetails, accept: AcceptConnection<ClientChannel>, reject: RejectConnection) => void;
/** One 'tcp connection' listener per client, routing by the port the server listens on. */
const routers = new WeakMap<Client, Map<number, ForwardHandler>>();
function remoteRouter(client: Client): Map<number, ForwardHandler> {
  let m = routers.get(client);
  if (!m) {
    const map = new Map<number, ForwardHandler>();
    client.on("tcp connection", (info, accept, reject) => {
      const h = map.get(info.destPort);
      if (h) h(info, accept, reject);
      else reject();
    });
    routers.set(client, map);
    m = map;
  }
  return m;
}

/** Starts a tunnel of any kind on an already authenticated client. */
export async function startTunnel(
  client: Client,
  spec: TunnelSpec,
  log: EngineLog = nullLog,
  onStopped?: () => void,
): Promise<RunningTunnel> {
  const bad = validateSpec(spec);
  if (bad) throw new Error(`Invalid tunnel: ${bad}`);
  return spec.kind === "remote" ? startRemote(client, spec, log, onStopped) : startListening(client, spec, log, onStopped);
}

async function startListening(
  client: Client,
  spec: TunnelSpec,
  log: EngineLog,
  onStopped?: () => void,
): Promise<RunningTunnel> {
  const stats: TunnelStats = { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 };
  const conns = new Set<() => void>();
  const pending = new Set<net.Socket>();
  const backoff = new Backoff();
  const target = formatHostPort(spec.targetHost ?? "", spec.targetPort ?? 0);
  let stopped = false;
  let port = spec.bindPort;

  const handleLocal = async (sock: net.Socket): Promise<void> => {
    const ch = await forwardOut(client, sock.remoteAddress ?? "127.0.0.1", sock.remotePort ?? 0, spec.targetHost!, spec.targetPort!);
    if (sock.destroyed) return void ch.close();
    pipe(sock, ch, stats, conns);
  };
  const handleSocks = async (sock: net.Socket): Promise<void> => {
    let req: { host: string; port: number; rest: Buffer };
    try {
      req = await socks5Handshake(sock);
    } catch (e) {
      throw new Error(`SOCKS request: ${(e as Error).message}`);
    }
    let ch: ClientChannel;
    try {
      ch = await forwardOut(client, sock.remoteAddress ?? "127.0.0.1", sock.remotePort ?? 0, req.host, req.port);
    } catch (e) {
      if (!sock.destroyed) sock.end(SOCKS_REFUSED);
      throw new Error(`SOCKS to ${formatHostPort(req.host, req.port)} refused: ${(e as Error).message}`);
    }
    if (sock.destroyed) return void ch.close();
    sock.write(SOCKS_OK);
    pipe(sock, ch, stats, conns, req.rest);
  };

  const server = net.createServer({ pauseOnConnect: true, noDelay: true }, (sock) => {
    // Shed connections while backing off after an accept error.
    if (stopped || backoff.active) return void sock.destroy();
    backoff.reset();
    pending.add(sock);
    sock.on("error", () => undefined); // errors after this are handled by pipe()
    const work = spec.kind === "dynamic" ? handleSocks(sock) : handleLocal(sock);
    work
      .catch((e: unknown) => {
        stats.failed++;
        log.warn(`tunnel ${formatHostPort(spec.bindHost, port)} → ${spec.kind === "dynamic" ? "SOCKS" : target}: ${(e as Error).message}`);
        sock.destroy();
      })
      .finally(() => pending.delete(sock));
  });
  await new Promise<void>((resolve, reject) => {
    const onErr = (e: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      const where = formatHostPort(spec.bindHost, spec.bindPort);
      if (e.code === "EADDRINUSE") reject(new Error(`${where} is already in use on this computer`));
      else if (e.code === "EACCES") reject(new Error(`no permission to listen on ${where} (ports below 1024 need privileges)`));
      else if (e.code === "EADDRNOTAVAIL") reject(new Error(`${spec.bindHost} is not an address of this computer`));
      else reject(new Error(`cannot listen on ${where}: ${e.message}`));
    };
    const onListening = (): void => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onListening);
    server.listen({ host: spec.bindHost, port: spec.bindPort, exclusive: true });
  });

  const addr = server.address();
  if (typeof addr === "object" && addr) port = addr.port;
  server.on("error", (e: NodeJS.ErrnoException) => {
    const ms = backoff.hit();
    log.warn(`tunnel ${formatHostPort(spec.bindHost, port)}: accept failed (${e.code ?? e.message}), pausing ${ms} ms`);
  });

  const onClientClose = (): void => void stop();
  client.once("close", onClientClose);
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    client.off("close", onClientClose);
    for (const k of [...conns]) k();
    for (const s of pending) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    onStopped?.();
  };
  return {
    spec,
    listenHost: spec.bindHost,
    listenPort: port,
    stats,
    get stopped() {
      return stopped;
    },
    stop,
  };
}

async function startRemote(client: Client, spec: TunnelSpec, log: EngineLog, onStopped?: () => void): Promise<RunningTunnel> {
  const stats: TunnelStats = { active: 0, total: 0, bytesOut: 0, bytesIn: 0, failed: 0 };
  const conns = new Set<() => void>();
  const router = remoteRouter(client);
  if (spec.bindPort !== 0 && router.has(spec.bindPort)) {
    throw new Error(`port ${spec.bindPort} on the server is already forwarded by another tunnel`);
  }
  const port = await new Promise<number>((resolve, reject) => {
    try {
      client.forwardIn(spec.bindHost, spec.bindPort, (err, assigned) => {
        if (err) {
          reject(
            new Error(
              `the server refused to listen on ${formatHostPort(spec.bindHost, spec.bindPort)} ` +
                "(port in use, below 1024, or AllowTcpForwarding off)",
            ),
          );
        } else resolve(spec.bindPort === 0 ? assigned : spec.bindPort);
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
  const target = formatHostPort(spec.targetHost!, spec.targetPort!);
  let stopped = false;
  router.set(port, (info, accept, reject) => {
    if (stopped) return reject();
    const sock = net.connect({ host: spec.targetHost!, port: spec.targetPort!, noDelay: true });
    sock.pause();
    sock.once("error", (e) => {
      stats.failed++;
      log.warn(`remote forward from ${formatHostPort(info.srcIP, info.srcPort)} to ${target}: ${e.message}`);
      reject();
    });
    sock.once("connect", () => {
      sock.removeAllListeners("error");
      if (stopped) {
        sock.destroy();
        return reject();
      }
      const ch = accept();
      pipe(sock, ch, stats, conns);
    });
  });

  const onClientClose = (): void => void stop();
  client.once("close", onClientClose);
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    client.off("close", onClientClose);
    if (router.get(port)) router.delete(port);
    for (const k of [...conns]) k();
    await new Promise<void>((r) => {
      // Never hang on a dying connection.
      const t = setTimeout(r, 3000);
      try {
        client.unforwardIn(spec.bindHost, port, () => {
          clearTimeout(t);
          r();
        });
      } catch {
        clearTimeout(t);
        r(); // not connected any more: the server dropped the listener already
      }
    });
    onStopped?.();
  };
  return {
    spec,
    listenHost: spec.bindHost,
    listenPort: port,
    stats,
    get stopped() {
      return stopped;
    },
    stop,
  };
}
