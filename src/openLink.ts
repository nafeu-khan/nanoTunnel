import { invoke } from "@tauri-apps/api/core";
import { ask } from "./ask";

/**
 * Opens a link from terminal output in the system browser (tauri-plugin-opener).
 * Only http(s) and mailto. With `confirm` (OSC 8 links, whose visible text can hide
 * the real target) it always asks first; without the opener plugin (browser build)
 * it also asks before falling back to window.open.
 */
export async function openTerminalLink(url: string, opts: { confirm?: boolean } = {}) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return;
  }
  if (!["http:", "https:", "mailto:"].includes(u.protocol)) return;
  const confirmOpen = () => ask(`Open this link in your browser?\n\n${url}`, { title: "Open link", ok: "Open", danger: false });
  if (opts.confirm && !(await confirmOpen())) return;
  try {
    // What @tauri-apps/plugin-opener's openUrl() calls; no npm wrapper needed.
    await invoke("plugin:opener|open_url", { url });
  } catch {
    if (opts.confirm || (await confirmOpen())) window.open(url, "_blank", "noopener,noreferrer");
  }
}
