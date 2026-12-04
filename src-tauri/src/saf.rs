//! Android downloads. Apps can't write to shared storage by path, and the system "save as"
//! picker returns a `content://` URI rather than a path. So the file is downloaded into the
//! app's cache with the normal SFTP download, then copied to the URI (or into the public
//! Downloads folder via MediaStore) by SafFiles.kt, and the cache copy is removed.
//! On desktop the File manager writes straight to the picked path (`files_download`).

use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::{AppState, CmdResult};

/// Same shape as the File manager's transfer progress (`files::Progress`).
#[derive(Clone, serde::Serialize)]
pub struct Progress {
    done: u64,
    total: u64,
}

/// `target`: a `content://` URI from the save picker, or `None` for the public Downloads folder.
/// Returns where the file ended up (the URI).
#[tauri::command]
pub async fn files_download_android(
    app: AppHandle,
    state: State<'_, AppState>,
    server_id: String,
    remote: String,
    target: Option<String>,
    on_progress: Channel<Progress>,
) -> CmdResult<String> {
    #[cfg(target_os = "android")]
    {
        imp::download(app, state, server_id, remote, target, on_progress).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, state, server_id, remote, target, on_progress);
        Err("only used on Android".into())
    }
}

#[cfg(target_os = "android")]
mod imp {
    use super::*;
    use crate::session;
    use std::time::{Duration, Instant};
    use tauri::Manager;

    pub async fn download(
        app: AppHandle,
        state: State<'_, AppState>,
        server_id: String,
        remote: String,
        target: Option<String>,
        on_progress: Channel<Progress>,
    ) -> CmdResult<String> {
        let name = remote.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("download").to_string();
        let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("downloads");
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        // A unique name per download: two downloads of files with the same name may run at once.
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let tmp = dir.join(format!("{stamp}-{name}"));

        let mut last = Instant::now() - Duration::from_secs(1);
        let ch = on_progress.clone();
        let progress = move |done: u64, total: u64| {
            if done >= total || last.elapsed() >= Duration::from_millis(100) {
                last = Instant::now();
                let _ = ch.send(Progress { done, total });
            }
        };
        let res = async {
            session(&state, &server_id)?.download(&remote, &tmp, progress).await.map_err(|e| e.to_string())?;
            let path = tmp.to_string_lossy().into_owned();
            tauri::async_runtime::spawn_blocking(move || match target {
                Some(uri) => crate::android_jni::copy_to_uri(&path, &uri).map(|()| uri),
                None => crate::android_jni::save_to_downloads(&path, &name),
            })
            .await
            .map_err(|e| e.to_string())?
        }
        .await;
        tokio::fs::remove_file(&tmp).await.ok();
        res
    }
}
