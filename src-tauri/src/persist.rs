//! Persistent shells (nt-keeper / tmux / screen sessions on the server): list, end,
//! rename and preview.
//! Attaching is `terminal_open` with `persist`; all remote work is in
//! ssh-core::persist. Nothing is ever installed on the server.

use ssh_core::persist::{self, PersistInfo};
use tauri::State;

use crate::{session, AppState, CmdResult};

/// One exec: which tool the server has (tmux, screen or none) and all its sessions.
#[tauri::command]
pub async fn persist_list(state: State<'_, AppState>, server_id: String) -> CmdResult<PersistInfo> {
    let s = session(&state, &server_id)?;
    persist::list(&s).await.map_err(|e| e.to_string())
}

/// Ends a session and everything running in it. The name is validated in ssh-core.
#[tauri::command]
pub async fn persist_kill(state: State<'_, AppState>, server_id: String, name: String) -> CmdResult<()> {
    let s = session(&state, &server_id)?;
    persist::kill(&s, &name).await.map_err(|e| e.to_string())
}

/// Renames a session (fails if the new name is taken). Names are validated in ssh-core.
#[tauri::command]
pub async fn persist_rename(state: State<'_, AppState>, server_id: String, name: String, new_name: String) -> CmdResult<()> {
    let s = session(&state, &server_id)?;
    persist::rename(&s, &name, &new_name).await.map_err(|e| e.to_string())
}

/// Plain text of a session's screen (last lines) without attaching. One exec,
/// only when the user opens a preview; the frontend caches it for a few seconds.
#[tauri::command]
pub async fn persist_peek(state: State<'_, AppState>, server_id: String, name: String, lines: Option<u16>) -> CmdResult<String> {
    let s = session(&state, &server_id)?;
    persist::peek(&s, &name, lines.unwrap_or(persist::PEEK_LINES)).await.map_err(|e| e.to_string())
}
