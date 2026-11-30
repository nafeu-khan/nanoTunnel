import { invoke } from "@tauri-apps/api/core";
import type { ServerProfile } from "../../api";

export type AlertMode = "off" | "app" | "server" | "both";
export type RuleKey = "cpu" | "mem" | "swap" | "load" | "disk" | "down";

export interface Rule {
  enabled: boolean;
  threshold: number;
  /** Consecutive samples (app) / checks (server) over threshold before it fires. */
  count: number;
}
export type Rules = Record<RuleKey, Rule>;

export interface Channels {
  slackWebhook: string;
  telegramToken: string;
  telegramChatId: string;
  webhookUrl: string;
}

export interface GlobalSettings {
  defaultMode: AlertMode;
  channels: Channels;
  defaultRules: Partial<Rules>;
  cooldownMin: number;
}

export interface PerServer {
  /** null/undefined = follow the global default. */
  mode?: AlertMode | null;
  rules: Partial<Rules>;
  serverInterval?: number | null;
  installedHash?: string | null;
}

export interface HistoryEvent {
  id: string;
  /** Unix ms. */
  time: number;
  serverId: string;
  serverName: string;
  rule: string;
  label: string;
  value: number | null;
  threshold: number | null;
  status: "fired" | "recovered";
  source: "app" | "server";
  detail?: string | null;
}

export interface AlertsSettings {
  global: GlobalSettings;
  perServer: Record<string, PerServer>;
  history: HistoryEvent[];
}

/** Mirrors ssh_core::alerts::ServerAlertConfig. */
export interface ServerAlertConfig {
  serverName: string;
  channels: Channels;
  cpu: Rule;
  mem: Rule;
  swap: Rule;
  load: Rule;
  disk: Rule;
  intervalMin: number;
  cooldownMin: number;
}

export interface ServerEvent {
  time: number;
  status: string;
  rule: string;
  value: number | null;
  threshold: number | null;
  delivery: string;
}

export interface AlertStatus {
  crontab: boolean;
  cronLine: string | null;
  intervalMin: number | null;
  version: string | null;
  installed: boolean;
  outdated: boolean;
  lastRun: { time: number; values: Record<string, string> } | null;
  events: ServerEvent[];
}

export interface TestResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
}

export const RULE_KEYS: RuleKey[] = ["cpu", "mem", "swap", "load", "disk", "down"];

export const RULE_META: Record<RuleKey, { label: string; unit: string; max: number; step: number; server: boolean; hint: string }> = {
  cpu: { label: "CPU", unit: "%", max: 100, step: 1, server: true, hint: "Total CPU busy %" },
  mem: { label: "Memory", unit: "%", max: 100, step: 1, server: true, hint: "Used (total − available)" },
  swap: { label: "Swap", unit: "%", max: 100, step: 1, server: true, hint: "Swap used; skipped when there is no swap" },
  load: { label: "Load / core", unit: "", max: 1000, step: 0.1, server: true, hint: "1-min load average ÷ cores" },
  disk: { label: "Disk", unit: "%", max: 100, step: 1, server: true, hint: "Any mount. In app: sampled every 60 s, only while the Dashboard is open" },
  down: { label: "Unreachable", unit: "", max: 0, step: 1, server: false, hint: "Connection lost while connected (in-app only: a dead server can't report itself)" },
};

export const DEFAULT_RULES: Rules = {
  cpu: { enabled: true, threshold: 85, count: 3 },
  mem: { enabled: true, threshold: 90, count: 3 },
  swap: { enabled: true, threshold: 80, count: 3 },
  load: { enabled: true, threshold: 2, count: 3 },
  disk: { enabled: true, threshold: 85, count: 1 },
  down: { enabled: true, threshold: 0, count: 1 },
};

export const emptySettings = (): AlertsSettings => ({
  global: {
    defaultMode: "app",
    channels: { slackWebhook: "", telegramToken: "", telegramChatId: "", webhookUrl: "" },
    defaultRules: {},
    cooldownMin: 10,
  },
  perServer: {},
  history: [],
});

/** Fill in anything missing from an older / partial alerts.json. */
export function normalize(s: Partial<AlertsSettings> | null | undefined): AlertsSettings {
  const d = emptySettings();
  const g = { ...d.global, ...(s?.global ?? {}) } as GlobalSettings;
  g.channels = { ...d.global.channels, ...(s?.global?.channels ?? {}) };
  g.defaultRules = g.defaultRules ?? {};
  if (!["off", "app", "server", "both"].includes(g.defaultMode)) g.defaultMode = "app";
  const perServer: Record<string, PerServer> = {};
  for (const [k, v] of Object.entries(s?.perServer ?? {})) perServer[k] = { ...v, rules: v?.rules ?? {} };
  return { global: g, perServer, history: Array.isArray(s?.history) ? s!.history : [] };
}

export const alertsApi = {
  load: () => invoke<AlertsSettings>("alerts_load").then(normalize),
  save: (settings: AlertsSettings) => invoke<void>("alerts_save", { settings }),
  install: (serverId: string, config: ServerAlertConfig) =>
    invoke<AlertStatus>("alerts_server_install", { serverId, config }),
  uninstall: (serverId: string) => invoke<void>("alerts_server_uninstall", { serverId }),
  status: (serverId: string) => invoke<AlertStatus>("alerts_server_status", { serverId }),
  test: (serverId: string, config: ServerAlertConfig) => invoke<TestResult>("alerts_server_test", { serverId, config }),
};

// ------------------------------------------------------------------ helpers

export const modeHasApp = (m: AlertMode) => m === "app" || m === "both";
export const modeHasServer = (m: AlertMode) => m === "server" || m === "both";

export function effectiveMode(s: AlertsSettings, serverId: string): AlertMode {
  return s.perServer[serverId]?.mode ?? s.global.defaultMode;
}

export function defaultRules(s: AlertsSettings): Rules {
  const r = {} as Rules;
  for (const k of RULE_KEYS) r[k] = { ...DEFAULT_RULES[k], ...(s.global.defaultRules[k] ?? {}) };
  return r;
}

export function effectiveRules(s: AlertsSettings, serverId: string): Rules {
  const base = defaultRules(s);
  const o = s.perServer[serverId]?.rules ?? {};
  for (const k of RULE_KEYS) if (o[k]) base[k] = { ...base[k], ...o[k] };
  return base;
}

export function serverInterval(s: AlertsSettings, serverId: string): number {
  return s.perServer[serverId]?.serverInterval ?? 5;
}

export function buildServerConfig(s: AlertsSettings, server: ServerProfile): ServerAlertConfig {
  const r = effectiveRules(s, server.id);
  return {
    serverName: server.name || server.host,
    channels: s.global.channels,
    cpu: r.cpu,
    mem: r.mem,
    swap: r.swap,
    load: r.load,
    disk: r.disk,
    intervalMin: serverInterval(s, server.id),
    cooldownMin: s.global.cooldownMin,
  };
}

/** Short non-cryptographic fingerprint, to notice "settings changed since install". */
export function configHash(c: ServerAlertConfig): string {
  const str = JSON.stringify(c);
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export const hasChannel = (c: Channels) =>
  !!(c.slackWebhook.trim() || (c.telegramToken.trim() && c.telegramChatId.trim()) || c.webhookUrl.trim());

export function ruleLabel(rule: string): string {
  if (rule.startsWith("disk:")) return `Disk ${rule.slice(5)}`;
  return RULE_META[rule as RuleKey]?.label ?? rule;
}

export function fmtVal(rule: string, v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "–";
  const key = (rule.startsWith("disk") ? "disk" : rule) as RuleKey;
  if (key === "load") return v.toFixed(2);
  if (key === "down") return "";
  return `${v.toFixed(v >= 10 ? 0 : 1)}${RULE_META[key]?.unit ?? ""}`;
}
