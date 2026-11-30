//! Log viewer commands (thin wrappers over `ssh_core::logs`).
//!
//! Streams (file follow, journal follow) keep a stop sender in STREAMS;
//! `logs_stream_stop` (or the UI channel going away) ends them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use ssh_core::logs::{self, Discovery, DownloadResult, FollowEvent, JournalFilter, JournalView, LogSource, TailResult};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::oneshot;

use crate::{session, AppState, CmdResult};

static STREAMS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<()>>>> = LazyLock::new(Default::default);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn register() -> (u64, oneshot::Receiver<()>) {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    STREAMS.lock().unwrap().insert(id, tx);
    (id, rx)
}

fn unregister(id: u64) {
    STREAMS.lock().unwrap().remove(&id);
}

fn e(path: &str) -> impl Fn(ssh_core::Error) -> String + '_ {
    move |err| logs::friendly_error(&err, path)
}

#[tauri::command]
pub async fn logs_discover(state: State<'_, AppState>, server_id: String) -> CmdResult<Discovery> {
    session(&state, &server_id)?.logs_discover().await.map_err(e(logs::LOG_ROOT))
}

#[tauri::command]
pub async fn logs_stat(state: State<'_, AppState>, server_id: String, path: String) -> CmdResult<LogSource> {
    session(&state, &server_id)?.log_stat(&path).await.map_err(e(&path))
}

#[tauri::command]
pub async fn logs_tail(state: State<'_, AppState>, server_id: String, path: String, lines: usize) -> CmdResult<TailResult> {
    session(&state, &server_id)?.log_tail(&path, lines).await.map_err(e(&path))
}

/// Starts following `path` from byte offset `from` (the `size` of the last
/// tail). Returns a stream id for `logs_stream_stop`.
#[tauri::command]
pub async fn logs_follow(
    state: State<'_, AppState>,
    server_id: String,
    path: String,
    from: u64,
    on_event: Channel<FollowEvent>,
) -> CmdResult<u64> {
    let s = session(&state, &server_id)?;
    let (id, stop) = register();
    tokio::spawn(async move {
        s.log_follow(&path, from, stop, |ev| on_event.send(ev).is_ok()).await;
        unregister(id);
    });
    Ok(id)
}

#[tauri::command]
pub async fn logs_journal_units(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<String>> {
    session(&state, &server_id)?.journal_units().await.map_err(e("systemctl"))
}

#[tauri::command]
pub async fn logs_journal_view(
    state: State<'_, AppState>,
    server_id: String,
    filter: JournalFilter,
    lines: usize,
) -> CmdResult<JournalView> {
    session(&state, &server_id)?.journal_view(&filter, lines).await.map_err(e("journal"))
}

/// ONE `journalctl -f` for as long as the user follows; stopped by
/// `logs_stream_stop`, which closes the SSH channel.
#[tauri::command]
pub async fn logs_journal_follow(
    state: State<'_, AppState>,
    server_id: String,
    filter: JournalFilter,
    on_event: Channel<FollowEvent>,
) -> CmdResult<u64> {
    let s = session(&state, &server_id)?;
    // Validate before spawning so a bad filter is an error for the caller.
    logs::journal_command(&filter, 0, true).map_err(e("journal"))?;
    let (id, stop) = register();
    tokio::spawn(async move {
        let ch = on_event.clone();
        if let Err(err) = s.journal_follow(&filter, stop, move |ev| ch.send(ev).is_ok()).await {
            let _ = on_event.send(FollowEvent::Error { message: logs::friendly_error(&err, "journal"), permission: false });
            let _ = on_event.send(FollowEvent::Ended);
        }
        unregister(id);
    });
    Ok(id)
}

#[tauri::command]
pub async fn logs_stream_stop(id: u64) -> CmdResult<()> {
    if let Some(tx) = STREAMS.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
    Ok(())
}

/// Copies up to the last 50 MiB of `path` to `local` (picked with the save dialog).
#[tauri::command]
pub async fn logs_download(state: State<'_, AppState>, server_id: String, path: String, local: PathBuf) -> CmdResult<DownloadResult> {
    session(&state, &server_id)?.log_download(&path, &local).await.map_err(e(&path))
}
