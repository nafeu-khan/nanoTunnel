// The desktop app's encrypted backup format (src-tauri/src/backup.rs), byte for byte:
//
//   "NTBK1"     5 bytes  magic (trailing digit = format version)
//   m_cost u32  LE       Argon2id memory in KiB
//   t_cost u32  LE       Argon2id iterations
//   p_cost u32  LE       Argon2id lanes
//   salt        16 bytes
//   nonce       12 bytes
//   ciphertext           AES-256-GCM of the JSON payload, 16-byte tag at the end
//
// The whole 45-byte header is the AEAD associated data. Argon2id v0x13, 32-byte key.
// Pure module (no vscode import).
import * as crypto from "node:crypto";
import { argon2id } from "hash-wasm";

export const MAGIC = Buffer.from("NTBK1", "latin1");
export const SALT_LEN = 16;
export const NONCE_LEN = 12;
export const HEADER_LEN = MAGIC.length + 12 + SALT_LEN + NONCE_LEN; // 45
export const TAG_LEN = 16;
const MAX_M_COST = 1024 * 1024;
const MAX_T_COST = 64;
const MAX_P_COST = 16;
export const MIN_PASSPHRASE = 8;

export interface Kdf {
  mCost: number;
  tCost: number;
  pCost: number;
}

/** Same as the desktop: 64 MiB, 3 passes, 1 lane. */
export const DEFAULT_KDF: Kdf = { mCost: 64 * 1024, tCost: 3, pCost: 1 };

export class BackupError extends Error {
  constructor(
    readonly kind: "notBackup" | "newerFormat" | "decrypt" | "damaged",
    message: string,
  ) {
    super(message);
  }
}

async function deriveKey(pass: string, salt: Uint8Array, kdf: Kdf): Promise<Buffer> {
  const out = await argon2id({
    password: Buffer.from(pass, "utf8"),
    salt,
    parallelism: kdf.pCost,
    iterations: kdf.tCost,
    memorySize: kdf.mCost,
    hashLength: 32,
    outputType: "binary",
  });
  return Buffer.from(out);
}

/** Header (KDF settings) of a file without decrypting it. */
export function readHeader(data: Buffer): { kdf: Kdf; salt: Buffer; nonce: Buffer } {
  if (data.length < MAGIC.length || data.subarray(0, 4).toString("latin1") !== "NTBK") {
    throw new BackupError("notBackup", "this is not a nanoTunnel backup file");
  }
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupError("newerFormat", "this backup was made by a newer nanoTunnel; update the extension to open it");
  }
  if (data.length < HEADER_LEN + TAG_LEN) throw new BackupError("damaged", "the backup file is damaged (too short)");
  const kdf = { mCost: data.readUInt32LE(5), tCost: data.readUInt32LE(9), pCost: data.readUInt32LE(13) };
  // Never ask for more than 1 GiB while opening a file, whatever its header says. Argon2
  // also needs m >= 8*p; let the KDF reject smaller values as "damaged".
  if (kdf.mCost > MAX_M_COST || kdf.mCost < 8 * kdf.pCost || kdf.tCost === 0 || kdf.tCost > MAX_T_COST || kdf.pCost === 0 || kdf.pCost > MAX_P_COST) {
    throw new BackupError("damaged", "the backup file is damaged (bad key-derivation settings)");
  }
  return { kdf, salt: data.subarray(17, 17 + SALT_LEN), nonce: data.subarray(17 + SALT_LEN, HEADER_LEN) };
}

/** Encrypts `plain` into a complete `.ntbackup` file. */
export async function seal(plain: Buffer, pass: string, kdf: Kdf = DEFAULT_KDF, rnd: (n: number) => Buffer = crypto.randomBytes): Promise<Buffer> {
  const salt = rnd(SALT_LEN);
  const nonce = rnd(NONCE_LEN);
  const header = Buffer.alloc(HEADER_LEN);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(kdf.mCost, 5);
  header.writeUInt32LE(kdf.tCost, 9);
  header.writeUInt32LE(kdf.pCost, 13);
  salt.copy(header, 17);
  nonce.copy(header, 17 + SALT_LEN);
  const key = await deriveKey(pass, salt, kdf);
  try {
    const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
    c.setAAD(header);
    const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    return Buffer.concat([header, ct]);
  } finally {
    key.fill(0);
  }
}

/** Decrypts a `.ntbackup` file. Wrong passphrase and damage are indistinguishable ("decrypt"). */
export async function open(data: Buffer, pass: string): Promise<Buffer> {
  const { kdf, salt, nonce } = readHeader(data);
  let key: Buffer;
  try {
    key = await deriveKey(pass, salt, kdf);
  } catch (e) {
    throw new BackupError("damaged", `the backup file is damaged (${e instanceof Error ? e.message : String(e)})`);
  }
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, nonce);
    d.setAAD(data.subarray(0, HEADER_LEN));
    d.setAuthTag(data.subarray(data.length - TAG_LEN));
    return Buffer.concat([d.update(data.subarray(HEADER_LEN, data.length - TAG_LEN)), d.final()]);
  } catch {
    throw new BackupError("decrypt", "wrong passphrase, or the file is damaged");
  } finally {
    key.fill(0);
  }
}
