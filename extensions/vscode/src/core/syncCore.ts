// Server-list sync with the desktop app (docs/SYNC.md): link code, the shared
// `servers.ntsync` file (NTBK1 container), its lock, and one merge round.
// Pure module (no vscode import): the vault is reached through injected callbacks.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BackupError, open as openNtbk, seal, type Kdf } from "../features/ntbackup";
import { fromDesktop, newId, sameEndpoint, toDesktop, type DesktopServer, type DesktopTunnel } from "../features/serverIo";
import type { ServerProfile, TunnelSpec, VaultData, VaultKey } from "./types";

export const SYNC_APP = "nanoTunnel-sync";
export const SYNC_KDF: Kdf = { mCost: 8192, tCost: 1, pCost: 1 };
export const FILE_NAME = "servers.ntsync";
export const TOMBSTONE_TTL_MS = 90 * 24 * 3600 * 1000;
export const LOCK_STALE_MS = 15_000;
const LOCK_RETRY_MS = 100;
const LOCK_WAIT_MS = 3_000;
const ME = "vscode";

export function defaultSyncDir(): string {
  return path.join(os.homedir(), ".nanotunnel", "sync");
}

// ------------------------------------------------------------------ link code

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(buf: Uint8Array): string {
  let bits = 0;
  let val = 0;
  let out = "";
  for (const b of buf) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(val >>> (bits - 5)) & 31];
      bits -= 5;
    }
    val &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

/** Uppercase, keep only A-Z2-7; undefined unless exactly 32 chars remain. */
export function normalizeCode(input: string): string | undefined {
  const n = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  return n.length === 32 ? n : undefined;
}

/** 8 groups of 4 joined by "-". */
export function formatCode(code: string): string {
  const n = normalizeCode(code) ?? code;
  return n.match(/.{1,4}/g)?.join("-") ?? n;
}

/** A new normalized code: 160 random bits. */
export function generateCode(rnd: (n: number) => Buffer = crypto.randomBytes): string {
  return base32(rnd(20));
}

// ------------------------------------------------------------------ canonical JSON + HMAC

function canon(v: unknown): unknown {
  if (v === null || v === undefined || v === "" || v === false) return undefined;
  if (Array.isArray(v)) {
    const a = v.map(canon).filter((x) => x !== undefined);
    return a.length ? a : undefined;
  }
  if (typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const c = canon((v as Record<string, unknown>)[k]);
      if (c !== undefined) o[k] = c;
    }
    return Object.keys(o).length ? o : undefined;
  }
  return v;
}

/** Keys sorted recursively; null, undefined, "", false, [] and {} dropped. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(canon(v) ?? null);
}

export function hmacHex(code: string, msg: string): string {
  return crypto.createHmac("sha256", Buffer.from(code, "utf8")).update(msg, "utf8").digest("hex");
}

// ------------------------------------------------------------------ payload

export interface SyncKey {
  name: string;
  privateKey: string;
  publicKey: string;
}

export interface SyncEntry {
  rev: number;
  by: string;
  server: DesktopServer;
  secret?: string;
  key?: SyncKey;
  ext?: { defaultPath?: string; persistTerminals?: boolean; [k: string]: unknown };
  [k: string]: unknown;
}

export interface SyncDoc {
  app: string;
  v: number;
  servers: Record<string, SyncEntry>;
  deleted: Record<string, number>;
  [k: string]: unknown;
}

export interface SyncState {
  known: Record<string, string>;
  seen: Record<string, number>;
}

export const emptyDoc = (): SyncDoc => ({ app: SYNC_APP, v: 1, servers: {}, deleted: {} });
export const emptyState = (): SyncState => ({ known: {}, seen: {} });

export class SyncError extends Error {
  constructor(
    readonly kind: "badCode" | "damaged" | "newer",
    message: string,
  ) {
    super(message);
  }
}

export function parseDoc(plain: Buffer): SyncDoc {
  let v: unknown;
  try {
    v = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new SyncError("damaged", "the sync file is damaged");
  }
  const o = v as Partial<SyncDoc> | null;
  if (!o || typeof o !== "object" || o.app !== SYNC_APP) throw new SyncError("damaged", "not a nanoTunnel sync file");
  if (typeof o.v !== "number" || o.v > 1) throw new SyncError("newer", "the sync file was written by a newer nanoTunnel");
  const servers: Record<string, SyncEntry> = {};
  if (o.servers && typeof o.servers === "object") {
    for (const [id, e] of Object.entries(o.servers)) {
      const s = e?.server as DesktopServer | undefined;
      if (!e || typeof e !== "object" || typeof e.rev !== "number" || !s || typeof s !== "object") continue;
      if (typeof s.name !== "string" || typeof s.host !== "string" || typeof s.user !== "string" || typeof s.port !== "number") continue;
      servers[id] = { ...e, server: { ...s, id } };
    }
  }
  const deleted: Record<string, number> = {};
  if (o.deleted && typeof o.deleted === "object") {
    for (const [id, t] of Object.entries(o.deleted)) if (typeof t === "number") deleted[id] = t;
  }
  return { ...o, app: SYNC_APP, v: 1, servers, deleted } as SyncDoc;
}

// ------------------------------------------------------------------ local data

/** The parts of the vault sync reads and writes. */
export interface LocalData {
  servers: ServerProfile[];
  secrets: VaultData["secrets"];
  keys: VaultKey[];
}

const pubCore = (k: string) => k.trim().split(/\s+/).slice(0, 2).join(" ");

function vaultKeyOf(s: ServerProfile, keys: VaultKey[]): VaultKey | undefined {
  return s.auth === "key" && s.keyRef?.vaultKeyId ? keys.find((k) => k.id === s.keyRef?.vaultKeyId) : undefined;
}

function localSecret(s: ServerProfile, secrets: LocalData["secrets"]): string | undefined {
  const x = secrets[s.id];
  const v = s.auth === "password" ? x?.password : s.auth === "key" ? x?.passphrase : undefined;
  return v || undefined;
}

/** The extension's projection (SYNC.md): profile without tunnel ids, both secrets, key public part. */
export function projectionHash(code: string, s: ServerProfile, l: LocalData): string {
  const sec = l.secrets[s.id];
  const proj = {
    server: { ...s, tunnels: s.tunnels?.map(({ id: _id, ...t }) => t) },
    secret: { password: sec?.password, passphrase: sec?.passphrase },
    keyPublic: vaultKeyOf(s, l.keys)?.publicKey,
  };
  return hmacHex(code, canonicalJson(proj));
}

// ------------------------------------------------------------------ entry <-> profile

function overlayTunnels(prev: unknown, next: DesktopTunnel[]): unknown[] {
  const old = Array.isArray(prev) ? prev : [];
  return next.map((t, i) => {
    const o = old[i];
    return o && typeof o === "object" && !Array.isArray(o) ? { ...o, ...t } : t;
  });
}

/** doc entry for a local server, overlaid on the previous entry (unknown fields kept). */
export function entryFromLocal(prev: SyncEntry | undefined, s: ServerProfile, l: LocalData, now: number): SyncEntry {
  const base: Record<string, unknown> = prev?.server ? { ...prev.server } : {};
  const d = toDesktop(s);
  const vk = vaultKeyOf(s, l.keys);
  const keepKeyPath = !!vk && !!prev?.key && pubCore(prev.key.publicKey) === pubCore(vk.publicKey);
  const server: DesktopServer = {
    ...base,
    id: s.id,
    name: d.name,
    host: d.host,
    port: d.port,
    user: d.user,
    keyPath: vk ? (keepKeyPath ? ((base.keyPath as string | null | undefined) ?? null) : null) : d.keyPath,
    group: d.group,
    useAgent: d.useAgent,
    jumpVia: d.jumpVia,
    tunnels: overlayTunnels(base.tunnels, d.tunnels ?? []) as DesktopTunnel[],
    protocol: "ssh",
  };
  if (!("styledShell" in base)) server.styledShell = false;
  const e: SyncEntry = { ...(prev ?? {}), rev: now, by: ME, server };
  const secret = localSecret(s, l.secrets) ?? prev?.secret;
  if (secret) e.secret = secret;
  else delete e.secret;
  if (vk) e.key = { name: vk.name, privateKey: vk.privateKey, publicKey: vk.publicKey };
  else delete e.key;
  const ext: Record<string, unknown> = { ...(prev?.ext ?? {}) };
  if (s.defaultPath) ext.defaultPath = s.defaultPath;
  else delete ext.defaultPath;
  if (s.persistTerminals) ext.persistTerminals = true;
  else delete ext.persistTerminals;
  if (Object.keys(ext).length) e.ext = ext;
  else delete e.ext;
  return e;
}

function sameTunnel(a: TunnelSpec, b: TunnelSpec): boolean {
  return a.kind === b.kind && a.bindHost === b.bindHost && a.bindPort === b.bindPort && (a.targetHost ?? "") === (b.targetHost ?? "") && (a.targetPort ?? 0) === (b.targetPort ?? 0);
}

/** Reuses the ids of existing tunnels: same spec first, then same position. */
function keepTunnelIds(next: TunnelSpec[] | undefined, old: TunnelSpec[] | undefined): TunnelSpec[] | undefined {
  if (!next) return undefined;
  const prev = old ?? [];
  const used = new Set<string>();
  const out = next.map((t) => ({ ...t }));
  out.forEach((t) => {
    const m = prev.find((o) => !used.has(o.id) && sameTunnel(o, t));
    if (m) {
      t.id = m.id;
      used.add(m.id);
    }
  });
  out.forEach((t, i) => {
    if (used.has(t.id)) return;
    const o = prev[i];
    t.id = o && !used.has(o.id) ? o.id : newId();
    used.add(t.id);
  });
  return out;
}

/** Applies a doc entry to `l` (add or update, secret, key). False for non-SSH entries. */
export function applyEntry(l: LocalData, id: string, e: SyncEntry): boolean {
  const p = fromDesktop({ ...e.server, id });
  if (!p) return false;
  const i = l.servers.findIndex((s) => s.id === id);
  const old = i >= 0 ? l.servers[i] : undefined;
  if (e.key && typeof e.key.publicKey === "string" && typeof e.key.privateKey === "string" && p.auth !== "agent") {
    let k = l.keys.find((x) => pubCore(x.publicKey) === pubCore(e.key!.publicKey));
    if (!k) {
      k = { id: newId(), name: e.key.name || p.name, privateKey: e.key.privateKey, publicKey: e.key.publicKey };
      l.keys.push(k);
    }
    p.auth = "key";
    p.keyRef = { vaultKeyId: k.id };
  }
  const t = keepTunnelIds(p.tunnels, old?.tunnels);
  if (t) p.tunnels = t;
  if (typeof e.ext?.defaultPath === "string" && e.ext.defaultPath) p.defaultPath = e.ext.defaultPath;
  if (e.ext?.persistTerminals === true) p.persistTerminals = true;
  if (i >= 0) l.servers[i] = p;
  else l.servers.push(p);
  if (typeof e.secret === "string" && e.secret && p.auth !== "agent") {
    l.secrets[id] = { ...(l.secrets[id] ?? {}), [p.auth === "password" ? "password" : "passphrase"]: e.secret };
  }
  return true;
}

// ------------------------------------------------------------------ one round (pure)

export interface MergeResult {
  doc: SyncDoc;
  local: LocalData;
  state: SyncState;
  docChanged: boolean;
  localChanged: boolean;
  pushed: number;
  applied: number;
  removedLocal: number;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** The merge round of SYNC.md over copies of `doc`, `state` and `local`. */
export function mergeRound(docIn: SyncDoc, stateIn: SyncState, localIn: LocalData, code: string, now: number): MergeResult {
  const doc = clone(docIn);
  const local = clone(localIn);
  const state = clone(stateIn);
  const first = Object.keys(state.known).length === 0;
  let docChanged = false;
  let localChanged = false;

  if (first) {
    const taken = new Set<string>();
    const localIds = () => new Set(local.servers.map((s) => s.id));
    for (const L of local.servers) {
      if (doc.servers[L.id]) continue;
      const ids = localIds();
      const m = Object.entries(doc.servers).find(([eid, E]) => !ids.has(eid) && !taken.has(eid) && E.server.name === L.name && sameEndpoint(L, E.server));
      if (!m) continue;
      const [eid] = m;
      taken.add(eid);
      const old = L.id;
      L.id = eid;
      if (local.secrets[old]) {
        local.secrets[eid] = local.secrets[old];
        delete local.secrets[old];
      }
      for (const s of local.servers) if (s.jumpVia === old) s.jumpVia = eid;
      localChanged = true;
    }
  }

  const localById = new Map(local.servers.map((s) => [s.id, s]));
  const changed = new Set(local.servers.filter((s) => state.known[s.id] !== projectionHash(code, s, local)).map((s) => s.id));
  const removed = Object.keys(state.known).filter((id) => !localById.has(id));

  for (const id of changed) {
    doc.servers[id] = entryFromLocal(doc.servers[id], localById.get(id)!, local, now);
    delete doc.deleted[id];
    docChanged = true;
  }
  for (const id of removed) {
    if (doc.servers[id]) {
      delete doc.servers[id];
      doc.deleted[id] = now;
      docChanged = true;
    }
  }

  let applied = 0;
  for (const [id, E] of Object.entries(doc.servers)) {
    if (changed.has(id)) continue;
    const have = local.servers.some((s) => s.id === id);
    if (have && state.seen[id] === E.rev) continue;
    if (applyEntry(local, id, E)) {
      applied++;
      localChanged = true;
    }
  }
  let removedLocal = 0;
  for (const id of Object.keys(doc.deleted)) {
    if (changed.has(id)) continue;
    const i = local.servers.findIndex((s) => s.id === id);
    if (i < 0) continue;
    local.servers.splice(i, 1);
    delete local.secrets[id];
    removedLocal++;
    localChanged = true;
  }

  if (docChanged) {
    for (const [id, t] of Object.entries(doc.deleted)) if (now - t > TOMBSTONE_TTL_MS) delete doc.deleted[id];
  }
  const known: Record<string, string> = {};
  for (const s of local.servers) known[s.id] = projectionHash(code, s, local);
  const seen: Record<string, number> = {};
  for (const [id, E] of Object.entries(doc.servers)) seen[id] = E.rev;
  return { doc, local, state: { known, seen }, docChanged, localChanged, pushed: changed.size, applied, removedLocal };
}

// ------------------------------------------------------------------ file, lock

export function syncFile(dir: string): string {
  return path.join(dir, FILE_NAME);
}

export async function sealDoc(doc: SyncDoc, code: string): Promise<Buffer> {
  return seal(Buffer.from(JSON.stringify(doc), "utf8"), code, SYNC_KDF);
}

/** Decrypts and parses; the missing file gives an empty doc. Wrong code: SyncError("badCode"). */
export async function readDoc(dir: string, code: string): Promise<SyncDoc> {
  let data: Buffer;
  try {
    data = await fs.promises.readFile(syncFile(dir));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyDoc();
    throw e;
  }
  return parseDoc(await openSealed(data, code));
}

export async function openSealed(data: Buffer, code: string): Promise<Buffer> {
  try {
    return await openNtbk(data, code);
  } catch (e) {
    if (e instanceof BackupError && e.kind === "decrypt") throw new SyncError("badCode", "the link code does not open the sync file");
    if (e instanceof BackupError && e.kind === "newerFormat") throw new SyncError("newer", e.message);
    throw new SyncError("damaged", e instanceof Error ? e.message : String(e));
  }
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* not ours to fix */
    }
  }
}

export async function writeDoc(dir: string, doc: SyncDoc, code: string): Promise<void> {
  ensureDir(dir);
  const data = await sealDoc(doc, code);
  const file = syncFile(dir);
  const tmp = `${file}.part`;
  await fs.promises.rm(tmp, { force: true });
  await fs.promises.writeFile(tmp, data, { mode: 0o600, flag: "wx" });
  await fs.promises.rename(tmp, file);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn` holding `<dir>/lock`; undefined when the lock stays busy for 3 s. */
export async function withLock<T>(dir: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<{ value: T } | undefined> {
  ensureDir(dir);
  const lock = path.join(dir, "lock");
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch {
        continue; // removed meanwhile
      }
      if (Date.now() >= until) return undefined;
      await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return { value: await fn() };
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

// ------------------------------------------------------------------ one round (with the file)

export type RoundOutcome =
  | { status: "ok"; state: SyncState; docChanged: boolean; localChanged: boolean; pushed: number; applied: number; removedLocal: number }
  | { status: "busy" } // lock held by someone else for 3 s
  | { status: "conflict" } // the vault changed during the round; run again
  | { status: "badCode" }; // the file is now sealed with another code: unlinked

export interface RoundDeps {
  dir: string;
  code: string;
  state: SyncState;
  readLocal: () => Promise<LocalData>;
  /** Stores `next` if the vault still holds `prev`; false otherwise. */
  commitLocal: (prev: LocalData, next: LocalData) => Promise<boolean>;
  now?: () => number;
}

export async function runRound(d: RoundDeps): Promise<RoundOutcome> {
  const r = await withLock(d.dir, async (): Promise<RoundOutcome> => {
    let doc: SyncDoc;
    try {
      doc = await readDoc(d.dir, d.code);
    } catch (e) {
      if (e instanceof SyncError && e.kind === "badCode") return { status: "badCode" };
      throw e;
    }
    const local = await d.readLocal();
    const m = mergeRound(doc, d.state, local, d.code, (d.now ?? Date.now)());
    if (m.localChanged && !(await d.commitLocal(local, m.local))) return { status: "conflict" };
    if (m.docChanged) await writeDoc(d.dir, m.doc, d.code);
    return { status: "ok", state: m.state, docChanged: m.docChanged, localChanged: m.localChanged, pushed: m.pushed, applied: m.applied, removedLocal: m.removedLocal };
  });
  return r?.value ?? { status: "busy" };
}

/** Linking, first side: creates the file with an empty payload unless it exists. False if it exists. */
export async function createDocFile(dir: string, code: string): Promise<boolean> {
  const r = await withLock(dir, async () => {
    if (fs.existsSync(syncFile(dir))) return false;
    await writeDoc(dir, emptyDoc(), code);
    return true;
  });
  if (!r) throw new Error("the sync file is busy; try again");
  return r.value;
}

/** Linking, second side: true if `code` opens the existing file. */
export async function codeOpensFile(dir: string, code: string): Promise<boolean> {
  try {
    await readDoc(dir, code);
    return true;
  } catch (e) {
    if (e instanceof SyncError && e.kind === "badCode") return false;
    throw e;
  }
}
