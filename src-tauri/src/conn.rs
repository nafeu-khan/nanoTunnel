//! Notices when an established connection ends without the user asking
//! (network drop, server restart, keepalive timeout) and tells the UI, which
//! then reconnects with backoff (src/reconnect.ts). Waiting is purely local:
//! nothing is sent to the server.

use ssh_core::SshSession;
use tauri::{AppHandle, Emitter, Manager};

use crate::AppState;

pub(crate) fn watch_drop(app: AppHandle, server_id: String, s: SshSession) {
    tauri::async_runtime::spawn(async move {
        s.closed().await;
        let state = app.state::<AppState>();
        // `ssh_disconnect` removes the session before closing it, and a newer
        // connection may already have replaced this one: neither is a drop.
        let dropped = {
            let mut reg = state.reg.lock().unwrap();
            if !reg.sessions.get(&server_id).is_some_and(|cur| cur.same(&s)) {
                return;
            }
            // Everything on the dead connection is dead too; clear it so a
            // reconnect starts from a clean slate (tunnels free their ports).
            reg.sessions.remove(&server_id);
            reg.monitors.remove(&server_id);
            reg.tunnels.retain(|_, (sid, _)| sid != &server_id);
            true
        };
        if dropped {
            app.state::<crate::procs::ProcsState>().remove(&server_id);
            tracing::info!("connection to {} dropped", s.label());
            let _ = app.emit("ssh-dropped", server_id);
        }
    });
}
