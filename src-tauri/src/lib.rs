//! Tauri shell: thin IPC layer over `ssh-core`. No business logic lives here,
//! so the same crates can back the Android build.

mod admin;
mod ai;
mod alerts;
mod backup;
#[cfg(target_os = "android")]
mod android_jni;
mod conn;
mod cron;
mod docker;
mod archive;
mod browser;
mod rdp;
mod files;
mod ftp;
mod keys;
mod localfile;
mod logs;
mod migrate;
mod nthome;
mod persist;
mod procs;
mod rawterm;
mod saf;
mod secrets;
mod serial;
mod servers;
mod serverio;
mod snippets;
mod sync;
mod sysinfo;
mod telnet;
mod updater;

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ssh_core::terminal::TerminalEvent;
use ssh_core::{
    spawn_monitor, ConnectOptions, HostKeyInfo, HostKeyPrompt, MonitorConfig, MonitorEvent, MonitorHandle, PollMode,
    SshSession, TerminalInput,
};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::oneshot;

pub(crate) type CmdResult<T> = Result<T, String>;

/// Shows the host-key dialog in the UI and waits for the answer.
struct UiHostKeyPrompt {
    app: AppHandle,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<bool>>>,
}

#[derive(Clone, serde::Serialize)]
struct HostKeyRequest {
    id: u64,
    info: HostKeyInfo,
}

impl HostKeyPrompt for UiHostKeyPrompt {
    fn confirm_unknown(&self, info: HostKeyInfo) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async move {
            let id = self.next.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().unwrap().insert(id, tx);
            if self.app.emit("hostkey-prompt", HostKeyRequest { id, info }).is_err() {
                return false;
            }
            // No answer within 2 minutes means "no".
            let ok = matches!(tokio::time::timeout(Duration::from_secs(120), rx).await, Ok(Ok(true)));
            self.pending.lock().unwrap().remove(&id);
            ok
        })
    }
}

#[derive(Default)]
struct Registry {
    sessions: HashMap<String, SshSession>,
    terminals: HashMap<u64, TerminalInput>,
    /// Telnet and serial terminals (rawterm.rs), same id space as `terminals`.
    raw_terms: HashMap<u64, rawterm::RawInput>,
    monitors: HashMap<String, MonitorHandle>,
    /// tunnel id → (server id, running tunnel). Dropping a Tunnel stops it.
    tunnels: HashMap<u64, (String, ssh_core::tunnel::Tunnel)>,
}

pub(crate) struct AppState {
    reg: Mutex<Registry>,
    prompt: Arc<UiHostKeyPrompt>,
    next_term: AtomicU64,
}

pub(crate) fn session(state: &AppState, server_id: &str) -> CmdResult<SshSession> {
    state.reg.lock().unwrap().sessions.get(server_id).cloned().ok_or_else(|| "not connected".to_string())
}

// ------------------------------------------------------------------ connect

#[tauri::command]
async fn ssh_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    opts: ConnectOptions,
    via: Option<String>,
) -> CmdResult<String> {
    if let Some(s) = state.reg.lock().unwrap().sessions.get(&server_id) {
        if !s.is_closed() {
            return Ok(s.label().to_string());
        }
    }
    let kh = app.path().app_data_dir().map_err(|e| e.to_string())?.join("known_hosts");
    // A jump host must already be connected (the UI connects it first).
    let jump = match via {
        None => None,
        Some(id) => match state.reg.lock().unwrap().sessions.get(&id) {
            Some(j) if !j.is_closed() => Some(j.clone()),
            _ => return Err("the jump server is not connected".into()),
        },
    };
    let s = SshSession::connect_via(&opts, kh, state.prompt.clone(), jump.as_ref()).await.map_err(|e| e.to_string())?;
    let label = s.label().to_string();
    state.reg.lock().unwrap().sessions.insert(server_id.clone(), s.clone());
    // Tells the UI if this connection drops on its own (auto-reconnect).
    conn::watch_drop(app, server_id, s);
    Ok(label)
}

#[tauri::command]
async fn ssh_disconnect(state: State<'_, AppState>, procs: State<'_, procs::ProcsState>, server_id: String) -> CmdResult<()> {
    procs.remove(&server_id);
    let s = {
        let mut reg = state.reg.lock().unwrap();
        reg.monitors.remove(&server_id);
        reg.tunnels.retain(|_, (sid, _)| sid != &server_id);
        reg.sessions.remove(&server_id)
    };
    if let Some(s) = s {
        let _ = s.disconnect().await;
    }
    Ok(())
}

#[tauri::command]
fn hostkey_answer(state: State<'_, AppState>, id: u64, accept: bool) {
    if let Some(tx) = state.prompt.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(accept);
    }
}

// ----------------------------------------------------------------- terminal

/// Output is streamed as raw bytes (ArrayBuffer in JS), not JSON.
#[tauri::command]
async fn terminal_open(
    state: State<'_, AppState>,
    server_id: String,
    cols: u32,
    rows: u32,
    on_output: Channel<InvokeResponseBody>,
    persist: Option<String>,
    styled: Option<bool>,
) -> CmdResult<u64> {
    let s = session(&state, &server_id)?;
    let styled = styled.unwrap_or(false);
    // `persist`: run inside that session (nt-keeper if installed in ~/.nanotunnel,
    // else tmux/screen; attach, or create it). Closing this terminal only
    // detaches; the session keeps running. `styled`: the shell is
    // ~/.nanotunnel/shell/start.sh (falls back to the login shell, with a note).
    let cmd = match &persist {
        Some(name) if !ssh_core::persist::valid_name(name) => return Err("invalid session name".into()),
        Some(name) => Some(ssh_core::persist::attach_command_ex(name, cols, rows, styled)),
        None if styled => Some(ssh_core::nthome::styled_shell_command()),
        None => None,
    };
    let mut term = s.open_terminal_cmd(cols, rows, cmd.as_deref()).await.map_err(|e| e.to_string())?;
    let id = state.next_term.fetch_add(1, Ordering::Relaxed);
    state.reg.lock().unwrap().terminals.insert(id, term.input.clone());
    tokio::spawn(async move {
        while let Some(ev) = term.events.recv().await {
            let body = match ev {
                TerminalEvent::Output(bytes) => InvokeResponseBody::Raw(bytes),
                TerminalEvent::Exit(code) => InvokeResponseBody::Json(format!("{{\"exit\":{}}}", code.map_or("null".into(), |c| c.to_string()))),
            };
            if on_output.send(body).is_err() {
                break;
            }
        }
    });
    Ok(id)
}

#[tauri::command]
async fn terminal_write(state: State<'_, AppState>, id: u64, data: String) -> CmdResult<()> {
    let t = state.reg.lock().unwrap().terminals.get(&id).cloned();
    let Some(t) = t else { return rawterm::get(&state, id).ok_or("no such terminal")?.write(data.as_bytes()).await };
    t.write(data.as_bytes()).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn terminal_resize(state: State<'_, AppState>, id: u64, cols: u32, rows: u32) -> CmdResult<()> {
    let t = state.reg.lock().unwrap().terminals.get(&id).cloned();
    let Some(t) = t else { return rawterm::get(&state, id).ok_or("no such terminal")?.resize(cols, rows).await };
    t.resize(cols, rows).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn terminal_close(state: State<'_, AppState>, id: u64) -> CmdResult<()> {
    let t = state.reg.lock().unwrap().terminals.remove(&id);
    if let Some(t) = t {
        let _ = t.close().await;
    } else if let Some(t) = rawterm::remove(&state, id) {
        t.close().await;
    }
    Ok(())
}

// ------------------------------------------------------------------ monitor

// `async` so it runs on Tauri's Tokio runtime (the monitor spawns a task);
// a sync command would run on the GUI thread, which has no runtime.
#[tauri::command]
async fn monitor_start(state: State<'_, AppState>, server_id: String, mode: PollMode, on_event: Channel<MonitorEvent>) -> CmdResult<()> {
    let s = session(&state, &server_id)?;
    let (tx, mut rx) = tokio::sync::mpsc::channel(16);
    let handle = spawn_monitor(s, MonitorConfig::default(), mode, tx);
    // Replacing an existing handle drops (and stops) the old monitor.
    state.reg.lock().unwrap().monitors.insert(server_id, handle);
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if on_event.send(ev).is_err() {
                break;
            }
        }
    });
    Ok(())
}

/// Called by the UI on tab switches and window visibility changes.
#[tauri::command]
fn monitor_mode(state: State<'_, AppState>, server_id: String, mode: PollMode) {
    if let Some(m) = state.reg.lock().unwrap().monitors.get(&server_id) {
        m.set_mode(mode);
    }
}

#[tauri::command]
fn monitor_stop(state: State<'_, AppState>, server_id: String) {
    state.reg.lock().unwrap().monitors.remove(&server_id);
}

// ------------------------------------------------------------------ tunnels

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TunnelEntry {
    id: u64,
    status: ssh_core::tunnel::TunnelStatus,
}

#[tauri::command]
async fn tunnel_start(state: State<'_, AppState>, server_id: String, spec: ssh_core::tunnel::TunnelSpec) -> CmdResult<TunnelEntry> {
    let s = session(&state, &server_id)?;
    let t = s.start_tunnel(spec).await.map_err(|e| e.to_string())?;
    let id = state.next_term.fetch_add(1, Ordering::Relaxed);
    let status = t.status();
    state.reg.lock().unwrap().tunnels.insert(id, (server_id, t));
    Ok(TunnelEntry { id, status })
}

#[tauri::command]
fn tunnel_stop(state: State<'_, AppState>, id: u64) {
    state.reg.lock().unwrap().tunnels.remove(&id);
}

/// Local-only bookkeeping: polling this costs the server nothing.
#[tauri::command]
fn tunnel_list(state: State<'_, AppState>, server_id: String) -> Vec<TunnelEntry> {
    let reg = state.reg.lock().unwrap();
    let mut v: Vec<TunnelEntry> = reg
        .tunnels
        .iter()
        .filter(|(_, (sid, _))| sid == &server_id)
        .map(|(id, (_, t))| TunnelEntry { id: *id, status: t.status() })
        .collect();
    v.sort_by_key(|t| t.id);
    v
}

// ---------------------------------------------------------------------- app

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        // Opens links clicked in the terminal in the system browser (http/https/mailto only).
        .plugin(tauri_plugin_opener::init())
        .manage(procs::ProcsState::default())
        .manage(ai::AiState::default())
        .manage(ftp::FtpState::default())
        .setup(|app| {
            app.manage(AppState {
                reg: Mutex::new(Registry::default()),
                prompt: Arc::new(UiHostKeyPrompt {
                    app: app.handle().clone(),
                    next: AtomicU64::new(1),
                    pending: Mutex::new(HashMap::new()),
                }),
                next_term: AtomicU64::new(1),
            });
            updater::setup(app)?;
            Ok(())
        })
        // Native minimize detection. The webview's `visibilitychange` is not
        // reliable on every platform, and a missed pause means needless polling.
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Resized(_) | WindowEvent::Focused(_)) {
                let hidden = window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true);
                let _ = window.emit("window-hidden", hidden);
            }
        })
        .invoke_handler(tauri::generate_handler![
            ssh_connect,
            ssh_disconnect,
            hostkey_answer,
            terminal_open,
            terminal_write,
            terminal_resize,
            terminal_close,
            telnet::telnet_open,
            serial::serial_open,
            serial::serial_list_ports,
            monitor_start,
            monitor_mode,
            monitor_stop,
            servers::servers_load,
            servers::servers_save,
            snippets::snippets_load,
            snippets::snippets_save,
            snippets::snippets_import,
            snippets::snippets_write_file,
            snippets::broadcast_start,
            snippets::broadcast_stop,
            secrets::secrets_available,
            secrets::secret_get,
            secrets::secret_set,
            secrets::secret_delete,
            files::files_list,
            files::files_is_dir,
            files::files_mkdir,
            files::files_rename,
            files::files_remove,
            files::files_read_text,
            files::files_write_text,
            files::files_download,
            files::files_upload,
            files::files_remove_many,
            files::files_move_many,
            files::files_download_many,
            archive::files_extract,
            browser::browser_open,
            rdp::rdp_client,
            rdp::rdp_open,
            files::files_upload_many,
            files::files_cancel,
            files::files_chmod,
            ftp::ftp_connect,
            ftp::ftp_trust_cert,
            ftp::ftp_disconnect,
            ftp::ftp_list,
            ftp::ftp_is_dir,
            ftp::ftp_mkdir,
            ftp::ftp_rename,
            ftp::ftp_remove,
            ftp::ftp_chmod,
            ftp::ftp_read_text,
            ftp::ftp_write_text,
            ftp::ftp_download,
            ftp::ftp_upload,
            ftp::ftp_remove_many,
            ftp::ftp_move_many,
            ftp::ftp_download_many,
            ftp::ftp_upload_many,
            files::ssh_config_import,
            tunnel_start,
            tunnel_stop,
            tunnel_list,
            sysinfo::sysinfo_inventory,
            sysinfo::sysinfo_interfaces,
            sysinfo::sysinfo_processes,
            sysinfo::sysinfo_kill,
            sysinfo::sysinfo_services,
            sysinfo::sysinfo_service_status,
            admin::sudo_status,
            admin::sudo_set_password,
            admin::sudo_forget,
            admin::admin_service_action,
            admin::admin_disk_usage,
            admin::admin_updates_check,
            admin::admin_updates_run,
            admin::admin_firewall,
            docker::docker_status,
            docker::docker_containers,
            docker::docker_stats,
            docker::docker_action,
            docker::docker_inspect,
            docker::docker_logs,
            docker::docker_logs_follow,
            docker::docker_stream_stop,
            docker::docker_logs_download,
            docker::docker_images,
            docker::docker_image_remove,
            docker::docker_image_prune,
            docker::docker_df,
            docker::docker_volumes,
            docker::docker_networks,
            docker::docker_compose,
            logs::logs_discover,
            logs::logs_stat,
            logs::logs_tail,
            logs::logs_follow,
            logs::logs_journal_units,
            logs::logs_journal_view,
            logs::logs_journal_follow,
            logs::logs_stream_stop,
            logs::logs_download,
            cron::cron_load,
            cron::cron_save,
            cron::cron_preview,
            cron::cron_run,
            cron::cron_timers,
            alerts::alerts_load,
            alerts::alerts_save,
            alerts::alerts_server_install,
            alerts::alerts_server_uninstall,
            alerts::alerts_server_status,
            alerts::alerts_server_test,
            procs::procs_sample,
            ai::ai_key_status,
            ai::ai_key_set,
            ai::ai_key_delete,
            ai::ai_redact,
            ai::ai_ask,
            ai::ai_cancel,
            procs::procs_stop,
            persist::persist_list,
            persist::persist_kill,
            persist::persist_rename,
            persist::persist_peek,
            nthome::nthome_status,
            nthome::nthome_install,
            nthome::nthome_configure,
            nthome::nthome_remove,
            nthome::nthome_themes,
            keys::keys_list,
            keys::keys_generate,
            keys::keys_server_list,
            keys::keys_server_install,
            keys::keys_server_remove,
            backup::backup_export,
            backup::backup_preview,
            backup::backup_import,
            sync::sync_status,
            sync::sync_link_new,
            sync::sync_link_existing,
            sync::sync_unlink,
            sync::sync_show_code,
            sync::sync_now,
            localfile::local_write_text,
            serverio::servers_file_preview,
            serverio::servers_export_file,
            saf::files_download_android,
            updater::update_support,
            updater::update_check,
            updater::update_install,
        ])
        .build(tauri::generate_context!())
        .expect("error while building nanoTunnel");
    // Before any window/webview exists and before anything reads servers.json:
    // move the folders of the pre-rename bundle id (com.ops.workstation) over.
    migrate::legacy_app_dirs(&app);
    app.run(|_, _| {});
}
