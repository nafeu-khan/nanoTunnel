//! Snippets (saved commands, snippets.json in the app data folder) and
//! "Run on servers" (one streamed exec per server on its open connection).
//!
//! Snippets never touch a server: they are only typed into a terminal or run
//! when the user asks. Running streams keep a stop sender in RUNS; the stop
//! button (`broadcast_stop`) or the UI channel going away ends them.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ssh_core::broadcast::{ExecEvent, ExecOptions, DEFAULT_CAP};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;

use crate::{session, AppState, CmdResult};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Server ids this snippet is meant for; empty means every server.
    #[serde(default)]
    pub servers: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("snippets.json"))
}

/// `None` when the file does not exist yet (the UI then offers starter examples).
#[tauri::command]
pub fn snippets_load(app: AppHandle) -> CmdResult<Option<Vec<Snippet>>> {
    match std::fs::read_to_string(path(&app)?) {
        Ok(s) => serde_json::from_str(&s).map(Some).map_err(|e| format!("snippets.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn snippets_save(app: AppHandle, snippets: Vec<Snippet>) -> CmdResult<()> {
    let p = path(&app)?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Write-then-rename so a crash never leaves a half-written file.
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&snippets).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, p).map_err(|e| e.to_string())
}

/// Reads snippets from a file the user picked (an export from this or another
/// install). Accepts a bare list or `{ "snippets": [...] }`.
#[tauri::command]
pub fn snippets_import(path: PathBuf) -> CmdResult<Vec<Snippet>> {
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum File {
        List(Vec<Snippet>),
        Wrapped { snippets: Vec<Snippet> },
    }
    match serde_json::from_str::<File>(&text) {
        Ok(File::List(v)) | Ok(File::Wrapped { snippets: v }) => Ok(v),
        Err(e) => Err(format!("not a snippets file: {e}")),
    }
}

/// Writes text to a file the user picked with the save dialog (snippet export,
/// "Run on servers" output).
#[tauri::command]
pub fn snippets_write_file(path: PathBuf, text: String) -> CmdResult<()> {
    std::fs::write(path, text).map_err(|e| e.to_string())
}

// ------------------------------------------------------------ run on servers

static RUNS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<()>>>> = LazyLock::new(Default::default);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Starts `command` on one server; the UI calls this once per picked server, so
/// they all run in parallel. Returns a run id for `broadcast_stop`.
#[tauri::command]
pub async fn broadcast_start(
    state: State<'_, AppState>,
    server_id: String,
    command: String,
    timeout_secs: Option<u64>,
    cap_bytes: Option<usize>,
    on_event: Channel<ExecEvent>,
) -> CmdResult<u64> {
    let s = session(&state, &server_id)?;
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, stop) = oneshot::channel();
    RUNS.lock().unwrap().insert(id, tx);
    let opts = ExecOptions {
        timeout: timeout_secs.filter(|&t| t > 0).map(Duration::from_secs),
        cap: cap_bytes.unwrap_or(DEFAULT_CAP).clamp(1024, 64 << 20),
    };
    tokio::spawn(async move {
        let ch = on_event.clone();
        if let Err(e) = s.exec_stream(&command, opts, stop, move |ev| ch.send(ev).is_ok()).await {
            let _ = on_event.send(ExecEvent::Output { stream: ssh_core::broadcast::Stream::Err, text: format!("{e}\n") });
            let _ = on_event.send(ExecEvent::Done(ssh_core::broadcast::ExecSummary {
                code: None,
                signal: None,
                reason: ssh_core::broadcast::EndReason::Closed,
                ms: 0,
                bytes: 0,
                truncated: false,
            }));
        }
        RUNS.lock().unwrap().remove(&id);
    });
    Ok(id)
}

#[tauri::command]
pub fn broadcast_stop(id: u64) -> CmdResult<()> {
    if let Some(tx) = RUNS.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
    Ok(())
}
