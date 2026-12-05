// OpenSSH client config: parse the user's ~/.ssh/config for import, export Host blocks like the
// desktop app, and generate the Remote-SSH hand-off config + known_hosts.
// Pure module (no vscode import).
import type { ServerProfile } from "../core/types";

// ------------------------------------------------------------------ parsing

interface Block {
  /** null: options before the first Host line (apply to every host). */
  patterns: string[] | null;
  /** `Match` blocks cannot be evaluated offline; their options are ignored. */
  match: boolean;
  options: { key: string; args: string[] }[];
}

/** Splits an option line into words, honouring double/single quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  let has = false;
  for (const c of s) {
    if (q) {
      if (c === q) q = null;
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

export interface ParseOptions {
  /** Contents of the files an `Include` pattern names (relative to ~/.ssh), for recursion. */
  readInclude?: (pattern: string) => string[];
}

function parseBlocks(text: string, opts: ParseOptions, depth: number, blocks: Block[]): void {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z][A-Za-z0-9]*)\s*(?:=\s*|\s+)(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const args = splitArgs(m[2]);
    if (key === "host") blocks.push({ patterns: args, match: false, options: [] });
    else if (key === "match") blocks.push({ patterns: [], match: true, options: [] });
    else if (key === "include") {
      if (depth >= 8 || !opts.readInclude) continue;
      for (const pat of args) for (const t of opts.readInclude(pat)) parseBlocks(t, opts, depth + 1, blocks);
    } else {
      if (!blocks.length) blocks.push({ patterns: null, match: false, options: [] });
      blocks[blocks.length - 1].options.push({ key, args });
    }
  }
}

function globToRe(p: string): RegExp {
  const esc = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

/** OpenSSH Host pattern list: any positive match and no negated match. */
export function hostMatches(patterns: string[], alias: string): boolean {
  let hit = false;
  for (const p of patterns.flatMap((x) => x.split(",")).filter(Boolean)) {
    if (p.startsWith("!")) {
      if (globToRe(p.slice(1)).test(alias)) return false;
    } else if (globToRe(p).test(alias)) hit = true;
  }
  return hit;
}

export interface ImportedHost {
  alias: string;
  hostName: string;
  port: number;
  user?: string;
  identityFile?: string;
  proxyJump?: string;
}

const isPattern = (a: string) => /[*?!]/.test(a);

/**
 * Concrete hosts of a config (first non-wildcard alias of each Host line), each resolved the
 * way ssh does: every matching block in order, first value wins. Wildcard-only blocks are not
 * imported but their defaults apply (e.g. `Host *` / `User admin`).
 */
export function parseSshConfig(text: string, opts: ParseOptions = {}): ImportedHost[] {
  const blocks: Block[] = [];
  parseBlocks(text, opts, 0, blocks);
  const seen = new Set<string>();
  const out: ImportedHost[] = [];
  for (const b of blocks) {
    if (!b.patterns || b.match) continue;
    const alias = b.patterns.flatMap((x) => x.split(",")).find((a) => a && !isPattern(a));
    if (!alias || seen.has(alias.toLowerCase())) continue;
    seen.add(alias.toLowerCase());
    const v: Record<string, string> = {};
    for (const blk of blocks) {
      if (blk.match) continue;
      if (blk.patterns && !hostMatches(blk.patterns, alias)) continue;
      for (const o of blk.options) if (!(o.key in v) && o.args.length) v[o.key] = o.args.join(" ");
    }
    const port = v.port && /^\d+$/.test(v.port) ? Number(v.port) : 22;
    const hostName = (v.hostname ?? alias).replace(/%h/g, alias).replace(/%%/g, "%");
    out.push({
      alias,
      hostName,
      port: port >= 1 && port <= 65535 ? port : 22,
      ...(v.user ? { user: v.user } : {}),
      ...(v.identityfile && v.identityfile.toLowerCase() !== "none" ? { identityFile: v.identityfile } : {}),
      ...(v.proxyjump && v.proxyjump.toLowerCase() !== "none" ? { proxyJump: v.proxyjump } : {}),
    });
  }
  return out;
}

/** ~ and the %d %h %r %u %% tokens of IdentityFile. */
export function expandPath(p: string, home: string, host: string, user: string, localUser: string): string {
  let s = p.startsWith("~/") || p === "~" ? home + p.slice(1) : p;
  s = s.replace(/%(.)/g, (m, c: string) => ({ d: home, h: host, r: user, u: localUser, "%": "%" })[c] ?? m);
  return s;
}

// ------------------------------------------------------------------ export (desktop style)

/** A `Host` alias per server: the name with spaces and pattern characters replaced, unique. */
export function exportAliases(list: ServerProfile[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const s of list) {
    // eslint-disable-next-line no-control-regex
    let base = [...s.name.trim()].map((c) => (/\s/.test(c) || `*?!,#"'=\\`.includes(c) || /[\x00-\x1f\x7f]/.test(c) ? "-" : c)).join("");
    if (!base.replace(/^-+|-+$/g, "")) base = s.host;
    let alias = base;
    for (let n = 2; used.has(alias.toLowerCase()); n++) alias = `${base}-${n}`;
    used.add(alias.toLowerCase());
    out.set(s.id, alias);
  }
  return out;
}

function quoteWs(v: string): string {
  return /\s/.test(v) ? `"${v.replace(/"/g, "")}"` : v;
}

/** `~/.ssh/config` Host blocks for the list (same output as the desktop's export). */
export function exportSshConfig(list: ServerProfile[]): string {
  const names = exportAliases(list);
  let out = "# Exported from nanoTunnel. Paste into ~/.ssh/config.\n";
  for (const s of list) {
    out += "\n";
    if (s.group) out += `# group: ${s.group.replace(/[\r\n]/g, " ")}\n`;
    out += `Host ${names.get(s.id)}\n    HostName ${s.host}\n    Port ${s.port}\n    User ${quoteWs(s.user)}\n`;
    if (s.auth === "key" && s.keyRef?.path) out += `    IdentityFile ${quoteWs(s.keyRef.path)}\n`;
    const j = s.jumpVia ? names.get(s.jumpVia) : undefined;
    if (j) out += `    ProxyJump ${j}\n`;
  }
  return out;
}

// ------------------------------------------------------------------ hand-off config

/** Host/user/alias values: no whitespace, quotes or control characters (no config injection). */
export function assertToken(v: string, what: string): string {
  // eslint-disable-next-line no-control-regex
  if (!v || /[\s"'\\#\x00-\x1f\x7f]/.test(v)) throw new Error(`${what} ${JSON.stringify(v)} cannot be used in an ssh config`);
  return v;
}

/** A path for an ssh config value: forward slashes (Windows too), double-quoted. */
export function configPath(p: string): string {
  // eslint-disable-next-line no-control-regex
  if (/["\x00-\x1f\x7f]/.test(p)) throw new Error(`path ${JSON.stringify(p)} cannot be used in an ssh config`);
  return `"${p.replace(/\\/g, "/")}"`;
}

/** Alias used for a server in the hand-off config: nanotunnel-<first 8 id chars>. */
export function handoffAlias(id: string): string {
  const short = id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toLowerCase() || "server";
  return `nanotunnel-${short}`;
}

export interface HandoffHost {
  alias: string;
  host: string;
  port: number;
  user: string;
  /** Alias of the jump host's block (included in the same file). */
  jumpAlias?: string;
  /** Vault key: our agent socket/pipe, plus the public key file that selects the key. */
  identityAgent?: string;
  identityFile?: string;
  identitiesOnly: boolean;
  knownHostsFile: string;
  comment?: string;
}

export function handoffBlock(h: HandoffHost): string {
  const lines = [`Host ${assertToken(h.alias, "alias")}`];
  if (h.comment) lines.unshift(`# ${h.comment.replace(/[\r\n]/g, " ")}`);
  lines.push(`    HostName ${assertToken(h.host, "host")}`);
  lines.push(`    Port ${h.port | 0}`);
  lines.push(`    User ${assertToken(h.user, "user")}`);
  if (h.jumpAlias) lines.push(`    ProxyJump ${assertToken(h.jumpAlias, "alias")}`);
  if (h.identityAgent) lines.push(`    IdentityAgent ${configPath(h.identityAgent)}`);
  if (h.identityFile) lines.push(`    IdentityFile ${configPath(h.identityFile)}`);
  if (h.identitiesOnly) lines.push("    IdentitiesOnly yes");
  lines.push(`    UserKnownHostsFile ${configPath(h.knownHostsFile)}`);
  lines.push("    GlobalKnownHostsFile none");
  lines.push("    StrictHostKeyChecking yes");
  lines.push("    UpdateHostKeys no");
  lines.push("    CheckHostIP no");
  return lines.join("\n") + "\n";
}

/** known_hosts host field: `host` on port 22, `[host]:port` otherwise. */
export function knownHostsName(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

export function knownHostsLines(entries: { host: string; port: number; type: string; key: string }[]): string {
  return entries
    .map((e) => {
      assertToken(e.host, "host");
      if (!/^[A-Za-z0-9@._-]+$/.test(e.type) || !/^[A-Za-z0-9+/=]+$/.test(e.key)) throw new Error("bad pinned host key");
      return `${knownHostsName(e.host, e.port)} ${e.type} ${e.key}\n`;
    })
    .join("");
}

/**
 * The file Remote-SSH reads (remote.SSH.configFile, or Included from ~/.ssh/config):
 * our per-window host files first, then, in configFile mode, the user's own config so
 * their hosts keep working (`Match all` makes the Include unconditional).
 */
export function mainConfig(hostsGlob: string, userConfig?: string): string {
  let s = "# Generated by nanoTunnel (Remote-SSH hand-off). Rewritten automatically; do not edit.\n";
  s += "# Contains no secrets: vault keys are served by the nanoTunnel agent of the window that opened the host.\n";
  s += `Include ${configPath(hostsGlob)}\n`;
  if (userConfig) s += `\nMatch all\nInclude ${configPath(userConfig)}\n`;
  return s;
}
