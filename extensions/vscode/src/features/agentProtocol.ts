// OpenSSH agent protocol (draft-miller-ssh-agent): framing, message encode/decode and
// signing. Pure module (no vscode import) so it is unit-testable.
//
// Supported: REQUEST_IDENTITIES, SIGN_REQUEST (ed25519, ecdsa-sha2-nistp256/384/521,
// RSA with the rsa-sha2-256 / rsa-sha2-512 flags), and the session-bind@openssh.com
// extension as a logging hint. Everything else (add/remove keys, lock, ...) gets FAILURE:
// keys come only from the vault. Legacy "ssh-rsa" (SHA-1) signatures are refused.
import * as crypto from "node:crypto";
import { utils as sshUtils } from "ssh2";

export const MSG = {
  FAILURE: 5,
  SUCCESS: 6,
  REQUEST_IDENTITIES: 11,
  IDENTITIES_ANSWER: 12,
  SIGN_REQUEST: 13,
  SIGN_RESPONSE: 14,
  EXTENSION: 27,
} as const;

export const SIGN_FLAG_RSA_SHA2_256 = 2;
export const SIGN_FLAG_RSA_SHA2_512 = 4;
/** Larger messages are refused (OpenSSH uses the same limit). */
export const MAX_MESSAGE = 256 * 1024;

// ------------------------------------------------------------------ wire helpers

export class Reader {
  private off = 0;
  constructor(private readonly buf: Buffer) {}
  get remaining(): number {
    return this.buf.length - this.off;
  }
  byte(): number {
    if (this.remaining < 1) throw new Error("agent: truncated message");
    return this.buf[this.off++];
  }
  uint32(): number {
    if (this.remaining < 4) throw new Error("agent: truncated message");
    const v = this.buf.readUInt32BE(this.off);
    this.off += 4;
    return v;
  }
  string(): Buffer {
    const n = this.uint32();
    if (this.remaining < n) throw new Error("agent: truncated message");
    const v = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return v;
  }
  bool(): boolean {
    return this.byte() !== 0;
  }
}

export function sshString(b: Buffer | string): Buffer {
  const data = typeof b === "string" ? Buffer.from(b, "utf8") : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, data]);
}

function uint32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

/** SSH mpint from an unsigned big-endian integer. */
export function mpint(unsigned: Buffer): Buffer {
  let i = 0;
  while (i < unsigned.length && unsigned[i] === 0) i++;
  let v = unsigned.subarray(i);
  if (v.length && v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return sshString(v);
}

/** One framed message: uint32 length, byte type, payload. */
export function frame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([uint32(payload.length + 1), Buffer.from([type]), payload]);
}

/** Splits a stream into messages. Throws on oversized frames (the caller drops the client). */
export class FrameDecoder {
  private pending: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): { type: number; body: Buffer }[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const out: { type: number; body: Buffer }[] = [];
    while (this.pending.length >= 4) {
      const len = this.pending.readUInt32BE(0);
      if (len < 1 || len > MAX_MESSAGE) throw new Error(`agent: bad message length ${len}`);
      if (this.pending.length < 4 + len) break;
      out.push({ type: this.pending[4], body: Buffer.from(this.pending.subarray(5, 4 + len)) });
      this.pending = this.pending.subarray(4 + len);
    }
    return out;
  }
}

// ------------------------------------------------------------------ messages

export interface Identity {
  /** Public key blob (SSH wire format). */
  blob: Buffer;
  comment: string;
}

export function encodeIdentitiesAnswer(ids: Identity[]): Buffer {
  return frame(MSG.IDENTITIES_ANSWER, Buffer.concat([uint32(ids.length), ...ids.flatMap((i) => [sshString(i.blob), sshString(i.comment)])]));
}

export function decodeIdentitiesAnswer(body: Buffer): Identity[] {
  const r = new Reader(body);
  const n = r.uint32();
  const out: Identity[] = [];
  for (let i = 0; i < n; i++) out.push({ blob: r.string(), comment: r.string().toString("utf8") });
  return out;
}

export interface SignRequest {
  blob: Buffer;
  data: Buffer;
  flags: number;
}

export function encodeSignRequest(req: SignRequest): Buffer {
  return frame(MSG.SIGN_REQUEST, Buffer.concat([sshString(req.blob), sshString(req.data), uint32(req.flags)]));
}

export function decodeSignRequest(body: Buffer): SignRequest {
  const r = new Reader(body);
  return { blob: r.string(), data: r.string(), flags: r.uint32() };
}

export function encodeSignResponse(signature: Buffer): Buffer {
  return frame(MSG.SIGN_RESPONSE, sshString(signature));
}

export function decodeSignResponse(body: Buffer): Buffer {
  return new Reader(body).string();
}

export const FAILURE = frame(MSG.FAILURE);
export const SUCCESS = frame(MSG.SUCCESS);

/** session-bind@openssh.com: the server host key the client is talking to (a hint for logs). */
export function decodeExtension(body: Buffer): { name: string; hostKey?: Buffer } {
  const r = new Reader(body);
  const name = r.string().toString("utf8");
  if (name !== "session-bind@openssh.com") return { name };
  try {
    return { name, hostKey: r.string() };
  } catch {
    return { name };
  }
}

/** Username from a publickey userauth request (the data the client asks us to sign). */
export function userFromSignData(data: Buffer): string | undefined {
  try {
    const r = new Reader(data);
    r.string(); // session id
    if (r.byte() !== 50) return undefined; // SSH_MSG_USERAUTH_REQUEST
    return r.string().toString("utf8");
  } catch {
    return undefined;
  }
}

/** Key type ("ssh-ed25519", ...) from a public key blob. */
export function blobType(blob: Buffer): string {
  try {
    return new Reader(blob).string().toString("utf8");
  } catch {
    return "";
  }
}

/** Public blob from an OpenSSH public key line ("ssh-ed25519 AAAA... comment"). */
export function blobFromPublicLine(line: string): Buffer | undefined {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2) return undefined;
  const blob = Buffer.from(parts[1], "base64");
  return blobType(blob) === parts[0] ? blob : undefined;
}

// ------------------------------------------------------------------ signing

/**
 * Signs `data` with an OpenSSH/PEM private key, as an agent would, and returns the
 * signature blob (string algorithm, string signature). Throws on unsupported keys/flags.
 * `expectBlob`: the public key the client asked for; the private key must match it.
 */
export function agentSign(privateKey: string, passphrase: string | undefined, data: Buffer, flags: number, expectBlob?: Buffer): Buffer {
  const parsed = sshUtils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) throw new Error(`cannot read the private key: ${parsed.message}`);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || !key.isPrivateKey()) throw new Error("not a private key");
  if (expectBlob && !key.getPublicSSH().equals(expectBlob)) throw new Error("the private key does not match the requested public key");
  const pkey = crypto.createPrivateKey(key.getPrivatePEM());
  const type = key.type as string;
  if (type === "ssh-ed25519") {
    return Buffer.concat([sshString(type), sshString(crypto.sign(null, data, pkey))]);
  }
  if (type === "ssh-rsa") {
    let alg: string;
    let hash: string;
    if (flags & SIGN_FLAG_RSA_SHA2_512) [alg, hash] = ["rsa-sha2-512", "sha512"];
    else if (flags & SIGN_FLAG_RSA_SHA2_256) [alg, hash] = ["rsa-sha2-256", "sha256"];
    else throw new Error("legacy ssh-rsa (SHA-1) signatures are refused; the server must accept rsa-sha2-256/512");
    return Buffer.concat([sshString(alg), sshString(crypto.sign(hash, data, pkey))]);
  }
  const ecHash: Record<string, [string, number]> = {
    "ecdsa-sha2-nistp256": ["sha256", 32],
    "ecdsa-sha2-nistp384": ["sha384", 48],
    "ecdsa-sha2-nistp521": ["sha512", 66],
  };
  const ec = ecHash[type];
  if (ec) {
    const sig = crypto.sign(ec[0], data, { key: pkey, dsaEncoding: "ieee-p1363" });
    const r = sig.subarray(0, ec[1]);
    const s = sig.subarray(ec[1]);
    return Buffer.concat([sshString(type), sshString(Buffer.concat([mpint(r), mpint(s)]))]);
  }
  throw new Error(`unsupported key type ${type}`);
}
