//! File-manager and import commands. All logic lives in ssh-core.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Serialize;
use ssh_core::files::{BulkReport, Listing, TextFile};
use ssh_core::ssh_config::ImportedHost;
use tauri::ipc::Channel;
use tauri::State;

use crate::{session, AppState, CmdResult};

fn e(err: ssh_core::Error) -> String {
    err.to_string()
}

#[tauri::command]
pub async fn files_list(state: State<'_, AppState>, server_id: String, path: String) -> CmdResult<Listing> {
    session(&state, &server_id)?.list_dir(&path).await.map_err(e)
}

#[tauri::command]
pub async fn files_is_dir(state: State<'_, AppState>, server_id: String, path: String) -> CmdResult<bool> {
    session(&state, &server_id)?.is_dir(&path).await.map_err(e)
}

#[tauri::command]
pub async fn files_mkdir(state: State<'_, AppState>, server_id: String, dir: String, name: String) -> CmdResult<String> {
    session(&state, &server_id)?.mkdir(&dir, &name).await.map_err(e)
}

#[tauri::command]
pub async fn files_rename(state: State<'_, AppState>, server_id: String, path: String, new_name: String) -> CmdResult<String> {
    session(&state, &server_id)?.rename(&path, &new_name).await.map_err(e)
}

#[tauri::command]
pub async fn files_remove(state: State<'_, AppState>, server_id: String, path: String) -> CmdResult<()> {
    session(&state, &server_id)?.remove(&path).await.map_err(e)
}

#[tauri::command]
pub async fn files_read_text(state: State<'_, AppState>, server_id: String, path: String) -> CmdResult<TextFile> {
    session(&state, &server_id)?.open_text(&path).await.map_err(e)
}

/// `real_path` is the one `files_read_text` returned: the save is refused if
/// `path` now resolves elsewhere (e.g. swapped for a symlink while editing).
#[tauri::command]
pub async fn files_write_text(
    state: State<'_, AppState>,
    server_id: String,
    path: String,
    content: String,
    real_path: Option<String>,
) -> CmdResult<()> {
    session(&state, &server_id)?.save_text(&path, &content, real_path.as_deref()).await.map_err(e)
}

#[derive(Clone, Serialize)]
pub struct Progress {
    done: u64,
    total: u64,
}

/// Throttle progress messages to ~10/s so a fast LAN transfer doesn't flood the UI.
fn throttled(ch: Channel<Progress>) -> impl FnMut(u64, u64) + Send {
    let mut last = Instant::now() - Duration::from_secs(1);
    move |done, total| {
        if done >= total || last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = ch.send(Progress { done, total });
        }
    }
}

#[tauri::command]
pub async fn files_download(
    state: State<'_, AppState>,
    server_id: String,
    remote: String,
    local: PathBuf,
    on_progress: Channel<Progress>,
) -> CmdResult<u64> {
    session(&state, &server_id)?.download(&remote, &local, throttled(on_progress)).await.map_err(e)
}

#[tauri::command]
pub async fn files_upload(
    state: State<'_, AppState>,
    server_id: String,
    local: PathBuf,
    remote_dir: String,
    on_progress: Channel<Progress>,
) -> CmdResult<String> {
    session(&state, &server_id)?.upload(&local, &remote_dir, throttled(on_progress)).await.map_err(e)
}

/// Deletes files and whole folders (links are removed, never followed).
/// Progress `{done, total}` counts entries; `total` is 0 while scanning.
#[tauri::command]
pub async fn files_remove_many(
    state: State<'_, AppState>,
    server_id: String,
    paths: Vec<String>,
    on_progress: Channel<Progress>,
) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.remove_many(&paths, throttled(on_progress)).await.map_err(e)
}

/// Moves each path into `dest_dir` (SFTP rename, never overwrites).
#[tauri::command]
pub async fn files_move_many(state: State<'_, AppState>, server_id: String, paths: Vec<String>, dest_dir: String) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.move_many(&paths, &dest_dir).await.map_err(e)
}

/// Downloads files and folders (recursively) into the local folder `local_dir`. Progress in bytes.
#[tauri::command]
pub async fn files_download_many(
    state: State<'_, AppState>,
    server_id: String,
    paths: Vec<String>,
    local_dir: PathBuf,
    on_progress: Channel<Progress>,
) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.download_many(&paths, &local_dir, throttled(on_progress)).await.map_err(e)
}

/// Uploads local files and folders (recursively) into `remote_dir`. Progress in
/// bytes; `total` is 0 while scanning.
#[tauri::command]
pub async fn files_upload_many(
    state: State<'_, AppState>,
    server_id: String,
    locals: Vec<PathBuf>,
    remote_dir: String,
    on_progress: Channel<Progress>,
) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.upload_many(&locals, &remote_dir, throttled(on_progress)).await.map_err(e)
}

#[tauri::command]
pub async fn ssh_config_import() -> CmdResult<Vec<ImportedHost>> {
    ssh_core::ssh_config::read_user_config().map_err(|e| e.to_string())
}
