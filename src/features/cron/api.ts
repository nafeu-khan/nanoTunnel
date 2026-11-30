import { invoke } from "@tauri-apps/api/core";

export interface CronJob {
  line: number;
  name: string | null;
  nameLine: number | null;
  schedule: string;
  command: string;
  paused: boolean;
  managed: boolean;
  description: string;
  nextRuns: number[];
  raw: string;
}
export interface EnvVar { name: string; value: string }
export interface InvalidLine { line: number; text: string; error: string }
export interface UserCrontab {
  user: string;
  now: number;
  offset: number;
  tz: string;
  tzOffset: string;
  text: string;
  hasCrontab: boolean;
  jobs: CronJob[];
  env: EnvVar[];
  invalid: InvalidLine[];
}
export interface SystemJob { source: string; user: string; schedule: string; command: string; description: string; nextRuns: number[] }
export interface RunParts { period: string; dir: string; scripts: string[] }
export interface SystemCron { jobs: SystemJob[]; runParts: RunParts[]; errors: string[] }
export interface CronOverview { user: UserCrontab; system: SystemCron }
export interface Preview { ok: boolean; error: string | null; description: string; nextRuns: number[] }
export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}
export interface Timer { next: string; left: string; last: string; passed: string; unit: string; activates: string }

export interface JobSpec { name: string | null; schedule: string; command: string; paused: boolean }
export type CronChange =
  | { kind: "add"; job: JobSpec }
  | { kind: "update"; line: number; job: JobSpec }
  | { kind: "delete"; line: number }
  | { kind: "duplicate"; line: number }
  | { kind: "setPaused"; lines: number[]; paused: boolean };

export const CHANGED_MSG = "Crontab changed on the server — reload";

export const cronApi = {
  load: (serverId: string) => invoke<CronOverview>("cron_load", { serverId }),
  save: (serverId: string, base: string, change: CronChange) => invoke<UserCrontab>("cron_save", { serverId, base, change }),
  preview: (expr: string, now: number, offset: number) => invoke<Preview>("cron_preview", { expr, now: Math.floor(now), offset }),
  run: (serverId: string, command: string, env: EnvVar[]) => invoke<RunResult>("cron_run", { serverId, command, env }),
  timers: (serverId: string) => invoke<Timer[]>("cron_timers", { serverId }),
};

/** Format a unix time in the server's UTC offset: "Fri 27 Nov 03:00". */
export function fmtServerTime(ts: number, offset: number, withYear = false): string {
  const d = new Date((ts + offset) * 1000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${mons[d.getUTCMonth()]}${withYear ? ` ${d.getUTCFullYear()}` : ""} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** "in 4m", "in 2h 5m", "in 3d". */
export function fmtIn(secs: number): string {
  if (secs < 60) return "in <1m";
  const m = Math.floor(secs / 60);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `in ${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `in ${Math.floor(h / 24)}d`;
}
