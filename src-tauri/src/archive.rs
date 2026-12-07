//! Files → Extract. All logic lives in ssh_core::archive.

use ssh_core::archive::ExtractOutcome;
use tauri::State;

use crate::{session, AppState, CmdResult};

/// Extract an archive on the server into folder `dest` (or decompress a single
/// .gz/.bz2/.xz/.zst to file `dest`). `{status:"exists"}` when `dest` exists and
/// `overwrite` is false, so the UI can ask first.
#[tauri::command]
pub async fn files_extract(
    state: State<'_, AppState>,
    server_id: String,
    archive: String,
    dest: String,
    overwrite: bool,
) -> CmdResult<ExtractOutcome> {
    session(&state, &server_id)?.extract(&archive, &dest, overwrite).await.map_err(|e| e.to_string())
}
