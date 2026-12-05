// Server list formats shared with the desktop app (src-tauri/src/serverio.rs, backup.rs):
// the plain JSON export, bare JSON arrays, CSV, and the JSON inside an .ntbackup.
// Pure module (no vscode import).
import * as crypto from "node:crypto";
import type { AuthMethod, ServerProfile, TunnelSpec } from "../core/types";

export const PLAIN_FORMAT = "nanotunnel-servers";
export const MAX_FILE = 8 * 1024 * 1024;

/** The desktop's ServerProfile as serialized (serde camelCase). */
export interface DesktopServer {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  keyPath?: string | null;
  group?: string | null;
  useAgent?: boolean;
  jumpVia?: string | null;
  tunnels?: DesktopTunnel[];
  styledShell?: boolean;
  protocol?: string;
  [extra: string]: unknown;
}

export interface DesktopTunnel {
  kind?: "local" | "remote" | "dynamic";
  bindHost?: string;
  localPort: number;
  remoteHost?: string;
  remotePort?: number;
  autoStart?: boolean;
}

/** What is inside an .ntbackup (backup.rs `Contents`). */
export interface BackupContents {
  app: string;
  created: number;
  servers: DesktopServer[];
  /** server id -> saved password (password auth) or key passphrase. */
  secrets: Record<string, string>;
}

export function newId(): string {
  return crypto.randomUUID();
}

/** Same host (case-insensitive), port and user: the desktop's duplicate rule. */
export function sameEndpoint(a: Pick<ServerProfile, "host" | "port" | "user">, b: Pick<ServerProfile, "host" | "port" | "user">): boolean {
  return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.user === b.user;
}

function authOf(keyPath: string | undefined, useAgent: boolean): AuthMethod {
  return useAgent ? "agent" : keyPath ? "key" : "password";
}

function tunnelsFromDesktop(t: unknown): TunnelSpec[] | undefined {
  if (!Array.isArray(t)) return undefined;
  const out: TunnelSpec[] = [];
  for (const x of t as Partial<DesktopTunnel>[]) {
    if (!x || typeof x !== "object" || typeof x.localPort !== "number") continue;
    const kind = x.kind === "remote" || x.kind === "dynamic" ? x.kind : "local";
    out.push({
      id: newId(),
      kind,
      bindHost: typeof x.bindHost === "string" && x.bindHost ? x.bindHost : "127.0.0.1",
      bindPort: x.localPort,
      ...(kind !== "dynamic" ? { targetHost: typeof x.remoteHost === "string" ? x.remoteHost : "", targetPort: typeof x.remotePort === "number" ? x.remotePort : 0 } : {}),
      ...(x.autoStart ? { autoStart: true } : {}),
    });
  }
  return out.length ? out : undefined;
}

function tunnelsToDesktop(t: TunnelSpec[] | undefined): DesktopTunnel[] {
  return (t ?? []).map((x) => ({
    kind: x.kind,
    bindHost: x.bindHost || "127.0.0.1",
    localPort: x.bindPort,
    remoteHost: x.targetHost ?? "",
    remotePort: x.targetPort ?? 0,
    autoStart: !!x.autoStart,
  }));
}

/** Desktop profile -> extension profile (same id). Non-SSH servers (serial, telnet, FTP) give undefined. */
export function fromDesktop(d: DesktopServer): ServerProfile | undefined {
  if (d.protocol && d.protocol !== "ssh") return undefined;
  const keyPath = typeof d.keyPath === "string" && d.keyPath ? d.keyPath : undefined;
  const p: ServerProfile = {
    id: d.id,
    name: d.name,
    host: d.host,
    port: d.port,
    user: d.user,
    auth: authOf(keyPath, !!d.useAgent),
  };
  if (keyPath) p.keyRef = { path: keyPath };
  if (d.group) p.group = d.group;
  if (d.jumpVia) p.jumpVia = d.jumpVia;
  const t = tunnelsFromDesktop(d.tunnels);
  if (t) p.tunnels = t;
  return p;
}

/** Extension profile -> desktop profile. Vault keys have no desktop equivalent (keyPath stays empty). */
export function toDesktop(s: ServerProfile): DesktopServer {
  return {
    id: s.id,
    name: s.name,
    host: s.host,
    port: s.port,
    user: s.user,
    keyPath: s.auth === "key" && s.keyRef?.path ? s.keyRef.path : null,
    group: s.group ?? null,
    useAgent: s.auth === "agent",
    jumpVia: s.jumpVia ?? null,
    tunnels: tunnelsToDesktop(s.tunnels),
    styledShell: false,
    protocol: "ssh",
  };
}

// ------------------------------------------------------------------ plain import

function parsePort(what: string, v: string | undefined): number {
  const t = (v ?? "").trim();
  if (!t) return 22;
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!(n >= 1 && n <= 65535)) throw new Error(`${what}: bad port ${JSON.stringify(t)}`);
  return n;
}

function build(what: string, name: string | undefined, host: string | undefined, port: string | undefined, user: string | undefined): ServerProfile {
  if (!host) throw new Error(`${what}: no host`);
  const p = parsePort(what, port);
  if (!user) throw new Error(`${what}: no user`);
  return { id: newId(), name: name ?? host, host, port: p, user, auth: "password" };
}

function finish(p: ServerProfile, keyPath: string | undefined, group: string | undefined, useAgent: boolean): ServerProfile {
  if (keyPath) p.keyRef = { path: keyPath };
  if (group) p.group = group;
  p.auth = authOf(keyPath, useAgent);
  return p;
}

export interface ParsedList {
  servers: ServerProfile[];
  /** Entries that are not SSH servers (desktop serial/telnet/FTP), not imported. */
  skipped: number;
}

/** JSON (plain export or bare array) or CSV, told apart by the first character. Fresh ids. */
export function parseServers(text: string): ParsedList {
  const t = text.replace(/^﻿/, "").trimStart();
  const r = t.startsWith("{") || t.startsWith("[") ? parseJson(t) : { servers: parseCsv(t), skipped: 0 };
  if (!r.servers.length) throw new Error(r.skipped ? "the file has no SSH servers" : "no servers found in the file");
  return r;
}

function parseJson(text: string): ParsedList {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  let items: unknown[];
  if (Array.isArray(v)) items = v;
  else if (v && typeof v === "object") {
    const s = (v as Record<string, unknown>).servers;
    if (!Array.isArray(s)) throw new Error('JSON object without a "servers" list');
    items = s;
  } else throw new Error("expected a JSON list of servers");
  const out: ServerProfile[] = [];
  const ids = new Map<string, string>();
  const jumps: (string | undefined)[] = [];
  let skipped = 0;
  items.forEach((it, i) => {
    if (!it || typeof it !== "object" || Array.isArray(it)) throw new Error(`server ${i + 1}: not an object`);
    const o = it as Record<string, unknown>;
    if (typeof o.protocol === "string" && o.protocol !== "ssh") {
      skipped++;
      return;
    }
    const s = (...keys: string[]) => {
      for (const k of keys) {
        const x = o[k];
        if (typeof x === "string" && x.trim()) return x.trim();
      }
      return undefined;
    };
    let port: string | undefined;
    if (o.port === undefined || o.port === null) port = undefined;
    else if (typeof o.port === "number") port = String(o.port);
    else if (typeof o.port === "string") port = o.port;
    else throw new Error(`server ${i + 1}: bad port`);
    const p = build(`server ${i + 1}`, s("name"), s("host", "hostname", "hostName"), port, s("user", "username"));
    finish(p, s("keyPath", "key_path", "identityFile"), s("group"), o.useAgent === true);
    const t = tunnelsFromDesktop(o.tunnels);
    if (t) p.tunnels = t;
    const old = s("id");
    if (old) ids.set(old, p.id);
    jumps.push(s("jumpVia"));
    out.push(p);
  });
  out.forEach((p, i) => {
    const j = jumps[i];
    const mapped = j ? ids.get(j) : undefined;
    if (mapped) p.jumpVia = mapped;
  });
  return { servers: out, skipped };
}

/** RFC 4180 records: quoted fields with "" escapes and line breaks, CRLF or LF. */
export function csvRecords(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else {
        if (c === "\n") line++;
        field += c;
      }
      continue;
    }
    if (c === '"' && field.trim() === "") {
      field = "";
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      /* CRLF: handled at \n */
    } else if (c === "\n" || c === "\r") {
      line++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else field += c;
  }
  if (quoted) throw new Error(`CSV: a quoted field is not closed (line ${line})`);
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

function parseCsv(text: string): ServerProfile[] {
  const rows = csvRecords(text);
  if (!rows.length) return [];
  const [head, ...body] = rows;
  const col = (...names: string[]) => {
    const i = head.findIndex((h) => names.includes(h.trim().toLowerCase().replace(/[_ ]/g, "")));
    return i < 0 ? undefined : i;
  };
  const [name, host, port, user] = [col("name"), col("host", "hostname"), col("port"), col("user", "username")];
  const [key, group] = [col("keypath", "identityfile"), col("group")];
  if (host === undefined || user === undefined) {
    throw new Error("CSV: the first row must be a header with at least host and user (name,host,port,user)");
  }
  return body.map((r, i) => {
    const get = (c: number | undefined) => {
      const v = c === undefined ? undefined : r[c]?.trim();
      return v ? v : undefined;
    };
    const p = build(`CSV row ${i + 2}`, get(name), get(host), get(port), get(user));
    return finish(p, get(key), get(group), false);
  });
}

// ------------------------------------------------------------------ plain export

/** The desktop's plain export (no secrets). */
export function exportJson(list: ServerProfile[], now = Date.now()): string {
  const doc = { format: PLAIN_FORMAT, version: 1, exported: Math.floor(now / 1000), servers: list.map(toDesktop) };
  return JSON.stringify(doc, null, 2);
}

function csvField(v: string): string {
  return /[",\r\n]/.test(v) || v !== v.trim() ? `"${v.replace(/"/g, '""')}"` : v;
}

/** CSV with the desktop's import header: name,host,port,user,keyPath,group. */
export function exportCsv(list: ServerProfile[]): string {
  const lines = ["name,host,port,user,keyPath,group"];
  for (const s of list) {
    const key = s.auth === "key" ? (s.keyRef?.path ?? "") : "";
    lines.push([s.name, s.host, String(s.port), s.user, key, s.group ?? ""].map(csvField).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

// ------------------------------------------------------------------ backups

export function parseBackupJson(plain: Buffer): BackupContents {
  let v: unknown;
  try {
    v = JSON.parse(plain.toString("utf8"));
  } catch (e) {
    throw new Error(`the backup file is damaged (${e instanceof Error ? e.message : String(e)})`);
  }
  const o = v as Partial<BackupContents> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.servers)) throw new Error("the backup file is damaged (no server list)");
  for (const [i, s] of o.servers.entries()) {
    if (!s || typeof s.id !== "string" || typeof s.name !== "string" || typeof s.host !== "string" || typeof s.user !== "string" || typeof s.port !== "number") {
      throw new Error(`the backup file is damaged (server ${i + 1})`);
    }
  }
  const secrets: Record<string, string> = {};
  if (o.secrets && typeof o.secrets === "object") {
    for (const [k, val] of Object.entries(o.secrets)) if (typeof val === "string") secrets[k] = val;
  }
  return { app: typeof o.app === "string" ? o.app : "", created: typeof o.created === "number" ? o.created : 0, servers: o.servers, secrets };
}

/** JSON for an .ntbackup, as the desktop writes it. Passwords only when `secrets` is given. */
export function buildBackupJson(list: ServerProfile[], secrets: Record<string, string>, now = Date.now()): Buffer {
  const c: BackupContents = { app: "nanoTunnel", created: Math.floor(now / 1000), servers: list.map(toDesktop), secrets };
  return Buffer.from(JSON.stringify(c), "utf8");
}

export type MergeMode = "skip" | "overwrite" | "replace";

export interface MergeResult {
  servers: ServerProfile[];
  /** incoming id -> id in the merged list, for the servers whose profile now comes from the import. */
  taken: Map<string, string>;
  /** Ids of current servers no longer in the list (replace mode). */
  removed: string[];
}

/**
 * Like the desktop's merge (by id), plus its duplicate rule: an incoming server with the same
 * host+port+user as an existing one counts as that server (skip keeps it, overwrite updates it
 * in place, keeping the existing id so pins, secrets and references stay valid).
 * jumpVia of taken servers is remapped to the merged ids.
 */
export function mergeServers(current: ServerProfile[], incoming: ServerProfile[], mode: MergeMode): MergeResult {
  if (mode === "replace") {
    const ids = new Set(incoming.map((s) => s.id));
    return {
      servers: incoming.map((s) => ({ ...s })),
      taken: new Map(incoming.map((s) => [s.id, s.id])),
      removed: current.filter((c) => !ids.has(c.id)).map((c) => c.id),
    };
  }
  const out = current.map((s) => ({ ...s }));
  const idMap = new Map<string, string>();
  const taken = new Map<string, string>();
  for (const s of incoming) {
    const i = out.findIndex((c) => c.id === s.id) >= 0 ? out.findIndex((c) => c.id === s.id) : out.findIndex((c) => sameEndpoint(c, s));
    if (i < 0) {
      out.push({ ...s });
      idMap.set(s.id, s.id);
      taken.set(s.id, s.id);
    } else {
      idMap.set(s.id, out[i].id);
      if (mode === "overwrite") {
        out[i] = { ...s, id: out[i].id };
        taken.set(s.id, out[i].id);
      }
    }
  }
  const takenIds = new Set(taken.values());
  for (const s of out) {
    if (!takenIds.has(s.id) || !s.jumpVia) continue;
    const j = idMap.get(s.jumpVia) ?? (out.some((c) => c.id === s.jumpVia) ? s.jumpVia : undefined);
    if (j && j !== s.id) s.jumpVia = j;
    else delete s.jumpVia;
  }
  return { servers: out, taken, removed: [] };
}
