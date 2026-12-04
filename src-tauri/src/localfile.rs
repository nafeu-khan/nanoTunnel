//! Small local-file helpers for the UI (no SSH involved).

use crate::CmdResult;

/// Writes text to a local file the user picked in the save dialog
/// (terminal "Save output…"). Overwrites; the dialog already asked about that.
#[tauri::command]
pub async fn local_write_text(path: String, content: String) -> CmdResult<()> {
    tokio::task::spawn_blocking(move || std::fs::write(&path, content.as_bytes()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
