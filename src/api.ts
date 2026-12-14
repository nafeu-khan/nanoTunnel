// Typed wrappers around the Tauri commands in src-tauri/src/lib.rs.
import { Channel, invoke } from "@tauri-apps/api/core";

export interface ServerProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  keyPath?: string | null;
  group?: string | null;
  useAgent?: boolean;
  /** Id of another saved server to connect through (like `ssh -J`). */
  jumpVia?: string | null;
  tunnels?: TunnelSpec[];
  /** New shells start the styled shell from ~/.nanotunnel (set up from "Shell look"). */
  styledShell?: boolean;
  /** How to connect; missing = "ssh" (old servers.json). */
  protocol?: Protocol;
  /** Line settings for protocol "serial" (host/user unused then). */
  serial?: SerialConfig;
  /** Options for protocol "ftp" / "ftps". */
  ftp?: { passive: boolean; implicitTls?: boolean };
}

export type Protocol = "ssh" | "telnet" | "serial" | "ftp" | "ftps" | "rdp";
export interface SerialConfig {
  path: string;
  baud: number;
  dataBits: 5 | 6 | 7 | 8;
  parity: "none" | "even" | "odd";
  stopBits: 1 | 2;
  flow: "none" | "software" | "hardware";
}
/** The protocol of a profile ("ssh" when missing). */
export const protocolOf = (s: { protocol?: Protocol } | null | undefined): Protocol => s?.protocol ?? "ssh";
/** Telnet and serial profiles have only a terminal (no SSH, monitor, files, ...). */
export const isTermOnly = (s: { protocol?: Protocol } | null | undefined) => protocolOf(s) === "telnet" || protocolOf(s) === "serial";
/** "user@host:port" style line for lists and the toolbar. */
export function endpointLabel(s: ServerProfile): string {
  if (protocolOf(s) === "serial") return s.serial ? `${s.serial.path} · ${s.serial.baud} ${s.serial.dataBits}${s.serial.parity[0].toUpperCase()}${s.serial.stopBits}` : "serial";
  return `${s.user ? `${s.user}@` : ""}${s.host}:${s.port}`;
}

/** local = ssh -L, remote = ssh -R (the server listens), dynamic = ssh -D (SOCKS5 proxy here). */
export type TunnelKind = "local" | "remote" | "dynamic";
/**
 * `bindHost:localPort` is always the listening side (on the server for "remote"),
 * `remoteHost:remotePort` the target (unused for "dynamic"). Old saved tunnels have no
 * `kind` and are "local".
 */
export interface TunnelSpec {
  kind?: TunnelKind;
  bindHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  /** Start after connecting and after an automatic reconnect. */
  autoStart?: boolean;
}
export interface TunnelEntry {
  id: number;
  status: { spec: TunnelSpec; local: string; active: number; total: number; bytesOut: number; bytesIn: number; failed: number };
}

export type Auth =
  | { kind: "password"; password: string }
  | { kind: "key_file"; path: string; passphrase: string | null }
  | { kind: "agent" };

export type PollMode = "foreground" | "background" | "paused";
export type Tier = "sftp" | "exec_loop";

export interface Metrics {
  uptime_secs: number;
  cpu_percent: number | null;
  per_core_percent: number[];
  mem: { total_kb: number; available_kb: number; swap_total_kb: number; swap_free_kb: number };
  mem_used_percent: number;
  load: { one: number; five: number; fifteen: number; running: number; total_tasks: number };
  net: { iface: string; rx_bytes_per_sec: number; tx_bytes_per_sec: number }[];
  procs_blocked: number;
}

export interface DiskUsage {
  mount: string;
  total_bytes: number;
  used_bytes: number;
  avail_bytes: number;
}

export type MonitorEvent =
  | { type: "started"; tier: Tier }
  | { type: "metrics"; metrics: Metrics }
  | { type: "disks"; disks: DiskUsage[] }
  | { type: "error"; message: string }
  | { type: "stopped" };

export interface HostKeyRequest {
  id: number;
  info: { host: string; port: number; algorithm: string; fingerprint: string };
}

export interface RemoteEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink" | "other";
  size: number;
  modified: number | null;
  mode: string;
  owner: string | null;
}
export interface Listing {
  path: string;
  entries: RemoteEntry[];
}
export interface ImportedHost {
  name: string;
  host: string;
  port: number;
  user: string | null;
  identityFile: string | null;
}
export interface Progress {
  done: number;
  total: number;
}
/** What a permission change covers: only the item, or recursively everything / files / folders. */
export type ChmodScope = "this" | "all" | "files" | "dirs";
/** Result of a bulk delete / move / download (Files view multi-select). */
export interface BulkReport {
  /** Entries deleted / files downloaded / items moved. */
  done: number;
  bytes: number;
  /** Not downloaded on purpose (links to folders, special files). */
  skipped: string[];
  failed: number;
  /** The first 100 failures. */
  errors: { path: string; error: string }[];
  usedExec: boolean;
}

/** Persistent shells: nanoTunnel's own nt-keeper in ~/.nanotunnel, else tmux or GNU screen. */
export interface PersistSession {
  name: string;
  attached: number; // clients attached right now (0 = detached, still running)
  windows: number | null;
  created: number | null; // unix seconds
  activity: number | null;
}
export interface PersistInfo {
  tool: "nanotunnel" | "tmux" | "screen" | null;
  sessions: PersistSession[];
}

/** Styled-shell settings, stored on the server in ~/.nanotunnel/shell/config. */
export interface ShellConfig {
  style: "styled" | "default";
  prefer: "zsh" | "bash";
  theme: string;
  include_user_rc: boolean;
}
/** What nanoTunnel has placed in ~/.nanotunnel on a server (one exec to find out). */
export interface NtHomeStatus {
  installed: boolean;
  version: string | null;
  up_to_date: boolean;
  os: string;
  arch: string | null;
  supported: boolean; // Linux on x86_64 / aarch64 / armv7
  keeper: boolean; // nt-keeper present (persistent sessions without tmux)
  shell: boolean; // styled shell present
  size_kb: number;
  sessions: number; // running nt-keeper sessions
  config: ShellConfig | null;
}
export interface InstallProgress {
  step: string;
  done: number;
  total: number;
}

/** Per-program usage tree (procs_sample). Only sampled while a usage panel is open. */
export interface UsageNode {
  id: string;
  label: string;
  kind: "containers" | "container" | "services" | "service" | "user" | "app" | "kernel" | "other" | "process";
  cpu_percent: number; // share of the whole machine
  mem_bytes: number; // RSS
  procs: number;
  pid: number | null;
  children: UsageNode[];
}
export interface ProcUsage {
  cpu_ready: boolean; // false on the first sample after (re)starting: CPU needs two samples
  total_procs: number;
  groups: UsageNode[];
}

export const api = {
  loadServers: () => invoke<ServerProfile[]>("servers_load"),
  saveServers: (servers: ServerProfile[]) => invoke<void>("servers_save", { servers }),

  /** Server-list sync with the VS Code extension (docs/SYNC.md). */
  syncStatus: () => invoke<{ linked: boolean; fileExists: boolean }>("sync_status"),
  /** Creates the sync file; returns the new code, formatted `ABCD-EFGH-…`. */
  syncLinkNew: () => invoke<string>("sync_link_new"),
  syncLinkExisting: (code: string) => invoke<void>("sync_link_existing", { code }),
  syncUnlink: () => invoke<void>("sync_unlink"),
  syncShowCode: () => invoke<string>("sync_show_code"),
  /** One sync round; a quiet no-op when not linked. `servers` is set when the local list changed. */
  syncNow: () => invoke<{ linked: boolean; changed: boolean; servers?: ServerProfile[]; error?: string }>("sync_now"),

  connect: (s: ServerProfile, auth: Auth) =>
    invoke<string>("ssh_connect", {
      serverId: s.id,
      opts: { host: s.host, port: s.port, user: s.user, auth },
      via: s.jumpVia ?? null,
    }),
  disconnect: (serverId: string) => invoke<void>("ssh_disconnect", { serverId }),
  answerHostKey: (id: number, accept: boolean) => invoke<void>("hostkey_answer", { id, accept }),

  /** With `persist`, the shell runs inside that tmux/screen session (attach or create). */
  /** `styled` starts ~/.nanotunnel/shell/start.sh instead of the plain login shell. */
  openTerminal: <T,>(serverId: string, cols: number, rows: number, onOutput: Channel<T>, persist?: string, styled?: boolean) =>
    invoke<number>("terminal_open", { serverId, cols, rows, onOutput, persist: persist ?? null, styled: styled ?? null }),
  writeTerminal: (id: number, data: string) => invoke<void>("terminal_write", { id, data }),
  resizeTerminal: (id: number, cols: number, rows: number) => invoke<void>("terminal_resize", { id, cols, rows }),
  closeTerminal: (id: number) => invoke<void>("terminal_close", { id }),
  /** Telnet / serial terminals: ids work with writeTerminal / resizeTerminal / closeTerminal. */
  openTelnet: <T,>(host: string, port: number, cols: number, rows: number, onOutput: Channel<T>, user?: string | null, password?: string | null) =>
    invoke<number>("telnet_open", { host, port, cols, rows, onOutput, user: user || null, password: password || null }),
  openSerial: <T,>(config: SerialConfig, onOutput: Channel<T>) => invoke<number>("serial_open", { config, onOutput }),
  serialPorts: () => invoke<{ path: string; label: string }[]>("serial_list_ports"),

  startMonitor: (serverId: string, mode: PollMode, onEvent: Channel<MonitorEvent>) =>
    invoke<void>("monitor_start", { serverId, mode, onEvent }),
  setMonitorMode: (serverId: string, mode: PollMode) => invoke<void>("monitor_mode", { serverId, mode }),
  stopMonitor: (serverId: string) => invoke<void>("monitor_stop", { serverId }),

  secretsAvailable: () => invoke<boolean>("secrets_available"),
  getSecret: (serverId: string) => invoke<string | null>("secret_get", { serverId }),
  setSecret: (serverId: string, secret: string) => invoke<void>("secret_set", { serverId, secret }),
  deleteSecret: (serverId: string) => invoke<void>("secret_delete", { serverId }),

  listDir: (serverId: string, path: string) => invoke<Listing>("files_list", { serverId, path }),
  dirCheck: (serverId: string, path: string) => invoke<boolean>("files_is_dir", { serverId, path }),
  mkdir: (serverId: string, dir: string, name: string) => invoke<string>("files_mkdir", { serverId, dir, name }),
  rename: (serverId: string, path: string, newName: string) => invoke<string>("files_rename", { serverId, path, newName }),
  remove: (serverId: string, path: string) => invoke<void>("files_remove", { serverId, path }),
  /** `realPath` = the file with symlinks resolved; pass it back to writeText. */
  readText: (serverId: string, path: string) => invoke<{ content: string; realPath: string }>("files_read_text", { serverId, path }),
  writeText: (serverId: string, path: string, content: string, realPath?: string) =>
    invoke<void>("files_write_text", { serverId, path, content, realPath: realPath ?? null }),
  /** `transferId`: lets `cancelTransfer(id)` stop it (the partial file is removed). */
  download: (serverId: string, remote: string, local: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<number>("files_download", { serverId, remote, local, onProgress, transferId: transferId ?? null }),
  upload: (serverId: string, local: string, remoteDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<string>("files_upload", { serverId, local, remoteDir, onProgress, transferId: transferId ?? null }),
  /** Stops a transfer started with that `transferId` (SFTP or FTP); it then fails with "cancelled". */
  cancelTransfer: (transferId: number) => invoke<void>("files_cancel", { transferId }),
  /** SFTP setstat (no exec). `mode` octal like "644"; scope "this" or recursive "all" / "files" / "dirs". */
  chmod: (serverId: string, path: string, mode: string, scope: ChmodScope, onProgress: Channel<Progress>) =>
    invoke<BulkReport>("files_chmod", { serverId, path, mode, scope, onProgress }),
  /** Recursive: folders with everything inside; links are removed, never followed. Progress counts entries. */
  removeMany: (serverId: string, paths: string[], onProgress: Channel<Progress>) =>
    invoke<BulkReport>("files_remove_many", { serverId, paths, onProgress }),
  moveMany: (serverId: string, paths: string[], destDir: string) => invoke<BulkReport>("files_move_many", { serverId, paths, destDir }),
  /** Into the local folder `localDir`, folders recursively; never overwrites. Progress in bytes. */
  downloadMany: (serverId: string, paths: string[], localDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<BulkReport>("files_download_many", { serverId, paths, localDir, onProgress, transferId: transferId ?? null }),
  /** Extract an archive on the server into folder `dest` (single .gz/.bz2/.xz/.zst: to file `dest`).
   *  "exists" when `dest` is already there and `overwrite` is false. SSH only. */
  extract: (serverId: string, archive: string, dest: string, overwrite: boolean) =>
    invoke<{ status: "done" | "exists"; dest: string }>("files_extract", { serverId, archive, dest, overwrite }),
  /** Local files and folders (recursively) into `remoteDir`; never overwrites files, merges into an
   *  existing folder. Links inside folders are skipped. Progress in bytes, total 0 while scanning. */
  uploadMany: (serverId: string, locals: string[], remoteDir: string, onProgress: Channel<Progress>, transferId?: number) =>
    invoke<BulkReport>("files_upload_many", { serverId, locals, remoteDir, onProgress, transferId: transferId ?? null }),

  startTunnel: (serverId: string, spec: TunnelSpec) => invoke<TunnelEntry>("tunnel_start", { serverId, spec }),
  stopTunnel: (id: number) => invoke<void>("tunnel_stop", { id }),
  /** The system RDP client nanoTunnel would start (none found: `name` null, `hint` says what to install). */
  rdpClient: () => invoke<{ name: string | null; needsPassword: boolean; hint: string }>("rdp_client"),
  /** Remote Desktop in the system client, through the connected SSH server `via` if given (tunnel). */
  rdpOpen: (s: { id: string; name: string; host: string; port: number; user: string; jumpVia?: string | null }, password: string | null) =>
    invoke<{ address: string; client: string | null; tunnelId: number | null }>("rdp_open", {
      profileId: s.id, name: s.name, host: s.host, port: s.port, user: s.user, via: s.jumpVia ?? null, password,
    }),
  /** Simple browser: tunnel to `target` (e.g. "3000", "localhost:8080/admin") from the server and open a
   *  window on it (desktop). `window` false on Android: open `url` in the system browser. Closing stops the tunnel. */
  browserOpen: (serverId: string, serverName: string, target: string) =>
    invoke<{ url: string; tunnelId: number; window: boolean }>("browser_open", { serverId, serverName, target }),
  listTunnels: (serverId: string) => invoke<TunnelEntry[]>("tunnel_list", { serverId }),

  /** One exec, on demand: which of tmux/screen exists and its sessions. */
  persistList: (serverId: string) => invoke<PersistInfo>("persist_list", { serverId }),
  persistKill: (serverId: string, name: string) => invoke<void>("persist_kill", { serverId, name }),
  persistRename: (serverId: string, name: string, newName: string) => invoke<void>("persist_rename", { serverId, name, newName }),
  /** One exec, only on a user action: the session's screen as plain text (last `lines`), no attach. */
  persistPeek: (serverId: string, name: string, lines?: number) => invoke<string>("persist_peek", { serverId, name, lines: lines ?? null }),

  /** ~/.nanotunnel on the server: everything nanoTunnel ever places there, removable in one go. */
  nthomeStatus: (serverId: string) => invoke<NtHomeStatus>("nthome_status", { serverId }),
  nthomeInstall: (serverId: string, components: ("keeper" | "shell")[], config: ShellConfig | null, onProgress: Channel<InstallProgress>) =>
    invoke<NtHomeStatus>("nthome_install", { serverId, components, config, onProgress }),
  nthomeConfigure: (serverId: string, config: ShellConfig) => invoke<void>("nthome_configure", { serverId, config }),
  nthomeRemove: (serverId: string) => invoke<void>("nthome_remove", { serverId }),
  nthomeThemes: () => invoke<string[]>("nthome_themes"),

  /** Starts the server-side /proc reader on first use (one persistent bash, builtins only). */
  procsSample: (serverId: string) => invoke<ProcUsage>("procs_sample", { serverId }),
  /** Ends that reader. Called whenever no usage panel is visible. */
  procsStop: (serverId: string) => invoke<void>("procs_stop", { serverId }),

  importSshConfig: () => invoke<ImportedHost[]>("ssh_config_import"),

  /** Writes text to a local file (path from the save dialog). Used by terminal "Save output…". */
  localWriteText: (path: string, content: string) => invoke<void>("local_write_text", { path, content }),
};

/** Password or key passphrase, depending on the profile's auth method. */
export function authFor(s: ServerProfile, secret: string): Auth {
  return s.keyPath
    ? { kind: "key_file", path: s.keyPath, passphrase: secret || null }
    : { kind: "password", password: secret };
}

export function errorText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
