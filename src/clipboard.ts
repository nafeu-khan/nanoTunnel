import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";

/**
 * System clipboard through the Tauri plugin. The webview's own navigator.clipboard
 * is unreliable here (WebKitGTK refuses reads without a native paste event), so it
 * is only the fallback, e.g. for the browser build.
 */
export async function copyText(text: string): Promise<void> {
  try {
    await writeText(text);
  } catch {
    await navigator.clipboard.writeText(text);
  }
}

export async function pasteText(): Promise<string> {
  try {
    return (await readText()) ?? "";
  } catch {
    return (await navigator.clipboard.readText()) ?? "";
  }
}
