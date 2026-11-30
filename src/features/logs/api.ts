import { invoke, Channel } from "@tauri-apps/api/core";

export type LogGroup = "system" | "web" | "databases" | "apps" | "custom";

export interface LogSource {
  path: string;
  name: string;
  base: string;
  size: number;
  mtime: number | null;
  group: LogGroup;
  rotated: boolean;
  compressed: boolean;
}

export interface Discovery {
  sources: LogSource[];
  journal: boolean;
  denied: string[];
  truncated: boolean;
}

export interface TailResult {
  lines: string[];
  size: number;
  mtime: number | null;
  capped: boolean;
}

export type FollowEvent =
  | { kind: "lines"; lines: string[] }
  | { kind: "rotated" }
  | { kind: "skipped"; bytes: number }
  | { kind: "error"; message: string; permission: boolean }
  | { kind: "ended" };

export interface JournalFilter {
  unit?: string | null;
  priority?: string | null;
}

export interface JournalView {
  lines: string[];
  warning: string | null;
  permission: boolean;
}

export interface DownloadResult {
  bytes: number;
  truncated: boolean;
}

function channel(on: (e: FollowEvent) => void): Channel<FollowEvent> {
  const ch = new Channel<FollowEvent>();
  ch.onmessage = on;
  return ch;
}

export const logsApi = {
  discover: (serverId: string) => invoke<Discovery>("logs_discover", { serverId }),
  stat: (serverId: string, path: string) => invoke<LogSource>("logs_stat", { serverId, path }),
  tail: (serverId: string, path: string, lines: number) => invoke<TailResult>("logs_tail", { serverId, path, lines }),
  follow: (serverId: string, path: string, from: number, on: (e: FollowEvent) => void) =>
    invoke<number>("logs_follow", { serverId, path, from, onEvent: channel(on) }),
  journalUnits: (serverId: string) => invoke<string[]>("logs_journal_units", { serverId }),
  journalView: (serverId: string, filter: JournalFilter, lines: number) =>
    invoke<JournalView>("logs_journal_view", { serverId, filter, lines }),
  journalFollow: (serverId: string, filter: JournalFilter, on: (e: FollowEvent) => void) =>
    invoke<number>("logs_journal_follow", { serverId, filter, onEvent: channel(on) }),
  stop: (id: number) => invoke<void>("logs_stream_stop", { id }),
  download: (serverId: string, path: string, local: string) =>
    invoke<DownloadResult>("logs_download", { serverId, path, local }),
};

export const PERMISSION_HINT = "sudo usermod -aG adm,systemd-journal $USER";

export function errText(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
}
