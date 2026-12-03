import type { LogGroup } from "./api";
import { getItemMigrated } from "../../storage";

export const fmtSize = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KiB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MiB` : `${(b / 1073741824).toFixed(2)} GiB`;

export function ago(mtime: number | null, now = Date.now() / 1000): string {
  if (mtime == null) return "";
  const d = Math.max(0, Math.round(now - mtime));
  if (d < 60) return `${d}s ago`;
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 86400 * 60) return `${Math.floor(d / 86400)}d ago`;
  return new Date(mtime * 1000).toISOString().slice(0, 10);
}

export const GROUPS: { id: LogGroup; label: string }[] = [
  { id: "system", label: "System" },
  { id: "web", label: "Web" },
  { id: "databases", label: "Databases" },
  { id: "apps", label: "Apps / Other" },
  { id: "custom", label: "Custom" },
];

/** Line type, used for both colouring and the type filter chips. */
export type Level = "err" | "warn" | "info" | "debug" | "other";
export const LEVELS: { id: Level; label: string }[] = [
  { id: "err", label: "Error" },
  { id: "warn", label: "Warning" },
  { id: "info", label: "Info" },
  { id: "debug", label: "Debug" },
  { id: "other", label: "Other" },
];

// Level words (lower-case) → type. Covers journald/syslog priority names
// (emerg alert crit err warning notice info debug) and common app spellings.
const WORDS: Record<string, Level> = {
  emerg: "err", emergency: "err", alert: "err", crit: "err", critical: "err", fatal: "err", panic: "err",
  severe: "err", err: "err", error: "err",
  warn: "warn", warning: "warn",
  notice: "info", info: "info", information: "info",
  debug: "debug", trace: "debug", verbose: "debug",
};
const WORD_ALT = Object.keys(WORDS).sort((a, b) => b.length - a.length).join("|");

// syslog / kmsg-style `<3>` PRI prefix (severity = PRI % 8).
const PRI = /^\s*<(\d{1,3})>/;
// JSON (`"level":"error"`, `"severity":"WARN"`, pino `"level":50`, journal JSON `"PRIORITY":"3"`) and logfmt `level=error`.
const KEYED = /["']?\b(level|lvl|severity|loglevel|log_level|levelname|priority)["']?\s*[:=]\s*["']?([A-Za-z]+|\d{1,2})\b/i;
// nginx `[error]`, apache `[core:error]` / `[proxy_fcgi:warn]`, `[WARN]`, `<info>`.
const BRACKET = new RegExp(`[[<](?:[\\w.-]+:)?(${WORD_ALT})[\\]>]`, "i");
// nginx/apache combined access format: `"GET /x HTTP/1.1" 502 157`
const HTTP = /"\s(\d{3})\s(?:\d+|-)(?:\s|$)/;
const TOKEN = new RegExp(`\\b(${WORD_ALT})\\b`, "gi");
// Lower-case words that still mean trouble when they appear mid-message.
const PROSE: Record<string, Level> = { error: "err", fatal: "err", critical: "err", panic: "err", warning: "warn" };

const syslogSev = (n: number): Level => (n % 8 <= 3 ? "err" : n % 8 === 4 ? "warn" : n % 8 <= 6 ? "info" : "debug");

/**
 * Classify one log line. Checked in order, first hit wins:
 *  1. syslog `<N>` prefix            2. keyed level (JSON / logfmt)
 *  3. bracketed level (nginx/apache) 4. HTTP status (5xx/4xx/2xx-3xx)
 *  5. first level word written UPPER (`ERROR`), as a `Capitalised:` label (`Warning:`),
 *     or in any case if it's the first word after the timestamp (zap `\tinfo\t`)
 *  6. lower-case error/fatal/critical/panic/warning anywhere in the text.
 */
export function levelOf(line: string): Level {
  const p = PRI.exec(line);
  if (p) return syslogSev(Number(p[1]));

  const k = KEYED.exec(line);
  if (k) {
    const v = k[2];
    if (/^\d+$/.test(v)) {
      const n = Number(v);
      // < 10: syslog priority; pino/bunyan: 10 trace, 20 debug, 30 info, 40 warn, 50 error, 60 fatal
      if (n < 10) return syslogSev(n);
      return n >= 50 ? "err" : n >= 40 ? "warn" : n >= 30 ? "info" : "debug";
    }
    const w = WORDS[v.toLowerCase()];
    if (w) return w;
  }

  const b = BRACKET.exec(line);
  if (b) return WORDS[b[1].toLowerCase()];

  const h = HTTP.exec(line);
  if (h) {
    const c = h[1][0];
    return c === "5" ? "err" : c === "4" ? "warn" : c === "2" || c === "3" ? "info" : "other";
  }

  // Index of the first word after the timestamp; a level there counts in any case.
  const [stamp, rest] = splitStamp(line);
  const fw = /[A-Za-z]/.exec(rest);
  const firstAt = fw ? stamp.length + fw.index : -1;
  let prose: Level | null = null;
  for (const m of line.matchAll(TOKEN)) {
    const t = m[1];
    const lower = t.toLowerCase();
    const at = m.index ?? -1;
    if (t === t.toUpperCase() || at === firstAt) return WORDS[lower];
    // `Error:` / `Warning:` – capitalised only counts as a label, not a sentence word.
    if (t[0] === t[0].toUpperCase() && line[at + t.length] === ":") return WORDS[lower];
    if (!prose && PROSE[lower]) prose = PROSE[lower];
  }
  return prose ?? "other";
}

/** Count lines per type. */
export function countLevels(levels: Iterable<Level>): Record<Level, number> {
  const c: Record<Level, number> = { err: 0, warn: 0, info: 0, debug: 0, other: 0 };
  for (const l of levels) c[l]++;
  return c;
}

// Chosen types ([] = all): per source for this session, plus the last choice globally (localStorage).
const LEVELS_KEY = "nanotunnel.logs.levels";
const LEGACY_LEVELS_KEY = "ops.logs.levels"; // older versions; migrated on first read
const sessionLevels = new Map<string, Level[]>();
const isLevel = (x: unknown): x is Level => LEVELS.some((l) => l.id === x);
export function loadLevels(sourceKey: string): Level[] {
  const s = sessionLevels.get(sourceKey);
  if (s) return s;
  try {
    const v = JSON.parse(getItemMigrated(LEVELS_KEY, LEGACY_LEVELS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter(isLevel) : [];
  } catch {
    return [];
  }
}
export function saveLevels(sourceKey: string, levels: Level[]) {
  sessionLevels.set(sourceKey, levels);
  try {
    localStorage.setItem(LEVELS_KEY, JSON.stringify(levels));
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}

// ISO (journal short-iso, most apps), syslog `Jan  2 15:04:05`, nginx `[02/Jan/2026:15:04:05 +0000]`.
const STAMP = /^(\d{4}-\d\d-\d\d[T ][\d:.,]+(?:Z|[+-]\d\d:?\d\d)?|[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d)/;
export function splitStamp(line: string): [string, string] {
  const m = STAMP.exec(line);
  return m ? [m[1], line.slice(m[1].length)] : ["", line];
}

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const customKey = (serverId: string) => `nanotunnel.logs.custom.${serverId}`;
const legacyCustomKey = (serverId: string) => `ops.logs.custom.${serverId}`; // older versions
export function loadCustom(serverId: string): string[] {
  try {
    const v = JSON.parse(getItemMigrated(customKey(serverId), legacyCustomKey(serverId)) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function saveCustom(serverId: string, paths: string[]) {
  try {
    localStorage.setItem(customKey(serverId), JSON.stringify(paths));
  } catch {
    /* storage unavailable: custom paths last for this session only */
  }
}
