//! Persistent shells (tmux / screen sessions on the server): list and end.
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
