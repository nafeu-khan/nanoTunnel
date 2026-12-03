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
}

export interface TunnelSpec {
  bindHost: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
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
  download: (serverId: string, remote: string, local: string, onProgress: Channel<Progress>) =>
    invoke<number>("files_download", { serverId, remote, local, onProgress }),
  upload: (serverId: string, local: string, remoteDir: string, onProgress: Channel<Progress>) =>
    invoke<string>("files_upload", { serverId, local, remoteDir, onProgress }),

  startTunnel: (serverId: string, spec: TunnelSpec) => invoke<TunnelEntry>("tunnel_start", { serverId, spec }),
  stopTunnel: (id: number) => invoke<void>("tunnel_stop", { id }),
  listTunnels: (serverId: string) => invoke<TunnelEntry[]>("tunnel_list", { serverId }),

  /** One exec, on demand: which of tmux/screen exists and its sessions. */
  persistList: (serverId: string) => invoke<PersistInfo>("persist_list", { serverId }),
  persistKill: (serverId: string, name: string) => invoke<void>("persist_kill", { serverId, name }),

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
