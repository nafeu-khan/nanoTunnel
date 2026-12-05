// Encrypted local vault (DESIGN.md, security rule 1).
//
//   globalStorage/vault.bin = "NTVX1" | nonce(12) | AES-256-GCM(JSON VaultData) | tag(16), AAD = "NTVX1"
//   Data key (32 random bytes):
//     keychain mode   -> SecretStorage "nanotunnel.vaultKey" (base64)
//     passphrase mode -> globalStorage/vault.key (JSON, not secret on its own):
//                        scrypt(N=2^17,r=8,p=1) KEK wraps the data key with AES-256-GCM, AAD = "NTVK1"
//   Writes are atomic (temp file 0600 + rename). The data key lives in memory only while unlocked;
//   auto-lock after `nanotunnel.vault.autoLockMinutes` idle minutes (0 = never).
import * as vscode from "vscode";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Core, Logger, Vault, VaultData } from "./types";

export const MAGIC = Buffer.from("NTVX1", "ascii");
const KEY_MAGIC = "NTVK1";
const SECRET_NAME = "nanotunnel.vaultKey";
const NONCE_LEN = 12;
const TAG_LEN = 16;
export const SCRYPT_DEFAULT = { N: 1 << 17, r: 8, p: 1 };
const MIN_PASSPHRASE = 10;

export class VaultLockedError extends Error {
  constructor(msg = "The nanoTunnel vault is locked.") {
    super(msg);
    this.name = "VaultLockedError";
  }
}
export class VaultCorruptError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "VaultCorruptError";
  }
}

export function emptyVault(): VaultData {
  return { version: 1, servers: [], secrets: {}, keys: [], hostKeys: {} };
}

// ---------------------------------------------------------------- pure crypto helpers (tested)

export function encryptVault(key: Buffer, data: VaultData): Buffer {
  if (key.length !== 32) throw new Error("vault key must be 32 bytes");
  const nonce = crypto.randomBytes(NONCE_LEN);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(MAGIC);
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(data), "utf8")), c.final()]);
  return Buffer.concat([MAGIC, nonce, ct, c.getAuthTag()]);
}

export function decryptVault(key: Buffer, blob: Buffer): VaultData {
  if (blob.length < MAGIC.length + NONCE_LEN + TAG_LEN || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new VaultCorruptError("vault.bin is not a nanoTunnel vault (bad header)");
  }
  const nonce = blob.subarray(MAGIC.length, MAGIC.length + NONCE_LEN);
  const tag = blob.subarray(blob.length - TAG_LEN);
  const ct = blob.subarray(MAGIC.length + NONCE_LEN, blob.length - TAG_LEN);
  const d = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([d.update(ct), d.final()]);
  } catch {
    throw new VaultCorruptError("vault.bin failed authentication (wrong key or the file was modified)");
  }
  const parsed = JSON.parse(plain.toString("utf8")) as Partial<VaultData>;
  plain.fill(0);
  return normalize(parsed);
}

function normalize(d: Partial<VaultData>): VaultData {
  return {
    version: 1,
    servers: Array.isArray(d.servers) ? d.servers : [],
    secrets: d.secrets && typeof d.secrets === "object" ? d.secrets : {},
    keys: Array.isArray(d.keys) ? d.keys : [],
    hostKeys: d.hostKeys && typeof d.hostKeys === "object" ? d.hostKeys : {},
  };
}

export interface WrappedKey {
  magic: typeof KEY_MAGIC;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  nonce: string;
  ct: string;
  tag: string;
}

function scrypt(pass: string, salt: Buffer, p: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    crypto.scrypt(pass.normalize("NFC"), salt, 32, { N: p.N, r: p.r, p: p.p, maxmem: 256 * p.N * p.r + 16 * 1024 * 1024 }, (err, k) =>
      err ? reject(err) : resolve(k),
    ),
  );
}

export async function wrapKey(dataKey: Buffer, passphrase: string, params = SCRYPT_DEFAULT): Promise<WrappedKey> {
  const salt = crypto.randomBytes(16);
  const kek = await scrypt(passphrase, salt, params);
  const nonce = crypto.randomBytes(NONCE_LEN);
  const c = crypto.createCipheriv("aes-256-gcm", kek, nonce);
  c.setAAD(Buffer.from(KEY_MAGIC));
  const ct = Buffer.concat([c.update(dataKey), c.final()]);
  kek.fill(0);
  return {
    magic: KEY_MAGIC,
    kdf: "scrypt",
    ...params,
    salt: salt.toString("base64"),
    nonce: nonce.toString("base64"),
    ct: ct.toString("base64"),
    tag: c.getAuthTag().toString("base64"),
  };
}

/** Returns the data key, or undefined for a wrong passphrase. */
export async function unwrapKey(w: WrappedKey, passphrase: string): Promise<Buffer | undefined> {
  if (w.magic !== KEY_MAGIC || w.kdf !== "scrypt") throw new VaultCorruptError("vault.key has an unknown format");
  // Bound the parameters so a tampered file cannot make us allocate gigabytes.
  if (!(w.N >= 1024 && w.N <= 1 << 20 && w.r >= 1 && w.r <= 16 && w.p >= 1 && w.p <= 4)) {
    throw new VaultCorruptError("vault.key has out-of-range KDF parameters");
  }
  const kek = await scrypt(passphrase, Buffer.from(w.salt, "base64"), w);
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", kek, Buffer.from(w.nonce, "base64"));
    d.setAAD(Buffer.from(KEY_MAGIC));
    d.setAuthTag(Buffer.from(w.tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(w.ct, "base64")), d.final()]);
  } catch {
    return undefined;
  } finally {
    kek.fill(0);
  }
}

/** temp file (0600, same dir) + fsync + rename. */
export async function atomicWrite(file: string, data: Buffer | string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fh = await fs.promises.open(tmp, "wx", 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fs.promises.chmod(tmp, 0o600);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

// ---------------------------------------------------------------- weak keychain detection

/**
 * Returns a human-readable reason when VS Code's SecretStorage is probably not backed by an OS
 * keychain (Linux "basic" password-store, or no D-Bus session for libsecret/kwallet).
 */
export function detectWeakSecretStorage(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = os.homedir()): string | undefined {
  if (platform !== "linux") return undefined;
  for (const dir of [".vscode", ".vscode-oss", ".vscode-insiders", ".cursor", ".windsurf"]) {
    try {
      const txt = fs.readFileSync(path.join(home, dir, "argv.json"), "utf8");
      const m = /^[^/\n]*"password-store"\s*:\s*"([^"]+)"/m.exec(txt);
      if (m && m[1] === "basic") {
        return `~/${dir}/argv.json sets "password-store": "basic", so VS Code's secret storage is only obfuscated, not protected by a keychain.`;
      }
    } catch {
      /* not present */
    }
  }
  // Electron sets "disabled:" when it found no session bus; the extension host inherits that.
  const bus = env.DBUS_SESSION_BUS_ADDRESS;
  if (!bus || bus.startsWith("disabled:")) {
    return "No D-Bus session was found, so VS Code cannot reach a keyring (gnome-keyring / KWallet) and falls back to weak \"basic\" secret storage.";
  }
  return undefined;
}

// ---------------------------------------------------------------- VS Code facing vault

export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export interface VaultUi {
  /** Ask for the existing passphrase. `attempt` starts at 1. */
  askPassphrase(attempt: number): Promise<string | undefined>;
  /** Ask for a new passphrase (twice); `why` explains the reason. */
  newPassphrase(why?: string): Promise<string | undefined>;
  confirm(message: string, detail: string, button: string): Promise<boolean>;
  warn(message: string): void;
}

export interface VaultDeps {
  storageDir: string;
  secrets: SecretStore;
  ui: VaultUi;
  autoLockMinutes(): number;
  weakReason(): string | undefined;
  scryptParams: { N: number; r: number; p: number };
}

export class VaultImpl implements Vault, vscode.Disposable {
  private key: Buffer | undefined;
  private _mode: "keychain" | "passphrase" = "keychain";
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly lockEmitter = new vscode.EventEmitter<boolean>();
  /** Fires with the new `unlocked` value. */
  readonly onDidChangeLock = this.lockEmitter.event;
  private chain: Promise<unknown> = Promise.resolve();
  private unlocking: Promise<boolean> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly deps: VaultDeps;

  constructor(
    context: Pick<vscode.ExtensionContext, "globalStorageUri" | "secrets">,
    private readonly log: Logger,
    deps?: Partial<VaultDeps>,
  ) {
    this.deps = {
      storageDir: context.globalStorageUri.fsPath,
      secrets: context.secrets,
      ui: vscodeVaultUi,
      autoLockMinutes: () => vscode.workspace.getConfiguration("nanotunnel").get<number>("vault.autoLockMinutes", 30),
      weakReason: () => detectWeakSecretStorage(),
      scryptParams: SCRYPT_DEFAULT,
      ...deps,
    };
    this._mode = fs.existsSync(this.keyFile) ? "passphrase" : "keychain";
    // Other windows writing the vault: refresh views.
    try {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(this.deps.storageDir), "vault.bin"));
      this.disposables.push(w, w.onDidChange(() => this.emitter.fire()), w.onDidCreate(() => this.emitter.fire()));
    } catch {
      /* watcher not available (tests) */
    }
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("nanotunnel.vault.autoLockMinutes")) this.touch();
      }),
    );
  }

  get file(): string {
    return path.join(this.deps.storageDir, "vault.bin");
  }
  get keyFile(): string {
    return path.join(this.deps.storageDir, "vault.key");
  }
  get unlocked(): boolean {
    return this.key !== undefined;
  }
  get mode(): "keychain" | "passphrase" {
    return this._mode;
  }
  /** True before the vault was ever created on this machine. */
  get initialized(): boolean {
    return fs.existsSync(this.file) || fs.existsSync(this.keyFile);
  }

  unlock(): Promise<boolean> {
    if (this.key) {
      this.touch();
      return Promise.resolve(true);
    }
    this.unlocking ??= this.doUnlock().finally(() => (this.unlocking = undefined));
    return this.unlocking;
  }

  private async doUnlock(): Promise<boolean> {
    this._mode = fs.existsSync(this.keyFile) ? "passphrase" : "keychain";
    if (this._mode === "passphrase") {
      const wrapped = JSON.parse(await fs.promises.readFile(this.keyFile, "utf8")) as WrappedKey;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const pass = await this.deps.ui.askPassphrase(attempt);
        if (pass === undefined) return false;
        const k = await unwrapKey(wrapped, pass);
        if (k) {
          // Proves the key against the vault file, if any.
          if (fs.existsSync(this.file)) decryptVault(k, await fs.promises.readFile(this.file));
          this.setKey(k);
          this.log.info("vault unlocked (master passphrase)");
          return true;
        }
        this.log.warn("vault unlock: wrong master passphrase");
      }
      throw new Error("Too many wrong master passphrase attempts.");
    }
    const stored = await this.deps.secrets.get(SECRET_NAME);
    if (stored) {
      const k = Buffer.from(stored, "base64");
      if (k.length !== 32) throw new VaultCorruptError("The vault key in the OS keychain is malformed.");
      this.setKey(k);
      return true;
    }
    if (fs.existsSync(this.file)) {
      throw new VaultCorruptError(
        "The vault key is missing from the OS keychain, so vault.bin cannot be decrypted. " +
          "If the keychain was reset, run \"nanoTunnel: Reset vault\" to start over (this deletes all saved servers).",
      );
    }
    // First run: create a fresh vault.
    const weak = this.deps.weakReason();
    const k = crypto.randomBytes(32);
    if (weak) {
      const pass = await this.deps.ui.newPassphrase(
        `${weak} nanoTunnel therefore protects its vault with a master passphrase (asked once per session).`,
      );
      if (!pass) return false;
      await atomicWrite(this.keyFile, JSON.stringify(await wrapKey(k, pass, this.deps.scryptParams)));
      this._mode = "passphrase";
    } else {
      await this.deps.secrets.store(SECRET_NAME, k.toString("base64"));
    }
    await atomicWrite(this.file, encryptVault(k, emptyVault()));
    this.setKey(k);
    this.log.info(`vault created (${this._mode})`);
    return true;
  }

  private setKey(k: Buffer): void {
    this.key = k;
    this.touch();
    this.lockEmitter.fire(true);
    this.emitter.fire();
  }

  lock(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (!this.key) return;
    this.key.fill(0);
    this.key = undefined;
    this.log.info("vault locked");
    this.lockEmitter.fire(false);
    this.emitter.fire();
  }

  /** Resets the idle auto-lock timer. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const min = this.deps.autoLockMinutes();
    if (this.key && min > 0) {
      this.idleTimer = setTimeout(() => this.lock(), min * 60_000);
      this.idleTimer.unref?.();
    }
  }

  private async requireKey(): Promise<Buffer> {
    if (!(await this.unlock()) || !this.key) throw new VaultLockedError();
    this.touch();
    return this.key;
  }

  async read(): Promise<VaultData> {
    const key = await this.requireKey();
    let blob: Buffer;
    try {
      blob = await fs.promises.readFile(this.file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyVault();
      throw e;
    }
    // lock() wipes the key buffer in place: locked while the file was being read.
    if (this.key !== key) throw new VaultLockedError();
    return decryptVault(key, blob);
  }

  update(fn: (d: VaultData) => void | Promise<void>): Promise<void> {
    const run = async () => {
      const data = await this.read();
      await fn(data);
      const key = await this.requireKey();
      await atomicWrite(this.file, encryptVault(key, data));
      this.emitter.fire();
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Wraps the data key with a new passphrase (sets or changes it) and removes it from the keychain. */
  async setPassphrase(pass: string): Promise<void> {
    const key = await this.requireKey();
    await atomicWrite(this.keyFile, JSON.stringify(await wrapKey(key, pass, this.deps.scryptParams)));
    await this.deps.secrets.delete(SECRET_NAME);
    this._mode = "passphrase";
    this.log.info("master passphrase set");
    this.emitter.fire();
  }

  /** Moves the data key back to the OS keychain. */
  async removePassphrase(): Promise<void> {
    const key = await this.requireKey();
    await this.deps.secrets.store(SECRET_NAME, key.toString("base64"));
    await fs.promises.rm(this.keyFile, { force: true });
    this._mode = "keychain";
    this.log.info("master passphrase removed (key in OS keychain)");
    this.emitter.fire();
  }

  /** Deletes the vault and its key. */
  async reset(): Promise<void> {
    this.lock();
    await fs.promises.rm(this.file, { force: true });
    await fs.promises.rm(this.keyFile, { force: true });
    await this.deps.secrets.delete(SECRET_NAME);
    this._mode = "keychain";
    this.log.warn("vault reset");
    this.emitter.fire();
  }

  /** On a weak keychain, recommends passphrase mode once for an existing keychain-mode vault. */
  async firstRunCheck(state?: vscode.Memento): Promise<void> {
    if (!this.initialized || this._mode === "passphrase") return;
    const weak = this.deps.weakReason();
    if (!weak || state?.get("nanotunnel.weakKeychainWarned")) return;
    await state?.update("nanotunnel.weakKeychainWarned", true);
    const pick = await vscode.window.showWarningMessage(
      `nanoTunnel: ${weak} Protect the vault with a master passphrase?`,
      "Set master passphrase",
      "Not now",
    );
    if (pick === "Set master passphrase") await vscode.commands.executeCommand("nanotunnel.vault.setPassphrase");
  }

  dispose(): void {
    this.lock();
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
    this.lockEmitter.dispose();
  }
}

// ---------------------------------------------------------------- default UI + commands

export const vscodeVaultUi: VaultUi = {
  askPassphrase: async (attempt) =>
    vscode.window.showInputBox({
      title: "Unlock nanoTunnel vault",
      prompt: attempt > 1 ? "Wrong passphrase, try again." : "Master passphrase",
      password: true,
      ignoreFocusOut: true,
    }),
  newPassphrase: async (why) => {
    if (why) {
      const ok = await vscode.window.showWarningMessage("nanoTunnel needs a master passphrase", { modal: true, detail: why }, "Set passphrase");
      if (ok !== "Set passphrase") return undefined;
    }
    const a = await vscode.window.showInputBox({
      title: "New master passphrase",
      prompt: `At least ${MIN_PASSPHRASE} characters. It cannot be recovered if forgotten.`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.length < MIN_PASSPHRASE ? `Use at least ${MIN_PASSPHRASE} characters.` : undefined),
    });
    if (!a) return undefined;
    const b = await vscode.window.showInputBox({
      title: "Repeat master passphrase",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v !== a ? "Passphrases do not match." : undefined),
    });
    return b === a ? a : undefined;
  },
  confirm: async (message, detail, button) =>
    (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button,
  warn: (m) => void vscode.window.showWarningMessage(m),
};

export function registerVaultCommands(core: Core, vault: VaultImpl): void {
  const reg = (id: string, fn: () => Promise<unknown> | unknown) =>
    core.context.subscriptions.push(
      vscode.commands.registerCommand(id, async () => {
        try {
          await fn();
        } catch (e) {
          core.log.error(`${id} failed`, e);
          void vscode.window.showErrorMessage(`nanoTunnel: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
    );
  reg("nanotunnel.vault.lock", () => {
    vault.lock();
    void vscode.window.setStatusBarMessage("nanoTunnel vault locked", 3000);
  });
  reg("nanotunnel.vault.unlock", () => vault.unlock());
  reg("nanotunnel.vault.setPassphrase", async () => {
    if (!(await vault.unlock())) return;
    const pass = await vscodeVaultUi.newPassphrase();
    if (!pass) return;
    await vault.setPassphrase(pass);
    void vscode.window.showInformationMessage("nanoTunnel: master passphrase set. The vault key was removed from the OS keychain.");
  });
  reg("nanotunnel.vault.removePassphrase", async () => {
    if (vault.mode !== "passphrase") {
      void vscode.window.showInformationMessage("nanoTunnel: the vault has no master passphrase.");
      return;
    }
    const weak = detectWeakSecretStorage();
    const ok = await vscodeVaultUi.confirm(
      "Remove the master passphrase?",
      (weak ? `Warning: ${weak}\n\n` : "") + "The vault key will be stored in VS Code's secret storage (OS keychain) instead.",
      "Remove passphrase",
    );
    if (!ok || !(await vault.unlock())) return;
    await vault.removePassphrase();
    void vscode.window.showInformationMessage("nanoTunnel: master passphrase removed.");
  });
  reg("nanotunnel.vault.reset", async () => {
    const ok = await vscodeVaultUi.confirm(
      "Reset the nanoTunnel vault?",
      "This permanently deletes all saved servers, passwords, keys and pinned host keys on this machine.",
      "Delete everything",
    );
    if (ok) await vault.reset();
  });
  core.context.subscriptions.push(
    vault.onDidChangeLock((u) => void vscode.commands.executeCommand("setContext", "nanotunnel.vaultUnlocked", u)),
  );
  void vscode.commands.executeCommand("setContext", "nanotunnel.vaultUnlocked", vault.unlocked);
}
