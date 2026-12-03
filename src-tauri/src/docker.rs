//! Docker management commands: thin wrappers over `ssh_core::docker`.
//! Every command is one on-demand `docker` CLI call; nothing runs on a timer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};

use ssh_core::docker::{
    CommandOutput, ComposeAction, Container, ContainerAction, ContainerDetail, ContainerStats, DfRow, DockerError,
    DockerStatus, Image, Network, Volume,
};
use tauri::ipc::Channel;
use tauri::State;
use tokio::sync::oneshot;

use crate::{session, AppState, CmdResult};

fn e(err: DockerError) -> String {
    err.to_string()
}

/// Running `docker logs -f` streams: id → stop signal (dropping it stops too).
static STREAMS: LazyLock<Mutex<HashMap<u64, oneshot::Sender<()>>>> = LazyLock::new(Default::default);
static NEXT_STREAM: AtomicU64 = AtomicU64::new(1);

#[tauri::command]
pub async fn docker_status(state: State<'_, AppState>, server_id: String) -> CmdResult<DockerStatus> {
    session(&state, &server_id)?.docker_status().await.map_err(e)
}

#[tauri::command]
pub async fn docker_containers(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Container>> {
    session(&state, &server_id)?.docker_containers().await.map_err(e)
}

#[tauri::command]
pub async fn docker_stats(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<ContainerStats>> {
    session(&state, &server_id)?.docker_stats().await.map_err(e)
}

/// `action`: start | stop | restart | pause | unpause | remove
#[tauri::command]
pub async fn docker_action(state: State<'_, AppState>, server_id: String, id: String, action: ContainerAction) -> CmdResult<()> {
    session(&state, &server_id)?.docker_action(&id, action).await.map_err(e)
}

#[tauri::command]
pub async fn docker_inspect(state: State<'_, AppState>, server_id: String, id: String) -> CmdResult<ContainerDetail> {
    session(&state, &server_id)?.docker_inspect(&id).await.map_err(e)
}

#[tauri::command]
pub async fn docker_logs(state: State<'_, AppState>, server_id: String, id: String, tail: u32) -> CmdResult<String> {
    session(&state, &server_id)?.docker_logs(&id, tail).await.map_err(e)
}

/// Starts `docker logs -f --tail 0`; batches of new lines arrive on `on_lines`.
/// Returns a stream id for `docker_stream_stop`.
#[tauri::command]
pub async fn docker_logs_follow(
    state: State<'_, AppState>,
    server_id: String,
    id: String,
    on_lines: Channel<Vec<String>>,
) -> CmdResult<u64> {
    let s = session(&state, &server_id)?;
    if !ssh_core::docker::valid_container(&id) {
        return Err(format!("invalid container id: {id:?}"));
    }
    let sid = NEXT_STREAM.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    STREAMS.lock().unwrap().insert(sid, tx);
    tokio::spawn(async move {
        let res = s.docker_follow_logs(&id, rx, |lines| on_lines.send(lines).is_ok()).await;
        if let Err(err) = res {
            let _ = on_lines.send(vec![format!("[nanotunnel] log stream failed: {err}")]);
        }
        // Empty batch = the stream has ended (stopped, or the container went away).
        let _ = on_lines.send(vec![]);
        STREAMS.lock().unwrap().remove(&sid);
    });
    Ok(sid)
}

#[tauri::command]
pub async fn docker_stream_stop(id: u64) -> CmdResult<()> {
    if let Some(tx) = STREAMS.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
    Ok(())
}

/// Write the container's whole log to `local` (chosen with the save dialog).
#[tauri::command]
pub async fn docker_logs_download(state: State<'_, AppState>, server_id: String, id: String, local: PathBuf) -> CmdResult<u64> {
    session(&state, &server_id)?.docker_logs_download(&id, &local).await.map_err(e)
}

#[tauri::command]
pub async fn docker_images(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Image>> {
    session(&state, &server_id)?.docker_images().await.map_err(e)
}

#[tauri::command]
pub async fn docker_image_remove(state: State<'_, AppState>, server_id: String, image: String) -> CmdResult<()> {
    session(&state, &server_id)?.docker_image_remove(&image).await.map_err(e)
}

#[tauri::command]
pub async fn docker_image_prune(state: State<'_, AppState>, server_id: String) -> CmdResult<CommandOutput> {
    session(&state, &server_id)?.docker_image_prune().await.map_err(e)
}

#[tauri::command]
pub async fn docker_df(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<DfRow>> {
    session(&state, &server_id)?.docker_df().await.map_err(e)
}

#[tauri::command]
pub async fn docker_volumes(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Volume>> {
    session(&state, &server_id)?.docker_volumes().await.map_err(e)
}

#[tauri::command]
pub async fn docker_networks(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Network>> {
    session(&state, &server_id)?.docker_networks().await.map_err(e)
}

/// `action`: up | down | restart | pull
#[tauri::command]
pub async fn docker_compose(
    state: State<'_, AppState>,
    server_id: String,
    project: String,
    working_dir: Option<String>,
    config_files: Vec<String>,
    action: ComposeAction,
) -> CmdResult<CommandOutput> {
    session(&state, &server_id)?
        .docker_compose(&project, working_dir.as_deref(), &config_files, action)
        .await
        .map_err(e)
}
