// Snippet variables: `{service}` or `{path:/var/log}` (with a default). The user fills
// them in before running. Shell syntax is left alone: `${VAR}` (preceded by $), brace
// expansion `{a,b}` and awk's `{print $1}` do not match, and `{{` types a literal `{` (so `{{name}` stays `{name}`).

export interface SnippetVar {
  name: string;
  def: string;
}

// `${…}` is matched too, only to be skipped (no lookbehind: older WebKit lacks it).
const VAR = /\{\{|\$?\{([A-Za-z_][\w-]*)(?::([^{}]*))?\}/g;

/** The variables in order of first appearance; a later default fills an empty earlier one. */
export function parseVars(command: string): SnippetVar[] {
  const out: SnippetVar[] = [];
  for (const m of command.matchAll(VAR)) {
    if (!m[1] || m[0].startsWith("$")) continue;
    const have = out.find((v) => v.name === m[1]);
    if (!have) out.push({ name: m[1], def: m[2] ?? "" });
    else if (!have.def && m[2]) have.def = m[2];
  }
  return out;
}

export function fillVars(command: string, values: Record<string, string>): string {
  return command.replace(VAR, (all, name?: string, def?: string) => {
    if (!name) return "{";
    if (all.startsWith("$")) return all;
    return values[name] ?? def ?? all;
  });
}

const DANGER: [RegExp, string][] = [
  [/\brm\s+(?:-\S+\s+)*(?:-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)|--recursive|-r\s+-f|-f\s+-r)\b/, "rm -rf"],
  [/\b(?:shutdown|reboot|poweroff|halt)\b/, "shutdown/reboot"],
  [/\binit\s+[06]\b/, "init 0/6"],
  [/\bmkfs(?:\.\w+)?\b/, "mkfs"],
  [/(?:^|[;&|\s])dd\s+/, "dd"],
  [/>\s*\/dev\/(?!null\b|stdout\b|stderr\b|tty\b|fd\/)/, "> /dev/…"],
  [/\b(?:wipefs|fdisk|parted|sfdisk)\b/, "disk partitioning"],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, "fork bomb"],
];

/** Names of the dangerous patterns found (empty when the command looks harmless). */
export function destructive(command: string): string[] {
  return DANGER.filter(([re]) => re.test(command)).map(([, why]) => why);
}
