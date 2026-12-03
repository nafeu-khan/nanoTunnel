//! "nanoTunnel home" (`~/.nanotunnel` on a server): status, install/upgrade of
//! nt-keeper and the styled shell, shell settings, and one-click removal.
//! All remote work is in ssh-core::nthome; downloads go to the app's cache dir.

use std::time::{Duration, Instant};

use ssh_core::nthome::{self, InstallProgress, NtHomeStatus, ShellConfig};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::{session, AppState, CmdResult};

/// ssh-core reports its own errors as io errors; drop the "io: " prefix for the UI.
fn e(err: ssh_core::Error) -> String {
    let s = err.to_string();
    s.strip_prefix("io: ").map(str::to_string).unwrap_or(s)
}

/// One exec: manifest, binaries present, size, `uname -sm`, keeper sessions.
#[tauri::command]
pub async fn nthome_status(state: State<'_, AppState>, server_id: String) -> CmdResult<NtHomeStatus> {
    nthome::status(&session(&state, &server_id)?).await.map_err(e)
}

/// Installs or upgrades `components` ("keeper", "shell"); only changed parts are uploaded.
/// Big files are downloaded (and SHA-256 checked) into `<app data>/cache/nthome` first.
#[tauri::command]
pub async fn nthome_install(
    app: AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    components: Vec<String>,
    config: Option<ShellConfig>,
    on_progress: Channel<InstallProgress>,
) -> CmdResult<NtHomeStatus> {
    let s = session(&state, &server_id)?;
    let cache = app.path().app_data_dir().map_err(|e| e.to_string())?.join("cache").join("nthome");
    // ~10 messages/s, but every step change and every finished step goes through.
    let mut last = Instant::now() - Duration::from_secs(1);
    let mut last_step = String::new();
    let progress = move |p: InstallProgress| {
        if p.step != last_step || p.done >= p.total || last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            last_step.clone_from(&p.step);
            let _ = on_progress.send(p);
        }
    };
    nthome::install(&s, &cache, &components, config.as_ref(), progress).await.map_err(e)
}

/// Rewrites ~/.nanotunnel/shell/config only (SFTP, no exec).
#[tauri::command]
pub async fn nthome_configure(state: State<'_, AppState>, server_id: String, config: ShellConfig) -> CmdResult<()> {
    config.validate()?;
    nthome::configure(&session(&state, &server_id)?, &config).await.map_err(e)
}

/// **Changes the server**: ends all nt-keeper sessions, removes the alerts
/// crontab line, deletes ~/.nanotunnel (and a legacy ~/.ops holding only our files).
#[tauri::command]
pub async fn nthome_remove(state: State<'_, AppState>, server_id: String) -> CmdResult<()> {
    nthome::remove(&session(&state, &server_id)?).await.map_err(e)
}

/// Bundled oh-my-posh theme names (default first). No server traffic.
#[tauri::command]
pub fn nthome_themes() -> Vec<String> {
    nthome::themes()
}
