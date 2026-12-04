//! sudo and server-administration commands (thin wrappers over
//! `ssh_core::sudo` and `ssh_core::admin`). Every command is one click = one
//! exec; nothing here runs on a timer. The sudo password is held by the
//! connection in ssh-core (memory only) and never comes back to the UI.

use ssh_core::admin::{DuResult, FirewallInfo, ServiceAction, ServiceActionResult, UpdateTask, UpdatesInfo};
use ssh_core::sudo::{SudoError, SudoOutput, SudoStatus};
use tauri::ipc::Channel;
use tauri::State;

use crate::{session, AppState, CmdResult};

fn e(err: SudoError) -> String {
    err.to_string()
}

/// Root / NOPASSWD / password needed / sudo missing, and whether a password is held.
#[tauri::command]
pub async fn sudo_status(state: State<'_, AppState>, server_id: String) -> CmdResult<SudoStatus> {
    session(&state, &server_id)?.sudo_status().await.map_err(e)
}

/// Checks the password on the server (`sudo -S -k true`) and keeps it in memory only.
#[tauri::command]
pub async fn sudo_set_password(state: State<'_, AppState>, server_id: String, password: String) -> CmdResult<()> {
    session(&state, &server_id)?.sudo_set_password(password).await.map_err(e)
}

#[tauri::command]
pub fn sudo_forget(state: State<'_, AppState>, server_id: String) {
    if let Ok(s) = session(&state, &server_id) {
        s.sudo_forget();
    }
}

/// `systemctl start|stop|restart|reload|enable|disable -- <unit>` as root.
#[tauri::command]
pub async fn admin_service_action(
    state: State<'_, AppState>,
    server_id: String,
    unit: String,
    action: ServiceAction,
) -> CmdResult<ServiceActionResult> {
    session(&state, &server_id)?.service_action(&unit, action).await.map_err(e)
}

/// `du -x -d1 -k <path>` (nice/ionice, time limit), optionally as root.
#[tauri::command]
pub async fn admin_disk_usage(state: State<'_, AppState>, server_id: String, path: String, sudo: bool) -> CmdResult<DuResult> {
    session(&state, &server_id)?.disk_usage(&path, sudo).await.map_err(e)
}

#[tauri::command]
pub async fn admin_updates_check(state: State<'_, AppState>, server_id: String) -> CmdResult<UpdatesInfo> {
    session(&state, &server_id)?.updates_check().await.map_err(e)
}

/// Refresh package lists or apply updates as root. Output is streamed as
/// text chunks on `on_output`; the result arrives when the command ends.
#[tauri::command]
pub async fn admin_updates_run(
    state: State<'_, AppState>,
    server_id: String,
    manager: String,
    task: UpdateTask,
    on_output: Channel<String>,
) -> CmdResult<SudoOutput> {
    let s = session(&state, &server_id)?;
    let mut send = |b: &[u8]| {
        let _ = on_output.send(String::from_utf8_lossy(b).into_owned());
    };
    let mut o = s.updates_run(&manager, task, &mut send).await.map_err(e)?;
    o.stdout.clear(); // already streamed
    Ok(o)
}

#[tauri::command]
pub async fn admin_firewall(state: State<'_, AppState>, server_id: String) -> CmdResult<FirewallInfo> {
    session(&state, &server_id)?.firewall_status().await.map_err(e)
}
