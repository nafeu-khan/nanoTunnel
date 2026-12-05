// SOCKS5 (RFC 1928) server side: CONNECT only, no authentication, IPv4 / IPv6 / domain names
// (resolved by the SSH server, as `ssh -D` does). Pure parsing functions are separate from the
// socket handshake so they can be unit-tested. Mirrors crates/ssh-core/src/tunnel.rs.
import type { Socket } from "node:net";

export type ParseResult<T> =
  | { status: "incomplete" }
  | { status: "error"; message: string; /** bytes to send to the client before closing */ reply?: Buffer }
  | ({ status: "ok"; consumed: number } & T);

/** Reply with an error code; the bound address is zeros, as OpenSSH sends. */
export function socksReply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}
export const SOCKS_OK = socksReply(0);
export const SOCKS_REFUSED = socksReply(5);
export const SOCKS_GENERAL_FAILURE = socksReply(1);

/** Client greeting: VER NMETHODS METHODS... We only accept method 0 (no auth). */
export function parseGreeting(buf: Buffer): ParseResult<{ reply: Buffer }> {
  if (buf.length < 2) return { status: "incomplete" };
  if (buf[0] !== 5) return { status: "error", message: "not a SOCKS5 client" };
  const n = buf[1];
  if (buf.length < 2 + n) return { status: "incomplete" };
  const methods = buf.subarray(2, 2 + n);
  if (!methods.includes(0)) {
    return { status: "error", message: "client wants authentication", reply: Buffer.from([5, 0xff]) };
  }
  return { status: "ok", consumed: 2 + n, reply: Buffer.from([5, 0]) };
}

function ipv6ToString(b: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  // Compress the longest run of zero groups (RFC 5952).
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === "0") j++;
    if (j - i > bestLen && j - i > 1) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  if (bestStart < 0) return groups.join(":");
  const head = groups.slice(0, bestStart).join(":");
  const tail = groups.slice(bestStart + bestLen).join(":");
  return `${head}::${tail}`;
}

/** Request: VER CMD RSV ATYP DST.ADDR DST.PORT */
export function parseRequest(buf: Buffer): ParseResult<{ host: string; port: number }> {
  if (buf.length < 4) return { status: "incomplete" };
  if (buf[0] !== 5) return { status: "error", message: "bad request version" };
  if (buf[1] !== 1) return { status: "error", message: "only CONNECT is supported", reply: socksReply(7) };
  let host: string;
  let p: number;
  switch (buf[3]) {
    case 1:
      if (buf.length < 4 + 4 + 2) return { status: "incomplete" };
      host = Array.from(buf.subarray(4, 8)).join(".");
      p = 8;
      break;
    case 3: {
      if (buf.length < 5) return { status: "incomplete" };
      const len = buf[4];
      if (buf.length < 5 + len + 2) return { status: "incomplete" };
      if (len === 0) return { status: "error", message: "empty domain name", reply: socksReply(1) };
      const name = buf.subarray(5, 5 + len);
      // Reject control characters / invalid UTF-8 instead of forwarding garbage.
      host = new TextDecoder("utf-8", { fatal: false }).decode(name);
      if (/[\u0000-\u001f\u007f�]/.test(host)) {
        return { status: "error", message: "bad domain name", reply: socksReply(1) };
      }
      p = 5 + len;
      break;
    }
    case 4:
      if (buf.length < 4 + 16 + 2) return { status: "incomplete" };
      host = ipv6ToString(buf.subarray(4, 20));
      p = 20;
      break;
    default:
      return { status: "error", message: "bad address type", reply: socksReply(8) };
  }
  const port = buf.readUInt16BE(p);
  return { status: "ok", consumed: p + 2, host, port };
}

/**
 * Runs the greeting + request on a fresh socket. Resolves with the target and any bytes the
 * client already sent after the request (pipelined data). The caller writes the final reply.
 */
export function socks5Handshake(
  sock: Socket,
  timeoutMs = 10_000,
): Promise<{ host: string; port: number; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let stage: "greeting" | "request" = "greeting";
    const done = (err?: Error, v?: { host: string; port: number; rest: Buffer }): void => {
      clearTimeout(timer);
      // Stop the flowing stream so no byte is lost before the caller pipes the socket.
      sock.pause();
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("close", onClose);
      if (err) reject(err);
      else if (v) resolve(v);
    };
    const onErr = (e: Error): void => done(e);
    const onClose = (): void => done(new Error("client closed during SOCKS handshake"));
    const timer = setTimeout(() => done(new Error("SOCKS handshake timed out")), timeoutMs);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 600) return done(new Error("SOCKS handshake too long"));
      for (;;) {
        if (stage === "greeting") {
          const r = parseGreeting(buf);
          if (r.status === "incomplete") return;
          if (r.status === "error") {
            if (r.reply) sock.write(r.reply);
            return done(new Error(r.message));
          }
          sock.write(r.reply);
          buf = buf.subarray(r.consumed);
          stage = "request";
          continue;
        }
        const r = parseRequest(buf);
        if (r.status === "incomplete") return;
        if (r.status === "error") {
          if (r.reply) sock.write(r.reply);
          return done(new Error(r.message));
        }
        return done(undefined, { host: r.host, port: r.port, rest: Buffer.from(buf.subarray(r.consumed)) });
      }
    };
    sock.on("data", onData);
    sock.on("error", onErr);
    sock.on("close", onClose);
    // Sockets accepted with pauseOnConnect stay paused until resumed explicitly.
    sock.resume();
  });
}
