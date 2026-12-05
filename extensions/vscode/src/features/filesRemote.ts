// Remote file operations over one SFTP session, independent of the VS Code API so it can be
// unit- and integration-tested directly. src/features/files.ts wraps it as a FileSystemProvider.
//
// Rules kept here:
//  - recursive delete never follows symlinks (a link is unlinked, its target is left alone);
//  - "/", the home directory and its ancestors are never deleted, renamed or overwritten;
//  - no polling: nothing here runs on a timer.
import * as path from "node:path";
import type { SFTPWrapper, Stats, FileEntryWithStats, InputAttributes, OpenMode } from "ssh2";

const posix = path.posix;

export const NO_SFTP_MESSAGE = "This server has no SFTP subsystem; files are unavailable";
/** Above this size, reads/writes show a progress notification. */
export const LARGE_FILE_BYTES = 5 * 1024 * 1024;

const CHUNK = 64 * 1024;
const PARALLEL = 16;

// ---- errors -----------------------------------------------------------------------------------

export type FsErrorKind =
  | "FileNotFound"
  | "FileExists"
  | "NoPermissions"
  | "FileNotADirectory"
  | "FileIsADirectory"
  | "Unavailable"
  | "Cancelled"
  | "Unknown";

export class RemoteFsError extends Error {
  constructor(
    readonly kind: FsErrorKind,
    message: string,
    readonly remotePath?: string,
  ) {
    super(message);
    this.name = "RemoteFsError";
  }
}

// SFTP v3 status codes (draft-ietf-secsh-filexfer-02) and the v5+ ones some servers send.
const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const SFTP_NO_CONNECTION = 6;
const SFTP_CONNECTION_LOST = 7;
const SFTP_FILE_ALREADY_EXISTS = 11;
const SFTP_NO_SUCH_PATH = 10;
const SFTP_NOT_A_DIRECTORY = 19;
const SFTP_FILE_IS_A_DIRECTORY = 24;

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

/** True when an error means the server refused the SFTP subsystem (e.g. dev sshd :2223). */
export function isNoSftpError(err: unknown): boolean {
  if (err instanceof RemoteFsError) return err.message === NO_SFTP_MESSAGE;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "NO_SFTP" || code === "ENOSFTP") return true;
  const m = errMessage(err);
  if (/unable to start subsystem/i.test(m)) return true;
  return /sftp/i.test(m) && /(subsystem|unavailable|not available|no sftp|not supported|unsupported|disabled)/i.test(m);
}

/** Maps an ssh2 / SFTP / Node error to a VS Code FileSystemError kind. */
export function classifyError(err: unknown): FsErrorKind {
  if (err instanceof RemoteFsError) return err.kind;
  if (isNoSftpError(err)) return "Unavailable";
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") {
    switch (code) {
      case SFTP_NO_SUCH_FILE:
      case SFTP_NO_SUCH_PATH:
        return "FileNotFound";
      case SFTP_PERMISSION_DENIED:
        return "NoPermissions";
      case SFTP_FILE_ALREADY_EXISTS:
        return "FileExists";
      case SFTP_NOT_A_DIRECTORY:
        return "FileNotADirectory";
      case SFTP_FILE_IS_A_DIRECTORY:
        return "FileIsADirectory";
      case SFTP_NO_CONNECTION:
      case SFTP_CONNECTION_LOST:
        return "Unavailable";
    }
  }
  if (typeof code === "string") {
    switch (code) {
      case "ENOENT":
        return "FileNotFound";
      case "EACCES":
      case "EPERM":
      case "EROFS":
        return "NoPermissions";
      case "EEXIST":
        return "FileExists";
      case "ENOTDIR":
        return "FileNotADirectory";
      case "EISDIR":
        return "FileIsADirectory";
      case "ECONNRESET":
      case "ECONNREFUSED":
      case "ETIMEDOUT":
      case "EPIPE":
      case "EHOSTUNREACH":
        return "Unavailable";
      case "ABORT_ERR":
        return "Cancelled";
    }
  }
  if ((err as { name?: unknown } | null)?.name === "AbortError") return "Cancelled";
  const m = errMessage(err);
  if (/no such file|not found|does not exist/i.test(m)) return "FileNotFound";
  if (/permission denied|access denied|read-only file system|operation not permitted/i.test(m)) return "NoPermissions";
  if (/already exists/i.test(m)) return "FileExists";
  if (/not a directory/i.test(m)) return "FileNotADirectory";
  if (/is a directory/i.test(m)) return "FileIsADirectory";
  if (/not connected|no response from server|connection lost|channel (closed|not open)|socket (closed|hang up)/i.test(m)) return "Unavailable";
  return "Unknown";
}

/** Wraps any error as a RemoteFsError with a readable message that names the path. */
export function toRemoteFsError(err: unknown, remotePath?: string): RemoteFsError {
  if (err instanceof RemoteFsError) return err;
  const kind = classifyError(err);
  if (kind === "Unavailable" && isNoSftpError(err)) return new RemoteFsError(kind, NO_SFTP_MESSAGE, remotePath);
  const base = errMessage(err) || kind;
  return new RemoteFsError(kind, remotePath ? `${base}: ${remotePath}` : base, remotePath);
}

// ---- paths ------------------------------------------------------------------------------------

/** Normalises a remote absolute POSIX path: "/a//b/../c/" → "/a/c". Never escapes "/". */
export function normalizeRemotePath(p: string): string {
  if (typeof p !== "string") throw new RemoteFsError("Unknown", "Remote path must be a string");
  if (p.includes("\0")) throw new RemoteFsError("Unknown", "Remote path contains a NUL byte");
  let s = p.startsWith("/") ? p : "/" + p;
  s = posix.normalize(s);
  if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  // posix.normalize keeps a leading "//"; collapse it (POSIX allows it to be special, SFTP doesn't).
  s = s.replace(/^\/+/, "/");
  return s;
}

/** Expands a leading "~" against the home directory, then normalises. */
export function expandHome(p: string, home: string): string {
  const t = p.trim();
  if (t === "~") return normalizeRemotePath(home);
  if (t.startsWith("~/")) return normalizeRemotePath(home + t.slice(1));
  return normalizeRemotePath(t);
}

/** Joins a directory and one entry name; rejects names that could escape the directory. */
export function joinRemote(dir: string, name: string): string {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new RemoteFsError("Unknown", `Invalid file name: ${JSON.stringify(name)}`);
  }
  return normalizeRemotePath(dir === "/" ? "/" + name : dir + "/" + name);
}

export function remoteDirname(p: string): string {
  return posix.dirname(normalizeRemotePath(p));
}

export function remoteBasename(p: string): string {
  return posix.basename(normalizeRemotePath(p));
}

/** child === parent, or child lies under parent. Both must be normalised. */
export function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true;
  return child.startsWith(parent === "/" ? "/" : parent + "/");
}

/** Why a path must not be deleted/moved/overwritten, or undefined when it is fine. */
export function protectedReason(p: string, home: string | undefined): string | undefined {
  const n = normalizeRemotePath(p);
  if (n === "/") return "the root directory";
  if (home) {
    const h = normalizeRemotePath(home);
    if (n === h) return "your home directory";
    if (isWithin(h, n)) return "a parent of your home directory";
  }
  return undefined;
}

/** Single-quotes a string for a POSIX shell. */
export function shellQuote(s: string): string {
  if (s.includes("\0")) throw new RemoteFsError("Unknown", "Argument contains a NUL byte");
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Local destination for a remote entry name: refuses names that could escape `base`
 * (remote names may contain "\" or ":" which are separators/drive markers on Windows).
 */
export function safeLocalJoin(base: string, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return undefined;
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    if (/[\\:*?"<>|]/.test(name) || WIN_RESERVED.test(name) || /[. ]$/.test(name)) return undefined;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f]/.test(name)) return undefined;
  }
  const out = p.resolve(base, name);
  const rel = p.relative(p.resolve(base), out);
  if (!rel || rel.startsWith("..") || p.isAbsolute(rel)) return undefined;
  return out;
}

// ---- stats ------------------------------------------------------------------------------------

export type EntryKind = "file" | "directory" | "other" | "unknown";

export interface RemoteStat {
  kind: EntryKind;
  /** The entry itself is a symlink (kind describes the target; "unknown" when broken). */
  symlink: boolean;
  size: number;
  mtimeMs: number;
  mode: number;
  uid: number;
  gid: number;
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

function kindOfMode(mode: number): EntryKind {
  const t = mode & S_IFMT;
  if (t === S_IFDIR) return "directory";
  if (t === S_IFREG) return "file";
  if (t === 0) return "unknown";
  return "other";
}

function isLinkMode(mode: number): boolean {
  return (mode & S_IFMT) === S_IFLNK;
}

function toStat(a: { mode: number; size: number; mtime: number; uid: number; gid: number }, symlink: boolean, kind?: EntryKind): RemoteStat {
  return {
    kind: kind ?? kindOfMode(a.mode),
    symlink,
    size: Number(a.size) || 0,
    mtimeMs: (Number(a.mtime) || 0) * 1000,
    mode: a.mode,
    uid: a.uid,
    gid: a.gid,
  };
}

export interface Identity {
  uid: number;
  gids: number[];
  /** True when the groups came from `id -G` (complete), false when guessed from $HOME. */
  exact: boolean;
}

/** Can this identity write the entry? (root always; otherwise POSIX mode bits.) */
export function canWrite(st: Pick<RemoteStat, "mode" | "uid" | "gid">, id: Identity): boolean {
  if (id.uid === 0) return true;
  if (st.uid === id.uid) return (st.mode & 0o200) !== 0;
  if (st.mode & 0o002) return true;
  if (st.mode & 0o020) return id.exact ? id.gids.includes(st.gid) : true; // unknown groups: don't block
  return false;
}

/** Parses the output of `id -u; id -G`. */
export function parseIdOutput(out: string): Identity | undefined {
  const lines = out.trim().split(/\r?\n/);
  if (lines.length < 2) return undefined;
  const uid = Number(lines[0].trim());
  const gids = lines[1].trim().split(/\s+/).map(Number);
  if (!Number.isInteger(uid) || gids.some((g) => !Number.isInteger(g))) return undefined;
  return { uid, gids, exact: true };
}

// ---- transfers --------------------------------------------------------------------------------

export interface TransferOpts {
  /** Called with the number of bytes moved since the previous call. */
  onProgress?: (bytes: number) => void;
  signal?: AbortSignal;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RemoteFsError("Cancelled", "Cancelled");
}

/** Runs `worker` over `items` with at most `limit` in flight; first error wins. */
export async function mapLimit<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown;
  const run = async (): Promise<void> => {
    while (failed === undefined && next < items.length) {
      const item = items[next++];
      try {
        await worker(item);
      } catch (e) {
        if (failed === undefined) failed = e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  if (failed !== undefined) throw failed;
}

export type ExecFn = (cmd: string, opts?: { timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

// ---- the file system --------------------------------------------------------------------------

export class RemoteFs {
  private homeP: Promise<string> | undefined;
  private identityP: Promise<Identity | undefined> | undefined;

  /** @param exec optional one-shot command runner (server-side cp / rm -rf); never used on a timer. */
  constructor(
    readonly sftp: SFTPWrapper,
    private readonly exec?: ExecFn,
  ) {}

  // -- promisified primitives (errors carry the path) --

  private call<T>(p: string, fn: (cb: (err: Error | undefined | null, v?: T) => void) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      try {
        fn((err, v) => (err ? reject(toRemoteFsError(err, p)) : resolve(v as T)));
      } catch (e) {
        reject(toRemoteFsError(e, p));
      }
    });
  }

  lstatRaw(p: string): Promise<Stats> {
    return this.call(p, (cb) => this.sftp.lstat(p, cb));
  }
  statRaw(p: string): Promise<Stats> {
    return this.call(p, (cb) => this.sftp.stat(p, cb));
  }
  private readdirRaw(p: string): Promise<FileEntryWithStats[]> {
    return this.call(p, (cb) => this.sftp.readdir(p, cb));
  }
  private mkdirRaw(p: string, attrs?: InputAttributes): Promise<void> {
    return this.call(p, (cb) => (attrs ? this.sftp.mkdir(p, attrs, cb) : this.sftp.mkdir(p, cb)));
  }
  private rmdirRaw(p: string): Promise<void> {
    return this.call(p, (cb) => this.sftp.rmdir(p, cb));
  }
  private unlinkRaw(p: string): Promise<void> {
    return this.call(p, (cb) => this.sftp.unlink(p, cb));
  }
  private renameRaw(a: string, b: string): Promise<void> {
    return this.call(a, (cb) => this.sftp.rename(a, b, cb));
  }
  private posixRenameRaw(a: string, b: string): Promise<void> {
    return this.call(a, (cb) => this.sftp.ext_openssh_rename(a, b, cb));
  }
  private readlinkRaw(p: string): Promise<string> {
    return this.call(p, (cb) => this.sftp.readlink(p, cb));
  }
  private symlinkRaw(target: string, link: string): Promise<void> {
    return this.call(link, (cb) => this.sftp.symlink(target, link, cb));
  }
  private openRaw(p: string, flags: OpenMode, attrs?: InputAttributes): Promise<Buffer> {
    return this.call(p, (cb) => (attrs ? this.sftp.open(p, flags, attrs, cb) : this.sftp.open(p, flags, cb)));
  }
  private closeRaw(p: string, h: Buffer): Promise<void> {
    return this.call(p, (cb) => this.sftp.close(h, cb));
  }
  private fstatRaw(p: string, h: Buffer): Promise<Stats> {
    return this.call(p, (cb) => this.sftp.fstat(h, cb));
  }
  private setstatRaw(p: string, attrs: InputAttributes): Promise<void> {
    return this.call(p, (cb) => this.sftp.setstat(p, attrs, cb));
  }
  private readRaw(p: string, h: Buffer, buf: Buffer, off: number, len: number, pos: number): Promise<number> {
    return this.call(p, (cb) => this.sftp.read(h, buf, off, len, pos, (err, n) => cb(err, n)));
  }
  private writeRaw(p: string, h: Buffer, buf: Buffer, off: number, len: number, pos: number): Promise<void> {
    return this.call(p, (cb) => this.sftp.write(h, buf, off, len, pos, cb));
  }

  /** True when the server supports posix-rename@openssh.com (atomic overwrite of files). */
  private hasPosixRename(): boolean {
    const ext = (this.sftp as unknown as { _extensions?: Record<string, string> })._extensions;
    return ext?.["posix-rename@openssh.com"] === "1";
  }

  /** Does the path exist (without following a final symlink)? */
  async exists(p: string): Promise<RemoteStat | undefined> {
    try {
      const s = await this.lstatRaw(p);
      return toStat(s, isLinkMode(s.mode));
    } catch (e) {
      if (classifyError(e) === "FileNotFound") return undefined;
      throw e;
    }
  }

  // -- identity --

  home(): Promise<string> {
    this.homeP ??= this.call<string>(".", (cb) => this.sftp.realpath(".", cb)).then(normalizeRemotePath);
    this.homeP.catch(() => (this.homeP = undefined));
    return this.homeP;
  }

  /** uid + groups, from `id` when exec works, otherwise guessed from the owner of $HOME. */
  identity(): Promise<Identity | undefined> {
    this.identityP ??= (async () => {
      if (this.exec) {
        try {
          const r = await this.exec("id -u; id -G", { timeoutMs: 10_000 });
          const parsed = r.code === 0 ? parseIdOutput(r.stdout) : undefined;
          if (parsed) return parsed;
        } catch {
          // fall back to $HOME below
        }
      }
      try {
        const h = await this.statRaw(await this.home());
        return { uid: h.uid, gids: [h.gid], exact: false };
      } catch {
        return undefined;
      }
    })();
    return this.identityP;
  }

  // -- read side --

  /** lstat, then follows a symlink to report the target's kind. */
  async stat(p: string): Promise<RemoteStat> {
    const l = await this.lstatRaw(p);
    if (!isLinkMode(l.mode)) return toStat(l, false);
    try {
      const t = await this.statRaw(p);
      return { ...toStat(t, true), mtimeMs: (Number(l.mtime) || 0) * 1000 };
    } catch (e) {
      const k = classifyError(e);
      if (k === "FileNotFound" || k === "NoPermissions") return toStat(l, true, "unknown"); // broken link
      throw e;
    }
  }

  /** Entries with their kinds; symlinks are resolved (in parallel) for their target kind. */
  async readDirectory(p: string): Promise<[string, RemoteStat][]> {
    const list = await this.readdirRaw(p);
    const out: [string, RemoteStat][] = [];
    const links: [number, string][] = [];
    for (const e of list) {
      if (e.filename === "." || e.filename === ".." || e.filename.includes("/")) continue;
      const link = isLinkMode(e.attrs.mode);
      out.push([e.filename, toStat(e.attrs, link)]);
      if (link) links.push([out.length - 1, e.filename]);
    }
    await mapLimit(links, PARALLEL, async ([i, name]) => {
      try {
        const t = await this.statRaw(joinRemote(p, name));
        out[i][1] = { ...toStat(t, true), mtimeMs: out[i][1].mtimeMs };
      } catch {
        out[i][1] = { ...out[i][1], kind: "unknown" };
      }
    });
    return out;
  }

  /** Reads a whole file with parallel requests. */
  async readFile(p: string, opts: TransferOpts = {}): Promise<Uint8Array> {
    const h = await this.openRaw(p, "r");
    try {
      const st = await this.fstatRaw(p, h);
      if (kindOfMode(st.mode) === "directory") throw new RemoteFsError("FileIsADirectory", `Is a directory: ${p}`, p);
      const parts: [number, Buffer][] = [];
      await this.readHandle(p, h, Number(st.size) || 0, opts, (pos, buf) => {
        parts.push([pos, buf]);
      });
      parts.sort((a, b) => a[0] - b[0]);
      return Buffer.concat(parts.map((x) => x[1]));
    } finally {
      await this.closeRaw(p, h).catch(() => undefined);
    }
  }

  /**
   * Reads `size` bytes from an open handle with up to PARALLEL requests in flight, then keeps
   * reading sequentially until EOF (the file may have grown). Short reads are re-requested.
   * `sink(pos, chunk)` receives chunks in completion order.
   */
  async readHandle(p: string, h: Buffer, size: number, opts: TransferOpts, sink: (pos: number, chunk: Buffer) => void | Promise<void>): Promise<number> {
    const ranges: [number, number][] = [];
    for (let pos = 0; pos < size; pos += CHUNK) ranges.push([pos, Math.min(CHUNK, size - pos)]);
    let eofAt = Infinity;
    let done = 0;
    const readRange = async (pos: number, len: number): Promise<void> => {
      while (len > 0 && pos < eofAt) {
        checkAbort(opts.signal);
        const buf = Buffer.allocUnsafe(len);
        const n = await this.readRaw(p, h, buf, 0, len, pos);
        if (n === 0) {
          eofAt = Math.min(eofAt, pos); // file shrank
          return;
        }
        await sink(pos, n === len ? buf : buf.subarray(0, n));
        done += n;
        opts.onProgress?.(n);
        pos += n;
        len -= n;
      }
    };
    await mapLimit(ranges, PARALLEL, ([pos, len]) => readRange(pos, len));
    if (eofAt === Infinity) {
      // Grew while we read: continue to EOF.
      let pos = size;
      for (;;) {
        checkAbort(opts.signal);
        const buf = Buffer.allocUnsafe(CHUNK);
        const n = await this.readRaw(p, h, buf, 0, CHUNK, pos);
        if (n === 0) break;
        await sink(pos, buf.subarray(0, n));
        done += n;
        opts.onProgress?.(n);
        pos += n;
      }
    }
    // Shrank: reads past the new end returned 0 bytes, so nothing beyond it was delivered.
    return done;
  }

  // -- write side --

  /**
   * Writes a file. VS Code semantics: missing + !create → FileNotFound, present + !overwrite →
   * FileExists, directory → FileIsADirectory, missing parent → FileNotFound. The file is
   * written in place (truncate) so its owner, mode and hard links are kept.
   */
  async writeFile(p: string, data: Uint8Array, flags: { create: boolean; overwrite: boolean }, opts: TransferOpts = {}): Promise<{ created: boolean }> {
    const existing = await this.stat(p).catch((e) => {
      if (classifyError(e) === "FileNotFound") return undefined;
      throw e;
    });
    if (existing) {
      if (existing.kind === "directory") throw new RemoteFsError("FileIsADirectory", `Is a directory: ${p}`, p);
      if (!flags.overwrite) throw new RemoteFsError("FileExists", `File exists: ${p}`, p);
    } else {
      if (!flags.create) throw new RemoteFsError("FileNotFound", `No such file: ${p}`, p);
      const parent = await this.stat(remoteDirname(p)).catch(() => undefined);
      if (!parent) throw new RemoteFsError("FileNotFound", `Parent folder does not exist: ${remoteDirname(p)}`, p);
      if (parent.kind !== "directory") throw new RemoteFsError("FileNotADirectory", `Not a directory: ${remoteDirname(p)}`, p);
    }
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const h = await this.openRaw(p, "w");
    try {
      await this.writeHandle(p, h, buf.length, opts, async (pos, len) => buf.subarray(pos, pos + len));
    } finally {
      await this.closeRaw(p, h).catch(() => undefined);
    }
    return { created: !existing };
  }

  /** Writes `size` bytes from `source(pos, len)` with parallel requests. */
  async writeHandle(p: string, h: Buffer, size: number, opts: TransferOpts, source: (pos: number, len: number) => Promise<Buffer>): Promise<void> {
    const ranges: [number, number][] = [];
    for (let pos = 0; pos < size; pos += CHUNK) ranges.push([pos, Math.min(CHUNK, size - pos)]);
    await mapLimit(ranges, PARALLEL, async ([pos, len]) => {
      checkAbort(opts.signal);
      const chunk = await source(pos, len);
      await this.writeRaw(p, h, chunk, 0, chunk.length, pos);
      opts.onProgress?.(chunk.length);
    });
  }

  /** Opens a remote file for writing (truncate/create); for uploads. */
  openForWrite(p: string, mode?: number): Promise<Buffer> {
    return this.openRaw(p, "w", mode !== undefined ? { mode } : undefined);
  }
  openForRead(p: string): Promise<Buffer> {
    return this.openRaw(p, "r");
  }
  close(p: string, h: Buffer): Promise<void> {
    return this.closeRaw(p, h);
  }
  writeAt(p: string, h: Buffer, chunk: Buffer, pos: number): Promise<void> {
    return this.writeRaw(p, h, chunk, 0, chunk.length, pos);
  }

  async createDirectory(p: string): Promise<void> {
    const existing = await this.exists(p);
    if (existing) throw new RemoteFsError("FileExists", `Already exists: ${p}`, p);
    const parent = await this.stat(remoteDirname(p)).catch(() => undefined);
    if (!parent) throw new RemoteFsError("FileNotFound", `Parent folder does not exist: ${remoteDirname(p)}`, p);
    await this.mkdirRaw(p);
  }

  /** mkdir that tolerates an existing directory (uploads merge into folders). */
  async ensureDirectory(p: string): Promise<void> {
    const st = await this.stat(p).catch((e) => {
      if (classifyError(e) === "FileNotFound") return undefined;
      throw e;
    });
    if (st?.kind === "directory") return;
    if (st) throw new RemoteFsError("FileNotADirectory", `Not a directory: ${p}`, p);
    await this.mkdirRaw(p);
  }

  private async refuse(p: string, action: string): Promise<void> {
    const reason = protectedReason(p, await this.home().catch(() => undefined));
    if (reason) throw new RemoteFsError("NoPermissions", `Refusing to ${action} ${reason} (${normalizeRemotePath(p)})`, p);
  }

  /**
   * Deletes a file, symlink or directory. Never follows symlinks: a link is unlinked and its
   * target is left alone, also inside a recursive delete. "/", $HOME and its parents are refused.
   */
  async delete(p: string, opts: { recursive: boolean }): Promise<void> {
    await this.refuse(p, "delete");
    const l = await this.lstatRaw(p);
    if (kindOfMode(l.mode) !== "directory") {
      await this.unlinkRaw(p); // files, symlinks (to dirs too), sockets, fifos
      return;
    }
    if (!opts.recursive) {
      try {
        await this.rmdirRaw(p);
      } catch (e) {
        const list = await this.readdirRaw(p).catch(() => []);
        if (list.some((x) => x.filename !== "." && x.filename !== ".."))
          throw new RemoteFsError("Unknown", `Folder is not empty: ${p}`, p);
        throw e;
      }
      return;
    }
    if (this.exec) {
      // Fast path: one server-side rm -rf (POSIX rm never follows symlinks while recursing).
      try {
        const r = await this.exec(`rm -rf -- ${shellQuote(p)}`, { timeoutMs: 10 * 60_000 });
        if (r.code === 0 && !(await this.exists(p))) return;
      } catch {
        // no exec channel (restricted account): fall through to the SFTP walk
      }
    }
    await this.rmTree(p);
  }

  /** SFTP-only recursive delete; re-lstats directories so a symlink is never descended. */
  async rmTree(p: string): Promise<void> {
    const list = await this.readdirRaw(p);
    const entries = list.filter((e) => e.filename !== "." && e.filename !== ".." && !e.filename.includes("/"));
    await mapLimit(entries, 8, async (e) => {
      const child = joinRemote(p, e.filename);
      let mode = e.attrs?.mode;
      if (mode === undefined || kindOfMode(mode) === "directory") mode = (await this.lstatRaw(child)).mode;
      if (kindOfMode(mode) === "directory" && !isLinkMode(mode)) await this.rmTree(child);
      else await this.unlinkRaw(child);
    });
    await this.rmdirRaw(p);
  }

  /** Renames; with overwrite an existing target is replaced (atomically for files when possible). */
  async rename(from: string, to: string, opts: { overwrite: boolean }): Promise<void> {
    from = normalizeRemotePath(from);
    to = normalizeRemotePath(to);
    if (from === to) return;
    await this.refuse(from, "move");
    if (isWithin(to, from)) throw new RemoteFsError("Unknown", `Cannot move a folder into itself: ${to}`, to);
    const src = await this.lstatRaw(from);
    const dst = await this.exists(to);
    if (dst) {
      if (!opts.overwrite) throw new RemoteFsError("FileExists", `Already exists: ${to}`, to);
      await this.refuse(to, "overwrite");
      const bothNonDirs = kindOfMode(src.mode) !== "directory" && (dst.symlink || dst.kind !== "directory");
      if (bothNonDirs && this.hasPosixRename()) {
        await this.posixRenameRaw(from, to);
        return;
      }
      await this.delete(to, { recursive: true });
    }
    await this.renameRaw(from, to);
  }

  /** Copies a file or folder (symlinks copied as links). Server-side `cp` when exec works. */
  async copy(from: string, to: string, opts: { overwrite: boolean } & TransferOpts): Promise<void> {
    from = normalizeRemotePath(from);
    to = normalizeRemotePath(to);
    if (from === to) throw new RemoteFsError("FileExists", `Source and destination are the same: ${to}`, to);
    if (isWithin(to, from)) throw new RemoteFsError("Unknown", `Cannot copy a folder into itself: ${to}`, to);
    await this.lstatRaw(from); // FileNotFound early
    const dst = await this.exists(to);
    if (dst) {
      if (!opts.overwrite) throw new RemoteFsError("FileExists", `Already exists: ${to}`, to);
      await this.refuse(to, "overwrite");
      await this.delete(to, { recursive: true });
    }
    const parent = await this.stat(remoteDirname(to)).catch(() => undefined);
    if (!parent || parent.kind !== "directory") throw new RemoteFsError("FileNotFound", `Parent folder does not exist: ${remoteDirname(to)}`, to);
    if (this.exec) {
      try {
        // -R recursive, -P never follow symlinks in the source, -p keep mode/times.
        const r = await this.exec(`cp -PRp -- ${shellQuote(from)} ${shellQuote(to)}`, { timeoutMs: 30 * 60_000 });
        if (r.code === 0) return;
      } catch {
        // fall through to streaming
      }
      // Partial result of a failed cp: remove it (the destination did not exist before).
      if (await this.exists(to)) await this.delete(to, { recursive: true });
    }
    await this.copyTree(from, to, opts);
  }

  private async copyTree(from: string, to: string, opts: TransferOpts): Promise<void> {
    checkAbort(opts.signal);
    const l = await this.lstatRaw(from);
    if (isLinkMode(l.mode)) {
      await this.symlinkRaw(await this.readlinkRaw(from), to);
      return;
    }
    const kind = kindOfMode(l.mode);
    if (kind === "directory") {
      await this.mkdirRaw(to, { mode: l.mode & 0o7777 });
      const list = await this.readdirRaw(from);
      const names = list.map((e) => e.filename).filter((n) => n !== "." && n !== ".." && !n.includes("/"));
      await mapLimit(names, 4, (n) => this.copyTree(joinRemote(from, n), joinRemote(to, n), opts));
      return;
    }
    if (kind !== "file") throw new RemoteFsError("Unknown", `Cannot copy special file: ${from}`, from);
    const hr = await this.openRaw(from, "r");
    try {
      const hw = await this.openRaw(to, "w", { mode: l.mode & 0o7777 });
      try {
        await this.readHandle(from, hr, Number(l.size) || 0, opts, (pos, chunk) => this.writeRaw(to, hw, chunk, 0, chunk.length, pos));
      } finally {
        await this.closeRaw(to, hw).catch(() => undefined);
      }
    } finally {
      await this.closeRaw(from, hr).catch(() => undefined);
    }
    await this.setstatRaw(to, { mode: l.mode & 0o7777 }).catch(() => undefined);
  }
}

/**
 * Copies between two servers through this machine (streamed, never fully in memory).
 * Symlinked folders are not descended; a symlinked file is copied as its content.
 */
export async function copyBetween(src: RemoteFs, from: string, dst: RemoteFs, to: string, opts: { overwrite: boolean } & TransferOpts): Promise<void> {
  from = normalizeRemotePath(from);
  to = normalizeRemotePath(to);
  const st = await src.stat(from);
  if (await dst.exists(to)) {
    if (!opts.overwrite) throw new RemoteFsError("FileExists", `Already exists: ${to}`, to);
    await dst.delete(to, { recursive: true }); // refuses /, $HOME and its parents
  }
  const walk = async (sp: string, dp: string, s: RemoteStat, top: boolean): Promise<void> => {
    checkAbort(opts.signal);
    if (s.kind === "directory") {
      if (s.symlink && !top) return;
      await dst.createDirectory(dp);
      for (const [name, cs] of await src.readDirectory(sp)) await walk(joinRemote(sp, name), joinRemote(dp, name), cs, false);
      return;
    }
    if (s.kind !== "file") return;
    const hr = await src.openForRead(sp);
    try {
      const hw = await dst.openForWrite(dp, s.mode & 0o777);
      try {
        await src.readHandle(sp, hr, s.size, opts, (pos, chunk) => dst.writeAt(dp, hw, chunk, pos));
      } finally {
        await dst.close(dp, hw).catch(() => undefined);
      }
    } finally {
      await src.close(sp, hr).catch(() => undefined);
    }
  };
  await walk(from, to, st, true);
}
