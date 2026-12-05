// ssh-agent protocol: framing, encode/decode and signatures for every supported key type.
import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { utils } from "ssh2";
import {
  FrameDecoder,
  MAX_MESSAGE,
  MSG,
  Reader,
  SIGN_FLAG_RSA_SHA2_256,
  SIGN_FLAG_RSA_SHA2_512,
  agentSign,
  blobFromPublicLine,
  decodeExtension,
  decodeIdentitiesAnswer,
  decodeSignRequest,
  decodeSignResponse,
  encodeIdentitiesAnswer,
  encodeSignRequest,
  encodeSignResponse,
  frame,
  mpint,
  sshString,
  userFromSignData,
} from "../src/features/agentProtocol";

function keypair(type: "ed25519" | "ecdsa" | "rsa", bits?: number, passphrase?: string) {
  const opts: Record<string, unknown> = { comment: "test" };
  if (bits) opts.bits = bits;
  if (passphrase) Object.assign(opts, { passphrase, cipher: "aes256-ctr", rounds: 4 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (utils as any).generateKeyPairSync(type, opts) as { private: string; public: string };
}

/** Verifies an agent signature blob with node:crypto against the public key line. */
function verify(pubLine: string, data: Buffer, sigBlob: Buffer): string {
  const r = new Reader(sigBlob);
  const alg = r.string().toString();
  const sig = r.string();
  const parsed = utils.parseKey(pubLine);
  if (parsed instanceof Error) throw parsed;
  const pub = crypto.createPublicKey(parsed.getPublicPEM());
  let ok: boolean;
  if (alg === "ssh-ed25519") ok = crypto.verify(null, data, pub, sig);
  else if (alg === "rsa-sha2-256") ok = crypto.verify("sha256", data, pub, sig);
  else if (alg === "rsa-sha2-512") ok = crypto.verify("sha512", data, pub, sig);
  else {
    const size = { "ecdsa-sha2-nistp256": 32, "ecdsa-sha2-nistp384": 48, "ecdsa-sha2-nistp521": 66 }[alg]!;
    const hash = { "ecdsa-sha2-nistp256": "sha256", "ecdsa-sha2-nistp384": "sha384", "ecdsa-sha2-nistp521": "sha512" }[alg]!;
    const sr = new Reader(sig);
    const fix = (b: Buffer) => {
      const t = b[0] === 0 ? b.subarray(1) : b;
      return Buffer.concat([Buffer.alloc(size - t.length), t]);
    };
    const p1363 = Buffer.concat([fix(sr.string()), fix(sr.string())]);
    ok = crypto.verify(hash, data, { key: pub, dsaEncoding: "ieee-p1363" }, p1363);
  }
  if (!ok) throw new Error(`bad ${alg} signature`);
  return alg;
}

describe("agent framing", () => {
  it("splits and joins frames across chunk boundaries", () => {
    const a = frame(MSG.REQUEST_IDENTITIES);
    const b = encodeSignRequest({ blob: Buffer.from("blob"), data: Buffer.from("data"), flags: 4 });
    const all = Buffer.concat([a, b]);
    const d = new FrameDecoder();
    const got = [...d.push(all.subarray(0, 3)), ...d.push(all.subarray(3, 9)), ...d.push(all.subarray(9))];
    expect(got.map((m) => m.type)).toEqual([MSG.REQUEST_IDENTITIES, MSG.SIGN_REQUEST]);
    expect(decodeSignRequest(got[1].body)).toEqual({ blob: Buffer.from("blob"), data: Buffer.from("data"), flags: 4 });
  });

  it("refuses oversized and empty frames", () => {
    const big = Buffer.alloc(4);
    big.writeUInt32BE(MAX_MESSAGE + 1);
    expect(() => new FrameDecoder().push(big)).toThrow(/length/);
    expect(() => new FrameDecoder().push(Buffer.alloc(4))).toThrow(/length/);
  });

  it("encodes identities and sign responses like OpenSSH", () => {
    const ids = [
      { blob: Buffer.from([1, 2, 3]), comment: "one" },
      { blob: Buffer.from([4]), comment: "twö" },
    ];
    const msg = encodeIdentitiesAnswer(ids);
    expect(msg.readUInt32BE(0)).toBe(msg.length - 4);
    expect(msg[4]).toBe(MSG.IDENTITIES_ANSWER);
    expect(decodeIdentitiesAnswer(msg.subarray(5))).toEqual(ids);
    const resp = encodeSignResponse(Buffer.from("sig"));
    expect(resp[4]).toBe(MSG.SIGN_RESPONSE);
    expect(decodeSignResponse(resp.subarray(5))).toEqual(Buffer.from("sig"));
    expect(frame(MSG.FAILURE)).toEqual(Buffer.from([0, 0, 0, 1, 5]));
  });

  it("decodes truncated input as an error, not garbage", () => {
    expect(() => decodeSignRequest(Buffer.from([0, 0, 0, 9, 1]))).toThrow(/truncated/);
  });

  it("mpint adds a sign byte and strips leading zeros", () => {
    expect(mpint(Buffer.from([0, 0, 0x7f]))).toEqual(Buffer.from([0, 0, 0, 1, 0x7f]));
    expect(mpint(Buffer.from([0x80]))).toEqual(Buffer.from([0, 0, 0, 2, 0, 0x80]));
  });

  it("reads the user of a userauth request and session-bind host keys", () => {
    const data = Buffer.concat([sshString(Buffer.alloc(32, 7)), Buffer.from([50]), sshString("dev"), sshString("ssh-connection"), sshString("publickey")]);
    expect(userFromSignData(data)).toBe("dev");
    expect(userFromSignData(Buffer.from("junk"))).toBeUndefined();
    const ext = Buffer.concat([sshString("session-bind@openssh.com"), sshString(Buffer.from("hostkey")), sshString("sid"), sshString("sig"), Buffer.from([0])]);
    expect(decodeExtension(ext)).toEqual({ name: "session-bind@openssh.com", hostKey: Buffer.from("hostkey") });
    expect(decodeExtension(sshString("other@x")).name).toBe("other@x");
  });
});

describe("agent signatures", () => {
  const data = crypto.randomBytes(100);

  it("ed25519", () => {
    const k = keypair("ed25519");
    const blob = blobFromPublicLine(k.public)!;
    expect(verify(k.public, data, agentSign(k.private, undefined, data, 0, blob))).toBe("ssh-ed25519");
  });

  for (const bits of [256, 384, 521]) {
    it(`ecdsa nistp${bits}`, () => {
      const k = keypair("ecdsa", bits);
      expect(verify(k.public, data, agentSign(k.private, undefined, data, 0, blobFromPublicLine(k.public)))).toBe(`ecdsa-sha2-nistp${bits}`);
    });
  }

  it("rsa honours the sha2 flags and refuses SHA-1", () => {
    const k = keypair("rsa", 2048);
    expect(verify(k.public, data, agentSign(k.private, undefined, data, SIGN_FLAG_RSA_SHA2_256))).toBe("rsa-sha2-256");
    expect(verify(k.public, data, agentSign(k.private, undefined, data, SIGN_FLAG_RSA_SHA2_512))).toBe("rsa-sha2-512");
    expect(() => agentSign(k.private, undefined, data, 0)).toThrow(/SHA-1/);
  });

  it("encrypted keys need their passphrase; wrong public key is refused", () => {
    const k = keypair("ed25519", undefined, "pp-123456");
    expect(() => agentSign(k.private, undefined, data, 0)).toThrow();
    expect(verify(k.public, data, agentSign(k.private, "pp-123456", data, 0))).toBe("ssh-ed25519");
    const other = keypair("ed25519");
    expect(() => agentSign(k.private, "pp-123456", data, 0, blobFromPublicLine(other.public))).toThrow(/does not match/);
  });

  it("parses public key lines and rejects mismatched types", () => {
    const k = keypair("ed25519");
    expect(blobFromPublicLine(k.public)).toBeInstanceOf(Buffer);
    expect(blobFromPublicLine(k.public.replace("ssh-ed25519", "ssh-rsa"))).toBeUndefined();
    expect(blobFromPublicLine("garbage")).toBeUndefined();
  });
});
