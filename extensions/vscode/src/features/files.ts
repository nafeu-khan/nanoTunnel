// Remote files: a FileSystemProvider for nanotunnel://<serverId>/abs/path over SFTP, plus the
// explorer commands (open folder, download, upload, copy path, terminal here, refresh).
// Server load rule: no polling. watch() only reports our own writes; "Refresh" re-reads on demand.
import * as vscode from "vscode";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Connection, Core, ServerProfile } from "../core/types";
import {
  LARGE_FILE_BYTES,
  NO_SFTP_MESSAGE,
  RemoteFs,
  RemoteFsError,
  canWrite,
  classifyError,
  copyBetween,
  expandHome,
  isNoSftpError,
  isWithin,
  joinRemote,
  mapLimit,
  normalizeRemotePath,
  remoteBasename,
  remoteDirname,
  safeLocalJoin,
  toRemoteFsError,
  type RemoteStat,
  type TransferOpts,
} from "./filesRemote";

export const SCHEME = "nanotunnel";
const CTX_HAS_REMOTE_FOLDER = "nanotunnel.files.hasRemoteFolder";
const TERMINAL_COMMAND = "nanotunnel.terminal.new";
/** After a failed connect, stat/readDirectory calls fail fast for this long (no prompt storms). */
const CONNECT_FAILURE_COOLDOWN_MS = 5_000;

export function remoteUri(serverId: string, remotePath: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, authority: serverId, path: normalizeRemotePath(remotePath) });
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(1)} ${units[i]}`;
}

/** RemoteFsError / ssh2 error → vscode.FileSystemError (the explorer and editors key off the code). */
export function toFsError(err: unknown, uri: vscode.Uri): vscode.FileSystemError {
  if (err instanceof vscode.FileSystemError) return err;
  const e = toRemoteFsError(err, uri.path);
  switch (e.kind) {
    case "FileNotFound":
      return vscode.FileSystemError.FileNotFound(uri);
    case "FileExists":
      return vscode.FileSystemError.FileExists(uri);
    case "NoPermissions":
      return vscode.FileSystemError.NoPermissions(e.message);
    case "FileNotADirectory":
      return vscode.FileSystemError.FileNotADirectory(uri);
    case "FileIsADirectory":
      return vscode.FileSystemError.FileIsADirectory(uri);
    case "Unavailable":
      return vscode.FileSystemError.Unavailable(e.message);
    case "Cancelled":
      return new vscode.FileSystemError("Cancelled");
    default:
      return new vscode.FileSystemError(e.message);
  }
}

// ---- sessions: one RemoteFs per live connection, connected on demand --------------------------

class Sessions implements vscode.Disposable {
  private readonly cache = new Map<string, { conn: Connection; fs: RemoteFs }>();
  private readonly pending = new Map<string, Promise<RemoteFs>>();
  private readonly failed = new Map<string, { until: number; err: RemoteFsError }>();
  private readonly noSftpNotified = new Set<string>();
  private readonly sub: vscode.Disposable;

  constructor(private readonly core: Core) {
    this.sub = core.connections.onDidChangeState(({ serverId, state }) => {
      if (state === "disconnected" || state === "error") {
        this.cache.delete(serverId);
        this.noSftpNotified.delete(serverId);
      }
      if (state === "connected") this.failed.delete(serverId);
    });
  }

  dispose(): void {
    this.sub.dispose();
    this.cache.clear();
  }

  clearFailures(): void {
    this.failed.clear();
  }

  /** RemoteFs for a server, connecting it (with the core's prompts) when needed. */
  get(serverId: string): Promise<RemoteFs> {
    const c = this.cache.get(serverId);
    if (c && this.core.connections.get(serverId) === c.conn) return Promise.resolve(c.fs);
    let p = this.pending.get(serverId);
    if (!p) {
      p = this.open(serverId).finally(() => this.pending.delete(serverId));
      this.pending.set(serverId, p);
    }
    return p;
  }

  private async open(serverId: string): Promise<RemoteFs> {
    const f = this.failed.get(serverId);
    if (f && f.until > Date.now()) throw f.err;
    if (!serverId) throw new RemoteFsError("Unavailable", "nanoTunnel URI has no server id");
    let conn: Connection;
    try {
      conn = this.core.connections.get(serverId) ?? (await this.core.connections.connect(serverId));
    } catch (e) {
      const err = new RemoteFsError("Unavailable", `Cannot connect to the server: ${errText(e)}`);
      this.failed.set(serverId, { until: Date.now() + CONNECT_FAILURE_COOLDOWN_MS, err });
      throw err;
    }
    let sftp;
    try {
      sftp = await conn.sftp();
    } catch (e) {
      if (isNoSftpError(e)) {
        const err = new RemoteFsError("Unavailable", NO_SFTP_MESSAGE);
        this.failed.set(serverId, { until: Date.now() + CONNECT_FAILURE_COOLDOWN_MS, err });
        if (!this.noSftpNotified.has(serverId)) {
          this.noSftpNotified.add(serverId);
          this.core.log.warn(`files: ${conn.server.name}: no SFTP subsystem`);
          void vscode.window.showErrorMessage(`nanoTunnel: ${conn.server.name}: ${NO_SFTP_MESSAGE}.`);
        }
        throw err;
      }
      throw toRemoteFsError(e);
    }
    const fs = new RemoteFs(sftp, (cmd, o) => conn.exec(cmd, o));
    this.cache.set(serverId, { conn, fs });
    sftp.once("close", () => {
      if (this.cache.get(serverId)?.fs === fs) this.cache.delete(serverId);
    });
    return fs;
  }

  server(serverId: string): ServerProfile | undefined {
    return this.cache.get(serverId)?.conn.server ?? this.core.connections.get(serverId)?.server;
  }
}

// ---- the provider -----------------------------------------------------------------------------

export class NanoTunnelFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  constructor(
    readonly sessions: Sessions,
    private readonly log: Core["log"],
  ) {}

  dispose(): void {
    this.emitter.dispose();
  }

  fire(...events: vscode.FileChangeEvent[]): void {
    if (events.length) this.emitter.fire(events);
  }

  fs(uri: vscode.Uri): Promise<RemoteFs> {
    return this.sessions.get(uri.authority);
  }

  private async run<T>(uri: vscode.Uri, fn: (fs: RemoteFs, p: string) => Promise<T>): Promise<T> {
    try {
      const p = normalizeRemotePath(uri.path);
      return await fn(await this.fs(uri), p);
    } catch (e) {
      const err = toFsError(e, uri);
      if (err.code !== "FileNotFound" && err.code !== "FileExists") this.log.warn(`files: ${uri.toString()}: ${errText(e)}`);
      throw err;
    }
  }

  // No polling (server-load rule): changes made by others show after "Refresh".
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.run(uri, async (fs, p) => {
      const st = await fs.stat(p);
      const id = await fs.identity();
      return toFileStat(st, id ? !canWrite(st, id) : false);
    });
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return this.run(uri, async (fs, p) => (await fs.readDirectory(p)).map(([n, st]) => [n, fileType(st)] as [string, vscode.FileType]));
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.run(uri, async (fs, p) => {
      const st = await fs.stat(p);
      if (st.kind === "directory") throw new RemoteFsError("FileIsADirectory", `Is a directory: ${p}`, p);
      return withTransferProgress(`Reading ${remoteBasename(p)}`, st.size, (o) => fs.readFile(p, o));
    });
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    await this.run(uri, async (fs, p) => {
      const r = await withTransferProgress(`Saving ${remoteBasename(p)}`, content.byteLength, (o) => fs.writeFile(p, content, options, o));
      this.fire({ type: r.created ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri });
    });
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.run(uri, async (fs, p) => {
      await fs.createDirectory(p);
      this.fire({ type: vscode.FileChangeType.Created, uri });
    });
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    await this.run(uri, async (fs, p) => {
      await fs.delete(p, { recursive: options.recursive });
      this.fire({ type: vscode.FileChangeType.Deleted, uri });
    });
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    if (oldUri.authority !== newUri.authority) throw vscode.FileSystemError.NoPermissions("Moving between servers is not supported");
    await this.run(oldUri, async (fs, p) => {
      await fs.rename(p, normalizeRemotePath(newUri.path), options);
      this.fire({ type: vscode.FileChangeType.Deleted, uri: oldUri }, { type: vscode.FileChangeType.Created, uri: newUri });
    });
  }

  async copy(source: vscode.Uri, destination: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    if (source.authority !== destination.authority) {
      // Between two servers: streamed through this machine.
      const dstFs = await this.fs(destination).catch((e) => Promise.reject(toFsError(e, destination)));
      await this.run(source, async (fs, p) => {
        const st = await fs.stat(p);
        await withTransferProgress(`Copying ${remoteBasename(p)}`, st.kind === "file" ? st.size : 0, (o) =>
          copyBetween(fs, p, dstFs, normalizeRemotePath(destination.path), { ...o, overwrite: options.overwrite }),
        );
        this.fire({ type: vscode.FileChangeType.Created, uri: destination });
      });
      return;
    }
    await this.run(source, async (fs, p) => {
      await fs.copy(p, normalizeRemotePath(destination.path), options);
      this.fire({ type: vscode.FileChangeType.Created, uri: destination });
    });
  }
}

function fileType(st: RemoteStat): vscode.FileType {
  let t: vscode.FileType;
  switch (st.kind) {
    case "directory":
      t = vscode.FileType.Directory;
      break;
    case "file":
      t = vscode.FileType.File;
      break;
    case "other":
      t = vscode.FileType.File; // devices/fifos/sockets: shown as files; reads will fail clearly
      break;
    default:
      t = vscode.FileType.Unknown;
  }
  return st.symlink ? t | vscode.FileType.SymbolicLink : t;
}

function toFileStat(st: RemoteStat, readonly: boolean): vscode.FileStat {
  return {
    type: fileType(st),
    ctime: st.mtimeMs, // SFTP v3 has no ctime
    mtime: st.mtimeMs,
    size: st.size,
    permissions: readonly ? vscode.FilePermission.Readonly : undefined,
  };
}

/** Runs a transfer, with a cancellable progress notification when it is over 5 MB. */
async function withTransferProgress<T>(title: string, size: number, fn: (o: TransferOpts) => Promise<T>): Promise<T> {
  if (size <= LARGE_FILE_BYTES) return fn({});
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `nanoTunnel: ${title}`, cancellable: true },
    async (progress, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      try {
        return await fn({ signal: ac.signal, onProgress: progressReporter(progress, size) });
      } finally {
        sub.dispose();
      }
    },
  );
}

function progressReporter(progress: vscode.Progress<{ message?: string; increment?: number }>, total: number): (n: number) => void {
  let done = 0;
  let reported = 0;
  return (n) => {
    done += n;
    const pct = total > 0 ? Math.min(100, (done / total) * 100) : 100;
    if (pct - reported >= 1 || done === total) {
      progress.report({ increment: pct - reported, message: `${formatBytes(done)} / ${formatBytes(total)}` });
      reported = pct;
    }
  };
}

// ---- commands ---------------------------------------------------------------------------------

/** Explorer context menus pass (clicked, selection); the palette passes nothing. */
function targetUris(uri: unknown, uris: unknown): vscode.Uri[] {
  const isNt = (u: unknown): u is vscode.Uri => u instanceof vscode.Uri && u.scheme === SCHEME;
  if (Array.isArray(uris) && uris.some(isNt)) return uris.filter(isNt);
  if (isNt(uri)) return [uri];
  const active = vscode.window.activeTextEditor?.document.uri;
  return isNt(active) ? [active] : [];
}

function argServerId(a: unknown): string | undefined {
  if (typeof a === "string") return a;
  if (a instanceof vscode.Uri) return a.scheme === SCHEME ? a.authority : undefined;
  if (a && typeof a === "object") {
    const o = a as { serverId?: unknown; server?: { id?: unknown }; id?: unknown };
    if (typeof o.serverId === "string") return o.serverId;
    if (typeof o.server?.id === "string") return o.server.id;
    if (typeof o.id === "string") return o.id; // checked against the vault by the caller
  }
  return undefined;
}

async function serverList(core: Core): Promise<ServerProfile[] | undefined> {
  if (!core.vault.unlocked && !(await core.vault.unlock())) return undefined;
  return (await core.vault.read()).servers;
}

async function pickServer(servers: ServerProfile[]): Promise<ServerProfile | undefined> {
  if (!servers.length) {
    void vscode.window.showInformationMessage("nanoTunnel: add a server first.");
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    servers.map((s) => ({ label: s.name, description: `${s.user}@${s.host}:${s.port}`, detail: s.group, server: s })),
    { title: "nanoTunnel: Open Remote Folder", placeHolder: "Server", matchOnDescription: true },
  );
  return pick?.server;
}

type BrowseItem = vscode.QuickPickItem & { action: "use" | "up" | "enter" | "goto"; target?: string };

/** QuickPick folder browser over SFTP. Type an absolute or ~ path to jump there. */
function browseFolder(fs: RemoteFs, start: string, home: string, title: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<BrowseItem>();
    qp.title = title;
    qp.placeholder = "Pick a folder, or type a path (/… or ~/…) to go there";
    qp.ignoreFocusOut = true;
    let cur = start;
    let settled = false;
    let gen = 0;
    let base: BrowseItem[] = [];
    const finish = (v: string | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(v);
      qp.dispose();
    };
    const setItems = (): void => {
      const v = qp.value.trim();
      const jump: BrowseItem[] = v.startsWith("/") || v.startsWith("~") ? [{ label: `$(arrow-right) Go to ${v}`, action: "goto", target: v, alwaysShow: true }] : [];
      qp.items = [...jump, ...base];
    };
    const load = async (dir: string): Promise<void> => {
      const my = ++gen;
      qp.busy = true;
      try {
        const entries = await fs.readDirectory(dir);
        if (my !== gen) return;
        const dirs = entries
          .filter(([, st]) => st.kind === "directory")
          .map(([n]) => n)
          .sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b));
        cur = dir;
        qp.title = `${title} — ${dir}`;
        base = [
          { label: "$(check) Use this folder", description: dir, action: "use", alwaysShow: true },
          ...(dir !== "/" ? [{ label: "$(arrow-up) ..", description: remoteDirname(dir), action: "up" as const, alwaysShow: true }] : []),
          ...dirs.map((n): BrowseItem => ({ label: `$(folder) ${n}`, action: "enter", target: joinRemote(dir, n) })),
        ];
        qp.value = "";
        setItems();
      } catch (e) {
        void vscode.window.showWarningMessage(`nanoTunnel: cannot open ${dir}: ${errText(e)}`);
      } finally {
        if (my === gen) qp.busy = false;
      }
    };
    qp.onDidChangeValue(setItems);
    qp.onDidAccept(() => {
      const it = qp.selectedItems[0];
      if (!it) return;
      if (it.action === "use") finish(cur);
      else if (it.action === "up") void load(remoteDirname(cur));
      else if (it.target) {
        try {
          void load(it.action === "goto" ? expandHome(it.target, home) : it.target);
        } catch (e) {
          void vscode.window.showWarningMessage(`nanoTunnel: ${errText(e)}`);
        }
      }
    });
    qp.onDidHide(() => finish(undefined));
    qp.show();
    void load(cur);
  });
}

function uriLabel(serverName: string, p: string): string {
  return `${serverName}: ${p}`;
}

async function openFolderCommand(core: Core, provider: NanoTunnelFileSystem, a1?: unknown, a2?: unknown): Promise<void> {
  const servers = await serverList(core);
  if (!servers) return;
  const wanted = argServerId(a1);
  let givenPath = typeof a2 === "string" ? a2 : a1 instanceof vscode.Uri && a1.scheme === SCHEME ? a1.path : undefined;
  if (!givenPath && a1 && typeof a1 === "object" && !(a1 instanceof vscode.Uri)) {
    const p = (a1 as { path?: unknown }).path;
    if (typeof p === "string") givenPath = p;
  }
  let server = wanted ? servers.find((s) => s.id === wanted) : undefined;
  server ??= await pickServer(servers);
  if (!server) return;

  const fs = await provider.sessions.get(server.id);
  const home = await fs.home();
  let folder: string | undefined;
  if (givenPath) {
    folder = expandHome(givenPath, home);
    const st = await fs.stat(folder);
    if (st.kind !== "directory") throw new RemoteFsError("FileNotADirectory", `Not a folder: ${folder}`, folder);
  } else {
    let start = home;
    if (server.defaultPath) {
      const d = expandHome(server.defaultPath, home);
      const st = await fs.stat(d).catch(() => undefined);
      if (st?.kind === "directory") start = d;
      else void vscode.window.showWarningMessage(`nanoTunnel: default folder ${d} is not available; starting in ${home}.`);
    }
    folder = await browseFolder(fs, start, home, `Open folder on ${server.name}`);
  }
  if (!folder) return;

  const uri = remoteUri(server.id, folder);
  const how = await vscode.window.showQuickPick(
    [
      { label: "$(add) Add to workspace", how: "add" as const },
      { label: "$(empty-window) Open in new window", how: "new" as const },
      { label: "$(window) Open in this window", how: "this" as const },
    ],
    { title: `${server.name}: ${folder}`, placeHolder: "Open the folder how?" },
  );
  if (!how) return;
  if (how.how === "add") {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.some((f) => f.uri.toString() === uri.toString())) {
      void vscode.window.showInformationMessage(`nanoTunnel: ${uriLabel(server.name, folder)} is already in the workspace.`);
      return;
    }
    const ok = vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name: uriLabel(server.name, folder) });
    if (!ok) void vscode.window.showErrorMessage("nanoTunnel: could not add the folder to the workspace.");
    else void vscode.commands.executeCommand("workbench.view.explorer");
  } else {
    await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: how.how === "new" });
  }
}

interface PlanItem {
  kind: "dir" | "file";
  remote: string;
  local: string;
  size: number;
  mode?: number;
}

async function downloadCommand(provider: NanoTunnelFileSystem, uri?: unknown, uris?: unknown): Promise<void> {
  const targets = targetUris(uri, uris);
  if (!targets.length) return;
  const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: "Download here", title: "nanoTunnel: Download to…" });
  const dest = picked?.[0];
  if (!dest) return;
  const destDir = dest.fsPath;

  const existing: string[] = [];
  for (const t of targets) {
    const local = safeLocalJoin(destDir, remoteBasename(t.path));
    if (local && (await fsp.lstat(local).catch(() => undefined))) existing.push(path.basename(local));
  }
  if (existing.length) {
    const ok = await vscode.window.showWarningMessage(
      `${existing.length === 1 ? `"${existing[0]}" already exists` : `${existing.length} items already exist`} in ${destDir}. Overwrite?`,
      { modal: true, detail: "Files are replaced; folders are merged." },
      "Overwrite",
    );
    if (ok !== "Overwrite") return;
  }

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "nanoTunnel: Downloading", cancellable: true },
    async (progress, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      try {
        const plans: { fs: RemoteFs; items: PlanItem[] }[] = [];
        const skipped: string[] = [];
        for (const t of targets) {
          const fs = await provider.fs(t);
          const p = normalizeRemotePath(t.path);
          const local = safeLocalJoin(destDir, remoteBasename(p) || "root");
          if (!local) {
            skipped.push(p);
            continue;
          }
          progress.report({ message: `listing ${p}` });
          const items: PlanItem[] = [];
          await planDownload(fs, p, local, true, items, skipped, ac.signal);
          plans.push({ fs, items });
        }
        const all = plans.flatMap((x) => x.items);
        const total = all.reduce((s, i) => s + i.size, 0);
        progress.report({ message: `${all.filter((i) => i.kind === "file").length} files, ${formatBytes(total)}` });
        const report = progressReporter(progress, total);
        for (const d of all) if (d.kind === "dir") await fsp.mkdir(d.local, { recursive: true });
        for (const { fs, items } of plans) {
          await mapLimit(
            items.filter((i) => i.kind === "file"),
            2,
            (f) => downloadFile(fs, f, { signal: ac.signal, onProgress: report }),
          );
        }
        return { skipped };
      } finally {
        sub.dispose();
      }
    },
  );
  const more = result.skipped.length ? ` Skipped ${result.skipped.length} (symlinked folders, special files or names invalid here): ${result.skipped.slice(0, 5).join(", ")}${result.skipped.length > 5 ? "…" : ""}` : "";
  const act = await vscode.window.showInformationMessage(`nanoTunnel: downloaded to ${destDir}.${more}`, "Reveal");
  if (act === "Reveal") void vscode.commands.executeCommand("revealFileInOS", dest);
}

async function planDownload(fs: RemoteFs, remote: string, local: string, top: boolean, plan: PlanItem[], skipped: string[], signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new RemoteFsError("Cancelled", "Cancelled");
  const st = await fs.stat(remote);
  if (st.kind === "directory") {
    if (st.symlink && !top) {
      skipped.push(remote); // never descend symlinked folders (loops, escapes)
      return;
    }
    plan.push({ kind: "dir", remote, local, size: 0 });
    for (const [name] of await fs.readDirectory(remote)) {
      const l = safeLocalJoin(local, name);
      if (!l) {
        skipped.push(joinRemote(remote, name));
        continue;
      }
      await planDownload(fs, joinRemote(remote, name), l, false, plan, skipped, signal);
    }
  } else if (st.kind === "file") {
    plan.push({ kind: "file", remote, local, size: st.size, mode: st.mode & 0o777 });
  } else {
    skipped.push(remote);
  }
}

async function downloadFile(fs: RemoteFs, f: PlanItem, o: TransferOpts): Promise<void> {
  const h = await fs.openForRead(f.remote);
  let fd: fsp.FileHandle | undefined;
  try {
    fd = await fsp.open(f.local, "w", process.platform === "win32" ? undefined : (f.mode ?? 0o644) | 0o600);
    const out = fd;
    await fs.readHandle(f.remote, h, f.size, o, async (pos, chunk) => {
      await out.write(chunk, 0, chunk.length, pos);
    });
  } catch (e) {
    await fd?.close().catch(() => undefined);
    fd = undefined;
    await fsp.rm(f.local, { force: true }).catch(() => undefined); // no partial files
    throw e;
  } finally {
    await fd?.close().catch(() => undefined);
    await fs.close(f.remote, h).catch(() => undefined);
  }
}

async function uploadCommand(provider: NanoTunnelFileSystem, folders: boolean, uri?: unknown, uris?: unknown): Promise<void> {
  const target = targetUris(uri, uris)[0];
  if (!target) return;
  const fs = await provider.fs(target);
  let dir = normalizeRemotePath(target.path);
  if ((await fs.stat(dir)).kind !== "directory") dir = remoteDirname(dir);
  const dirUri = target.with({ path: dir });

  const picks = await vscode.window.showOpenDialog({
    canSelectFiles: !folders,
    canSelectFolders: folders,
    canSelectMany: true,
    openLabel: "Upload",
    title: `nanoTunnel: Upload ${folders ? "folders" : "files"} to ${dir}`,
  });
  if (!picks?.length) return;

  const existing: string[] = [];
  for (const p of picks) if (await fs.exists(joinRemote(dir, path.basename(p.fsPath)))) existing.push(path.basename(p.fsPath));
  if (existing.length) {
    const ok = await vscode.window.showWarningMessage(
      `${existing.length === 1 ? `"${existing[0]}" already exists` : `${existing.length} items already exist`} in ${dir}. Overwrite?`,
      { modal: true, detail: "Files are replaced; folders are merged." },
      "Overwrite",
    );
    if (ok !== "Overwrite") return;
  }

  const skipped = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `nanoTunnel: Uploading to ${dir}`, cancellable: true },
    async (progress, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      try {
        const plan: PlanItem[] = [];
        const skipped: string[] = [];
        for (const p of picks) await planUpload(p.fsPath, joinRemote(dir, path.basename(p.fsPath)), true, plan, skipped);
        const total = plan.reduce((s, i) => s + i.size, 0);
        const report = progressReporter(progress, total);
        for (const d of plan.filter((i) => i.kind === "dir")) await fs.ensureDirectory(d.remote);
        await mapLimit(
          plan.filter((i) => i.kind === "file"),
          2,
          (f) => uploadFile(fs, f, { signal: ac.signal, onProgress: report }),
        );
        return skipped;
      } finally {
        sub.dispose();
      }
    },
  );
  provider.fire(
    { type: vscode.FileChangeType.Changed, uri: dirUri },
    ...picks.map((p) => ({ type: vscode.FileChangeType.Created, uri: remoteUri(target.authority, joinRemote(dir, path.basename(p.fsPath))) })),
  );
  if (skipped.length) void vscode.window.showWarningMessage(`nanoTunnel: skipped ${skipped.length} symlinked folders or special files: ${skipped.slice(0, 5).join(", ")}`);
}

async function planUpload(local: string, remote: string, top: boolean, plan: PlanItem[], skipped: string[]): Promise<void> {
  const l = await fsp.lstat(local);
  const st = l.isSymbolicLink() ? await fsp.stat(local).catch(() => undefined) : l;
  if (!st || (l.isSymbolicLink() && st.isDirectory() && !top)) {
    skipped.push(local);
    return;
  }
  if (st.isDirectory()) {
    plan.push({ kind: "dir", remote, local, size: 0 });
    for (const name of await fsp.readdir(local)) await planUpload(path.join(local, name), joinRemote(remote, name), false, plan, skipped);
  } else if (st.isFile()) {
    plan.push({ kind: "file", remote, local, size: st.size, mode: process.platform === "win32" ? undefined : st.mode & 0o777 });
  } else skipped.push(local);
}

async function uploadFile(fs: RemoteFs, f: PlanItem, o: TransferOpts): Promise<void> {
  const fd = await fsp.open(f.local, "r");
  try {
    const h = await fs.openForWrite(f.remote, f.mode);
    try {
      await fs.writeHandle(f.remote, h, f.size, o, async (pos, len) => {
        const b = Buffer.allocUnsafe(len);
        const { bytesRead } = await fd.read(b, 0, len, pos);
        return b.subarray(0, bytesRead);
      });
    } finally {
      await fs.close(f.remote, h).catch(() => undefined);
    }
  } finally {
    await fd.close();
  }
}

async function openTerminalCommand(provider: NanoTunnelFileSystem, uri?: unknown, uris?: unknown): Promise<void> {
  const t = targetUris(uri, uris)[0];
  if (!t) return;
  const fs = await provider.fs(t);
  let cwd = normalizeRemotePath(t.path);
  const st = await fs.stat(cwd).catch(() => undefined);
  if (st?.kind !== "directory") cwd = remoteDirname(cwd);
  const cmds = await vscode.commands.getCommands(true);
  if (!cmds.includes(TERMINAL_COMMAND)) {
    void vscode.window.showWarningMessage("nanoTunnel: the terminal feature is not available in this build.");
    return;
  }
  await vscode.commands.executeCommand(TERMINAL_COMMAND, { serverId: t.authority, cwd });
}

async function refreshCommand(provider: NanoTunnelFileSystem, uri?: unknown, uris?: unknown): Promise<void> {
  provider.sessions.clearFailures();
  let targets = targetUris(uri, uris);
  if (!targets.length || (uri === undefined && uris === undefined)) {
    targets = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri).filter((u) => u.scheme === SCHEME);
  }
  const events: vscode.FileChangeEvent[] = targets.map((u) => ({ type: vscode.FileChangeType.Changed, uri: u }));
  // Re-check open editors below the refreshed folders (they reload if unchanged locally).
  for (const doc of vscode.workspace.textDocuments) {
    const d = doc.uri;
    if (d.scheme !== SCHEME) continue;
    if (targets.some((t) => t.authority === d.authority && isWithin(normalizeRemotePath(d.path), normalizeRemotePath(t.path)))) {
      events.push({ type: vscode.FileChangeType.Changed, uri: d });
    }
  }
  provider.fire(...events);
  await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
}

/** Wraps a command so failures become one clear error message. */
function guarded(core: Core, name: string, fn: (...args: unknown[]) => Promise<void>): (...args: unknown[]) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      const kind = classifyError(e);
      if (kind === "Cancelled") return;
      const msg = isNoSftpError(e) ? NO_SFTP_MESSAGE : errText(e);
      core.log.error(`files: ${name} failed`, e);
      void vscode.window.showErrorMessage(`nanoTunnel: ${msg}`);
    }
  };
}

function updateContextKey(): void {
  const has = (vscode.workspace.workspaceFolders ?? []).some((f) => f.uri.scheme === SCHEME);
  void vscode.commands.executeCommand("setContext", CTX_HAS_REMOTE_FOLDER, has);
}

export function register(core: Core): void {
  const sessions = new Sessions(core);
  const provider = new NanoTunnelFileSystem(sessions, core.log);
  const reg = (id: string, fn: (...args: unknown[]) => Promise<void>): vscode.Disposable => vscode.commands.registerCommand(id, guarded(core, id, fn));
  core.context.subscriptions.push(
    sessions,
    provider,
    vscode.workspace.registerFileSystemProvider(SCHEME, provider, { isCaseSensitive: true }),
    reg("nanotunnel.files.openFolder", (a, b) => openFolderCommand(core, provider, a, b)),
    reg("nanotunnel.files.download", (a, b) => downloadCommand(provider, a, b)),
    reg("nanotunnel.files.upload", (a, b) => uploadCommand(provider, false, a, b)),
    reg("nanotunnel.files.uploadFolder", (a, b) => uploadCommand(provider, true, a, b)),
    reg("nanotunnel.files.copyRemotePath", async (a, b) => {
      const t = targetUris(a, b);
      if (t.length) await vscode.env.clipboard.writeText(t.map((u) => normalizeRemotePath(u.path)).join("\n"));
    }),
    reg("nanotunnel.files.openTerminalHere", (a, b) => openTerminalCommand(provider, a, b)),
    reg("nanotunnel.files.refresh", (a, b) => refreshCommand(provider, a, b)),
    vscode.workspace.onDidChangeWorkspaceFolders(updateContextKey),
  );
  updateContextKey();
}
