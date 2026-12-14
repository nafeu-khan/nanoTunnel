//! FTP / FTPS commands for the Files view. All logic lives in ssh-core::ftp; this keeps
//! one logged-in session per server profile and the certificate trust store
//! (`ftps_trusted` in the app data folder, next to known_hosts).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use ssh_core::files::{BulkReport, ChmodScope, Listing, TextFile};
use ssh_core::ftp::{CertTrust, FtpConfig, FtpSession};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::files::{throttled, throttled_ctl, CancelToken, Progress};
use crate::CmdResult;

#[derive(Default)]
pub struct FtpState {
    sessions: Mutex<HashMap<String, FtpSession>>,
    trust: OnceLock<Arc<CertTrust>>,
}

impl FtpState {
    fn trust(&self, app: &AppHandle) -> CmdResult<Arc<CertTrust>> {
        if let Some(t) = self.trust.get() {
            return Ok(t.clone());
        }
        let file = app.path().app_data_dir().map_err(|e| e.to_string())?.join("ftps_trusted");
        Ok(self.trust.get_or_init(|| Arc::new(CertTrust::new(Some(file)))).clone())
    }
}

fn session(state: &FtpState, server_id: &str) -> CmdResult<FtpSession> {
    state.sessions.lock().unwrap().get(server_id).cloned().ok_or_else(|| "not connected".to_string())
}

fn e(err: ssh_core::Error) -> String {
    err.to_string()
}

/// `untrusted`: the certificate failed validation; ask the user, then `ftp_trust_cert`
/// and connect again. Never accepted without that.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConnectResult {
    Connected { label: String },
    #[serde(rename_all = "camelCase")]
    Untrusted { host: String, port: u16, fingerprint: String, reason: String, changed: bool },
}

#[tauri::command]
pub async fn ftp_connect(app: AppHandle, state: State<'_, FtpState>, server_id: String, opts: FtpConfig) -> CmdResult<ConnectResult> {
    let trust = state.trust(&app)?;
    let old = state.sessions.lock().unwrap().remove(&server_id);
    if let Some(old) = old {
        old.disconnect().await;
    }
    match FtpSession::connect(opts, trust).await {
        Ok(s) => {
            let label = s.label().to_string();
            state.sessions.lock().unwrap().insert(server_id, s);
            Ok(ConnectResult::Connected { label })
        }
        Err(ssh_core::Error::CertUntrusted { host, port, fingerprint, reason, changed }) => {
            Ok(ConnectResult::Untrusted { host, port, fingerprint, reason, changed })
        }
        Err(err) => Err(e(err)),
    }
}

/// `permanent`: remember in `ftps_trusted`; otherwise until the app quits.
#[tauri::command]
pub fn ftp_trust_cert(app: AppHandle, state: State<'_, FtpState>, host: String, port: u16, fingerprint: String, permanent: bool) -> CmdResult<()> {
    state.trust(&app)?.trust(&host, port, &fingerprint, permanent).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn ftp_disconnect(state: State<'_, FtpState>, server_id: String) -> CmdResult<()> {
    let s = state.sessions.lock().unwrap().remove(&server_id);
    if let Some(s) = s {
        s.disconnect().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn ftp_list(state: State<'_, FtpState>, server_id: String, path: String) -> CmdResult<Listing> {
    session(&state, &server_id)?.list_dir(&path).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_is_dir(state: State<'_, FtpState>, server_id: String, path: String) -> CmdResult<bool> {
    session(&state, &server_id)?.is_dir(&path).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_mkdir(state: State<'_, FtpState>, server_id: String, dir: String, name: String) -> CmdResult<String> {
    session(&state, &server_id)?.mkdir(&dir, &name).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_rename(state: State<'_, FtpState>, server_id: String, path: String, new_name: String) -> CmdResult<String> {
    session(&state, &server_id)?.rename(&path, &new_name).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_remove(state: State<'_, FtpState>, server_id: String, path: String) -> CmdResult<()> {
    session(&state, &server_id)?.remove(&path).await.map_err(e)
}

/// SITE CHMOD; `scope` missing = only `path`, else recursive (see ChmodScope).
#[tauri::command]
pub async fn ftp_chmod(
    state: State<'_, FtpState>,
    server_id: String,
    path: String,
    mode: String,
    scope: Option<ChmodScope>,
    on_progress: Channel<Progress>,
) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.chmod_many(&path, &mode, scope.unwrap_or_default(), throttled(on_progress)).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_read_text(state: State<'_, FtpState>, server_id: String, path: String) -> CmdResult<TextFile> {
    session(&state, &server_id)?.open_text(&path).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_write_text(state: State<'_, FtpState>, server_id: String, path: String, content: String) -> CmdResult<()> {
    session(&state, &server_id)?.save_text(&path, &content).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_download(
    state: State<'_, FtpState>,
    server_id: String,
    remote: String,
    local: PathBuf,
    on_progress: Channel<Progress>,
    transfer_id: Option<u64>,
) -> CmdResult<u64> {
    let t = CancelToken::new(transfer_id);
    session(&state, &server_id)?.download_with_cancel(&remote, &local, t.get(), throttled_ctl(on_progress, t.get().clone())).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_upload(
    state: State<'_, FtpState>,
    server_id: String,
    local: PathBuf,
    remote_dir: String,
    on_progress: Channel<Progress>,
    transfer_id: Option<u64>,
) -> CmdResult<String> {
    let t = CancelToken::new(transfer_id);
    session(&state, &server_id)?.upload_with_cancel(&local, &remote_dir, t.get(), throttled_ctl(on_progress, t.get().clone())).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_remove_many(state: State<'_, FtpState>, server_id: String, paths: Vec<String>, on_progress: Channel<Progress>) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.remove_many(&paths, throttled(on_progress)).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_move_many(state: State<'_, FtpState>, server_id: String, paths: Vec<String>, dest_dir: String) -> CmdResult<BulkReport> {
    session(&state, &server_id)?.move_many(&paths, &dest_dir).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_download_many(
    state: State<'_, FtpState>,
    server_id: String,
    paths: Vec<String>,
    local_dir: PathBuf,
    on_progress: Channel<Progress>,
    transfer_id: Option<u64>,
) -> CmdResult<BulkReport> {
    let t = CancelToken::new(transfer_id);
    session(&state, &server_id)?.download_many_with_cancel(&paths, &local_dir, t.get(), throttled_ctl(on_progress, t.get().clone())).await.map_err(e)
}

#[tauri::command]
pub async fn ftp_upload_many(
    state: State<'_, FtpState>,
    server_id: String,
    locals: Vec<PathBuf>,
    remote_dir: String,
    on_progress: Channel<Progress>,
    transfer_id: Option<u64>,
) -> CmdResult<BulkReport> {
    let t = CancelToken::new(transfer_id);
    session(&state, &server_id)?.upload_many_with_cancel(&locals, &remote_dir, t.get(), throttled_ctl(on_progress, t.get().clone())).await.map_err(e)
}
