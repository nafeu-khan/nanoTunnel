// Nerd Font glyphs (JetBrainsMono Nerd Font, bundled in src/assets/fonts).
// Code points, not literal characters, so the source stays readable in any editor.
const g = (cp: number) => String.fromCodePoint(cp);

export const NF = {
  server: g(0xf233), terminal: g(0xf489), dashboard: g(0xf0e4), folder: g(0xf07b), folderOpen: g(0xf07c),
  tunnel: g(0xf0ec), cpu: g(0xf2db), memory: g(0xf035b), disk: g(0xf02ca), network: g(0xf0200),
  gauge: g(0xf029a), clock: g(0xf017), tasks: g(0xf0ae), swap: g(0xf04e1), bolt: g(0xf0e7),
  heart: g(0xf21e), down: g(0xf063), up: g(0xf062), plus: g(0xf067), import: g(0xf019),
  upload: g(0xf093), pencil: g(0xf040), trash: g(0xf1f8), power: g(0xf011), plug: g(0xf1e6),
  refresh: g(0xf021), levelUp: g(0xf148), close: g(0xf00d), back: g(0xf053), linux: g(0xf17c),
  lock: g(0xf023), key: g(0xf084), link: g(0xf0c1), pause: g(0xf04c), eye: g(0xf06e), save: g(0xf0c7),
  file: g(0xf016), fileText: g(0xf0f6), fileCode: g(0xf1c9), fileArchive: g(0xf1c6), fileImage: g(0xf1c5),
  filePdf: g(0xf1c1), fileAudio: g(0xf1c7), fileVideo: g(0xf1c8), question: g(0xf128), docker: g(0xf308),
  python: g(0xe73c), bell: g(0xf0f3), cog: g(0xf013), rust: g(0xe7a8), js: g(0xe74e), shell: g(0xf489), git: g(0xf1d3), check: g(0xf00c),
  chevRight: g(0xf054), chevDown: g(0xf078), pin: g(0xf08d), brush: g(0xf1fc), home: g(0xf015), info: g(0xf05a),
};
export type IconName = keyof typeof NF;

export function I({ n, className }: { n: IconName; className?: string }) {
  return <span className={className ? `nf ${className}` : "nf"} aria-hidden="true">{NF[n]}</span>;
}

/** Icon + colour class for a remote file, by kind and extension. */
export function fileIcon(name: string, kind: "dir" | "file" | "symlink" | "other"): [IconName, string] {
  if (kind === "dir") return ["folder", "c-dir"];
  if (kind === "symlink") return ["link", "c-link"];
  if (kind === "other") return ["question", "c-muted"];
  const lower = name.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("docker-compose")) return ["docker", "c-cyan"];
  if (lower === ".gitignore" || lower === ".gitconfig") return ["git", "c-orange"];
  const ext = lower.includes(".") ? lower.split(".").pop()! : "";
  switch (ext) {
    case "py": return ["python", "c-yellow"];
    case "rs": return ["rust", "c-orange"];
    case "js": case "mjs": case "cjs": case "ts": case "tsx": case "jsx": return ["js", "c-yellow"];
    case "sh": case "bash": case "zsh": case "fish": return ["shell", "c-green"];
    case "c": case "h": case "cpp": case "hpp": case "go": case "java": case "rb": case "php": case "lua": case "pl":
    case "html": case "css": case "sql": return ["fileCode", "c-purple"];
    case "zip": case "tar": case "gz": case "tgz": case "xz": case "bz2": case "7z": case "rar": case "zst":
    case "deb": case "rpm": return ["fileArchive", "c-red"];
    case "png": case "jpg": case "jpeg": case "gif": case "svg": case "webp": case "ico": case "bmp": return ["fileImage", "c-pink"];
    case "pdf": return ["filePdf", "c-red"];
    case "mp3": case "wav": case "flac": case "ogg": return ["fileAudio", "c-pink"];
    case "mp4": case "mkv": case "webm": case "avi": case "mov": return ["fileVideo", "c-pink"];
    case "txt": case "md": case "log": case "conf": case "cfg": case "ini": case "yml": case "yaml": case "toml":
    case "json": case "xml": case "env": case "csv": return ["fileText", "c-text"];
    case "pem": case "key": case "crt": case "pub": return ["key", "c-yellow"];
    default: return ["file", "c-muted"];
  }
}
