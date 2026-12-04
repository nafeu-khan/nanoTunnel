// Android downloads. Android apps can't write to shared storage by path: the system "save as"
// picker (plugin-dialog save()) returns a content:// URI instead, and Rust copies the
// downloaded file into it (src-tauri/src/saf.rs + SafFiles.kt). If the picker can't open,
// the user can save into the public Downloads folder instead (MediaStore, Android 10+).
import { Channel, invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Progress } from "./api";
import { ask } from "./ask";

export const isAndroid = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

/** Where to save `name`: `{ target: uri }` from the picker, `{ target: null }` for Downloads,
 *  or `null` when the user cancelled. */
export async function androidSaveTarget(name: string): Promise<{ target: string | null } | null> {
  try {
    const uri = await save({ defaultPath: name, title: "Save file as" });
    return uri ? { target: uri } : null;
  } catch (e) {
    // The plugin rejects (instead of returning null) when the picker is closed.
    if (/cancel/i.test(String(e))) return null;
    const ok = await ask(`The file picker could not be opened (${e}).\n\nSave "${name}" to the Downloads folder instead?`, {
      title: "Download",
      ok: "Save to Downloads",
      danger: false,
    });
    return ok ? { target: null } : null;
  }
}

/** Downloads `remote` to `target` (content:// URI) or Downloads (null). Resolves to the saved URI. */
export const downloadAndroid = (serverId: string, remote: string, target: string | null, onProgress: Channel<Progress>) =>
  invoke<string>("files_download_android", { serverId, remote, target, onProgress });
