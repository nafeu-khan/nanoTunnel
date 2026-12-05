// NTBK1 (.ntbackup): files made by the desktop's Rust code (src-tauri/src/backup.rs, built into
// .cache/ntbk-xcheck from a verbatim copy of seal/open) open here, and ours open there.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { BackupError, HEADER_LEN, MAGIC, NONCE_LEN, SALT_LEN, TAG_LEN, open, readHeader, seal } from "../src/features/ntbackup";
import { parseBackupJson } from "../src/features/serverIo";

const FIX = path.join(__dirname, "fixtures");
const PASS = "correct horse battery";
const JSON_TEXT = fs.readFileSync(path.join(FIX, "desktop-backup.json"));
const FAST = { mCost: 64, tCost: 1, pCost: 1 };
// Optional: build test/ntbk-xcheck (verbatim copy of backup.rs seal/open), see docs/PROJECT-STRUCTURE.md.
const RUST = path.resolve(__dirname, "../../../.cache/ntbk-xcheck/debug/ntbk-xcheck");

describe("NTBK1", () => {
  it("opens files sealed by the desktop app (fast and default KDF)", async () => {
    for (const f of ["desktop-fast.ntbackup", "desktop-default.ntbackup"]) {
      const data = fs.readFileSync(path.join(FIX, f));
      const plain = await open(data, PASS);
      expect(plain.equals(JSON_TEXT)).toBe(true);
      const c = parseBackupJson(plain);
      expect(c.servers.map((s) => s.name)).toEqual(["jump", "web", "console"]);
      expect(c.secrets["11111111-1111-4111-8111-111111111111"]).toBe("jump-pw");
    }
    expect(readHeader(fs.readFileSync(path.join(FIX, "desktop-default.ntbackup"))).kdf).toEqual({ mCost: 65536, tCost: 3, pCost: 1 });
  });

  it("re-sealing with the desktop file's salt and nonce gives the identical bytes", async () => {
    const rust = fs.readFileSync(path.join(FIX, "desktop-fast.ntbackup"));
    const salt = rust.subarray(17, 17 + SALT_LEN);
    const nonce = rust.subarray(17 + SALT_LEN, HEADER_LEN);
    const rnd = (n: number) => Buffer.from(n === SALT_LEN ? salt : nonce);
    const ours = await seal(JSON_TEXT, PASS, FAST, rnd);
    expect(ours.equals(rust)).toBe(true);
  });

  it("byte layout: magic, LE KDF params, salt, nonce, ciphertext + tag", async () => {
    const plain = Buffer.from('{"servers":[]}');
    const f = await seal(plain, "passphrase", { mCost: 1024, tCost: 2, pCost: 1 });
    expect(f.subarray(0, 5).equals(MAGIC)).toBe(true);
    expect([f.readUInt32LE(5), f.readUInt32LE(9), f.readUInt32LE(13)]).toEqual([1024, 2, 1]);
    expect(HEADER_LEN).toBe(5 + 12 + SALT_LEN + NONCE_LEN);
    expect(f.length).toBe(HEADER_LEN + plain.length + TAG_LEN);
    expect((await open(f, "passphrase")).equals(plain)).toBe(true);
    // Fresh salt and nonce each time.
    expect(f.equals(await seal(plain, "passphrase", { mCost: 1024, tCost: 2, pCost: 1 }))).toBe(false);
  });

  it("wrong passphrase, flipped bits, truncation, other files", async () => {
    const f = await seal(Buffer.from("secret stuff"), "passphrase", FAST);
    await expect(open(f, "wrong passphrase")).rejects.toMatchObject({ kind: "decrypt" });
    // A flipped bit in the ciphertext, the tag, the salt or the KDF settings (header = AAD).
    for (const i of [HEADER_LEN + 2, f.length - 1, 20, 9]) {
      const bad = Buffer.from(f);
      bad[i] ^= 1;
      await expect(open(bad, "passphrase"), `byte ${i}`).rejects.toBeInstanceOf(BackupError);
    }
    await expect(open(f.subarray(0, HEADER_LEN + 3), "passphrase")).rejects.toMatchObject({ kind: "damaged" });
    await expect(open(Buffer.from('{"servers":[]}'), "p")).rejects.toMatchObject({ kind: "notBackup" });
    await expect(open(Buffer.from("NTBK2" + "x".repeat(70)), "p")).rejects.toMatchObject({ kind: "newerFormat" });
    const huge = Buffer.from(f);
    huge.writeUInt32LE(0xffffffff, 5);
    await expect(open(huge, "passphrase")).rejects.toMatchObject({ kind: "damaged" });
  });

  it.skipIf(!fs.existsSync(RUST))("the desktop's Rust code opens our files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntbk-"));
    try {
      const f = path.join(dir, "ours.ntbackup");
      fs.writeFileSync(f, await seal(JSON_TEXT, PASS, FAST));
      execFileSync(RUST, ["open", PASS, f, path.join(dir, "out.json")]);
      expect(fs.readFileSync(path.join(dir, "out.json")).equals(JSON_TEXT)).toBe(true);
      expect(() => execFileSync(RUST, ["open", "nope nope", f, path.join(dir, "x")], { stdio: "pipe" })).toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
