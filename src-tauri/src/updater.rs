//! Auto-update from GitHub releases (desktop only). The check is one HTTPS request to GitHub for
//! `latest.json` (endpoint and signing public key in tauri.conf.json, `plugins.updater`); it
//! never touches the managed servers. Downloads are verified against the public key before
//! anything is installed.
//!
//! Linux: the updater can only replace an AppImage. A .deb/.rpm install is owned by the package
//! manager, so there we only report that a new version exists and leave installing to it.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::AppHandle;

use crate::CmdResult;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSupport {
    /// The app can download and install updates itself.
    can_install: bool,
    /// The app can at least check for a new version.
    can_check: bool,
    /// Why installing isn't possible, shown to the user.
    note: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current: String,
    notes: Option<String>,
    date: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct Progress {
    done: u64,
    total: u64,
}

/// How this copy was installed, as far as updating is concerned.
fn support() -> UpdateSupport {
    #[cfg(mobile)]
    return UpdateSupport {
        can_install: false,
        can_check: false,
        note: Some("Updates come as a new APK from the releases page.".into()),
    };
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_none() {
        // Not running from an AppImage: a .deb/.rpm (or a bare binary) install.
        return UpdateSupport {
            can_install: false,
            can_check: true,
            note: Some("Installed from a .deb or .rpm package: update it with your package manager.".into()),
        };
    }
    #[allow(unreachable_code)]
    UpdateSupport { can_install: true, can_check: true, note: None }
}

/// Registers the plugin and the pending-update slot. Called from `setup`.
pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
        app.manage(imp::Pending::default());
    }
    let _ = app;
    Ok(())
}

#[tauri::command]
pub fn update_support() -> UpdateSupport {
    support()
}

/// `None` when this is the newest version.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> CmdResult<Option<UpdateInfo>> {
    #[cfg(desktop)]
    return imp::check(app).await;
    #[cfg(mobile)]
    {
        let _ = app;
        Err("updates are not checked on this platform".into())
    }
}

/// Downloads and installs the update found by the last `update_check`, then restarts the app.
#[tauri::command]
pub async fn update_install(app: AppHandle, on_progress: Channel<Progress>) -> CmdResult<()> {
    if !support().can_install {
        return Err(support().note.unwrap_or_else(|| "updates can't be installed here".into()));
    }
    #[cfg(desktop)]
    return imp::install(app, on_progress).await;
    #[cfg(mobile)]
    {
        let _ = (app, on_progress);
        Err("unsupported".into())
    }
}

#[cfg(desktop)]
mod imp {
    use super::*;
    use std::sync::Mutex;
    use tauri::Manager;
    use tauri_plugin_updater::{Update, UpdaterExt};

    /// The update found by the last check, kept so "Download and restart" installs exactly
    /// what the user was shown.
    #[derive(Default)]
    pub struct Pending(Mutex<Option<Update>>);

    pub async fn check(app: AppHandle) -> CmdResult<Option<UpdateInfo>> {
        let update = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
        let info = update.as_ref().map(|u| UpdateInfo {
            version: u.version.clone(),
            current: u.current_version.clone(),
            notes: u.body.clone().filter(|b| !b.trim().is_empty()),
            date: u.date.map(|d| d.to_string()),
        });
        *app.state::<Pending>().0.lock().unwrap() = update;
        Ok(info)
    }

    pub async fn install(app: AppHandle, on_progress: Channel<Progress>) -> CmdResult<()> {
        let update = app.state::<Pending>().0.lock().unwrap().take().ok_or("check for updates first")?;
        let mut done = 0u64;
        let mut last = std::time::Instant::now();
        let res = update
            .download_and_install(
                |chunk, total| {
                    done += chunk as u64;
                    // ~10 messages a second is plenty for a progress bar.
                    if last.elapsed().as_millis() >= 100 {
                        last = std::time::Instant::now();
                        let _ = on_progress.send(Progress { done, total: total.unwrap_or(0) });
                    }
                },
                || {},
            )
            .await;
        if let Err(e) = res {
            // Keep it so the user can retry without checking again.
            *app.state::<Pending>().0.lock().unwrap() = Some(update);
            return Err(e.to_string());
        }
        tracing::info!("update installed, restarting");
        app.restart();
    }
}
