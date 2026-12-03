import { confirm as nativeConfirm } from "@tauri-apps/plugin-dialog";

/**
 * Yes/no question in a native dialog. Use this instead of window.confirm():
 * inside the Tauri webview confirm() is not a real dialog (WebKitGTK answers
 * "yes" without showing anything; WKWebView answers "no"), so every
 * "are you sure?" would silently be skipped or block the action.
 */
export async function ask(message: string, opts: { title?: string; ok?: string; danger?: boolean } = {}): Promise<boolean> {
  try {
    return await nativeConfirm(message, {
      title: opts.title ?? "nanoTunnel",
      kind: opts.danger === false ? "info" : "warning",
      okLabel: opts.ok ?? "OK",
      cancelLabel: "Cancel",
    });
  } catch {
    // Not running inside Tauri (e.g. the browser build): fall back to the browser's dialog.
    return window.confirm(message);
  }
}
