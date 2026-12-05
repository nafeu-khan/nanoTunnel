// Persistent shells, ported from crates/ssh-core/src/persist.rs (non-styled variant).
// Order: nanoTunnel's nt-keeper (~/.nanotunnel/bin/nt-keeper) -> the user's tmux -> screen.
// Never installs anything and never changes ~/.tmux.conf / ~/.screenrc / tmux global options.

export interface PersistSession {
  name: string;
  attached: number;
  windows?: number;
  created?: number;
  activity?: number;
}
export interface PersistInfo {
  /** "nanotunnel" | "tmux" | "screen" | undefined (none available). */
  tool?: string;
  sessions: PersistSession[];
}

export const NO_TOOL_MSG =
  "nanoTunnel: persistent shells need tmux or screen on this server (nanoTunnel never installs software). Install one, e.g. sudo apt install tmux";

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** 1..=48 chars of [A-Za-z0-9_.-], not starting with '-' or '.'. */
export function validName(name: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,47}$/.test(name);
}

const tmuxName = (n: string) => n.replace(/\./g, "_");
const tmuxTarget = (n: string) => shQuote(`=${tmuxName(n)}`);
const tmuxOptionTarget = (n: string) => shQuote(`=${tmuxName(n)}:`);
const keeperName = (n: string) => n.replace(/\./g, "_");
const KEEPER = 'k="$HOME/.nanotunnel/bin/nt-keeper"';

function screenFind(name: string): string {
  return (
    'id=$(screen -ls 2>/dev/null | while read -r f rest; do ' +
    'case "$f" in [0-9]*.?*) ;; *) continue ;; esac; ' +
    `[ "\${f#*.}" = ${shQuote(name)} ] || continue; ` +
    'case "$rest" in *[Dd]ead*) continue ;; esac; ' +
    'echo "$f"; break; done)'
  );
}

export function sh(script: string): string {
  return `sh -c ${shQuote(script)}`;
}

export function attachScript(name: string, cols: number, rows: number): string {
  const c = Math.min(10_000, Math.max(2, Math.floor(cols)));
  const r = Math.min(10_000, Math.max(2, Math.floor(rows)));
  const t = tmuxTarget(name);
  const kn = shQuote(keeperName(name));
  return (
    "unset TMUX STY\n" +
    `${KEEPER}\n` +
    'if [ -x "$k" ]; then\n' +
    `  exec "$k" attach ${kn} --cols ${c} --rows ${r}\n` +
    "fi\n" +
    "if command -v tmux >/dev/null 2>&1; then\n" +
    `  tmux has-session -t ${t} 2>/dev/null || tmux new-session -d -s ${shQuote(tmuxName(name))} -x ${c} -y ${r}\n` +
    `  tmux set-option -t ${tmuxOptionTarget(name)} mouse on >/dev/null 2>&1\n` +
    `  exec tmux attach-session -t ${t}\n` +
    "elif command -v screen >/dev/null 2>&1; then\n" +
    `  ${screenFind(name)}\n` +
    '  if [ -n "$id" ]; then exec screen -x "$id"; fi\n' +
    `  exec screen -S ${shQuote(name)}\n` +
    "else\n" +
    `  echo ${shQuote(NO_TOOL_MSG)} >&2\n` +
    "  exit 127\n" +
    "fi\n"
  );
}

/** The PTY exec command attaching to (or creating) session `name`. */
export function attachCommand(name: string, cols: number, rows: number): string {
  if (!validName(name)) throw new Error(`invalid session name: ${name}`);
  return sh(attachScript(name, cols, rows));
}

export const LIST_SCRIPT =
  'k="$HOME/.nanotunnel/bin/nt-keeper"\n' +
  'if [ -x "$k" ]; then\n' +
  "  echo 'tool nanotunnel'\n" +
  '  "$k" list 2>/dev/null\n' +
  "elif command -v tmux >/dev/null 2>&1; then\n" +
  "  echo 'tool tmux'\n" +
  "  tmux list-sessions -F 's\t#{session_attached}\t#{session_windows}\t#{session_created}\t#{session_activity}\t#{session_name}' 2>/dev/null\n" +
  "elif command -v screen >/dev/null 2>&1; then\n" +
  "  echo 'tool screen'\n" +
  "  screen -ls 2>/dev/null\n" +
  "else\n" +
  "  echo 'tool none'\n" +
  "fi\n" +
  "exit 0\n";

export const LIST_COMMAND = sh(LIST_SCRIPT);

const int = (s: string | undefined): number | undefined => {
  if (s === undefined || !/^\s*-?\d+\s*$/.test(s)) return undefined;
  return parseInt(s, 10);
};

export function parseKeeperList(json: string): PersistSession[] {
  let v: unknown;
  try {
    v = JSON.parse(json.trim());
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: PersistSession[] = [];
  for (const it of v as Record<string, unknown>[]) {
    if (!it || typeof it.name !== "string" || !it.name) continue;
    out.push({
      name: it.name,
      attached: typeof it.clients === "number" ? it.clients : 0,
      created: typeof it.created === "number" ? it.created : undefined,
      activity: typeof it.activity === "number" ? it.activity : undefined,
    });
  }
  return out;
}

export function parseTmux(out: string): PersistSession[] {
  const res: PersistSession[] = [];
  for (const l of out.split("\n")) {
    if (!l.startsWith("s\t")) continue;
    const rest = l.slice(2);
    const f: string[] = [];
    let s = rest;
    for (let i = 0; i < 4; i++) {
      const idx = s.indexOf("\t");
      if (idx < 0) break;
      f.push(s.slice(0, idx));
      s = s.slice(idx + 1);
    }
    if (f.length !== 4 || !s) continue;
    res.push({ name: s, attached: int(f[0]) ?? 0, windows: int(f[1]), created: int(f[2]), activity: int(f[3]) });
  }
  return res;
}

export function parseScreenLs(out: string): PersistSession[] {
  const res: PersistSession[] = [];
  for (const l of out.split("\n")) {
    const first = l.trim().split(/\s+/)[0] ?? "";
    const dot = first.indexOf(".");
    if (dot <= 0) continue;
    const pid = first.slice(0, dot);
    const name = first.slice(dot + 1);
    if (!/^\d+$/.test(pid) || !name) continue;
    const open = l.lastIndexOf("(");
    if (open < 0) continue;
    const status = l.slice(open + 1).trimEnd().replace(/\)+$/, "").toLowerCase();
    if (status.includes("dead")) continue;
    const attached = status.endsWith("attached") && !status.endsWith("detached") ? 1 : 0;
    res.push({ name, attached });
  }
  return res;
}

export function parseList(out: string): PersistInfo {
  const lines = out.split("\n");
  const toolLine = lines.map((l) => l.trim()).find((l) => l.startsWith("tool "));
  const tool = toolLine?.slice(5);
  let sessions: PersistSession[] = [];
  let resultTool: string | undefined = tool;
  if (tool === "nanotunnel") {
    const i = lines.findIndex((l) => l.trim() === "tool nanotunnel");
    sessions = parseKeeperList(lines.slice(i + 1).join("\n"));
  } else if (tool === "tmux") sessions = parseTmux(out);
  else if (tool === "screen") sessions = parseScreenLs(out);
  else resultTool = undefined;
  const byName = (a: PersistSession, b: PersistSession) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  sessions.sort((a, b) => {
    if (a.activity !== undefined && b.activity !== undefined) return b.activity - a.activity || byName(a, b);
    if (a.activity !== undefined) return -1;
    if (b.activity !== undefined) return 1;
    return byName(a, b);
  });
  return { tool: resultTool, sessions };
}

/** Smallest free "nt-N" name. */
export function nextSessionName(existing: string[]): string {
  const taken = new Set(existing.map((n) => n.replace(/\./g, "_")));
  for (let i = 1; ; i++) if (!taken.has(`nt-${i}`)) return `nt-${i}`;
}
