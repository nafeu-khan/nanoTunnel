// Files → Extract: which names can be extracted on the server (mirrors detect() in
// crates/ssh-core/src/archive.rs, which checks again before running anything).

const ARCHIVES = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".tbz", ".txz", ".tzst", ".tar", ".zip", ".jar", ".war", ".rar", ".7z"];
/** One compressed file (not an archive): decompresses to a file, not a folder. */
const SINGLE = [".gz", ".bz2", ".xz", ".zst"];

/** `{stem, single}` for an extractable name (`site.tar.gz` → `site`), else null. */
export function archiveInfo(name: string): { stem: string; single: boolean } | null {
  const lower = name.toLowerCase();
  for (const [list, single] of [[ARCHIVES, false], [SINGLE, true]] as const) {
    const suf = list.find((s) => lower.endsWith(s) && lower.length > s.length);
    if (suf) return { stem: name.slice(0, -suf.length), single };
  }
  return null;
}
