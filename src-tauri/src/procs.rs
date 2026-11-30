//! "Usage by program" view: one `ProcWatch` (one idle bash on the server) per
//! server, started on the first `procs_sample` and closed by `procs_stop`, by
//! `ssh_disconnect`, or automatically after `IDLE` without a sample.
//! Kept out of the shared Registry on purpose.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ssh_core::procs::{ProcUsage, ProcWatch};
use tauri::State;

use crate::{session, AppState, CmdResult};

/// Close a watch nobody sampled for this long.
const IDLE: Duration = Duration::from_secs(30);
/// After a failure (e.g. no bash on the server), answer with the same error
/// for this long instead of starting a new exec on every poll.
const BACKOFF: Duration = Duration::from_secs(15);
const REAP_EVERY: Duration = Duration::from_secs(10);

enum Slot {
    Live { watch: Arc<tokio::sync::Mutex<ProcWatch>>, last: Instant },
    Failed { at: Instant, msg: String },
}

#[derive(Default)]
struct Inner {
    slots: HashMap<String, Slot>,
    reaper_running: bool,
}

#[derive(Default)]
pub struct ProcsState(Arc<Mutex<Inner>>);

impl ProcsState {
    /// Dropping the watch closes its channel (EOF), so the remote bash exits.
    pub fn remove(&self, server_id: &str) {
        let slot = self.0.lock().unwrap().slots.remove(server_id);
        drop(slot);
    }

    fn fail(&self, server_id: &str, msg: &str, watch: Option<&Arc<tokio::sync::Mutex<ProcWatch>>>) {
        let mut inner = self.0.lock().unwrap();
        // Only replace the slot this call used (a newer watch may have taken its place).
        let same = match (inner.slots.get(server_id), watch) {
            (Some(Slot::Live { watch: w, .. }), Some(mine)) => Arc::ptr_eq(w, mine),
            (Some(Slot::Live { .. }), None) => false,
            _ => true,
        };
        if same {
            inner.slots.insert(server_id.to_string(), Slot::Failed { at: Instant::now(), msg: msg.to_string() });
            spawn_reaper(&self.0, &mut inner);
        }
    }
}

/// Runs while there is anything to expire; exits when the map is empty.
/// Started and stopped under the map lock, so it can't be missed or doubled.
fn spawn_reaper(state: &Arc<Mutex<Inner>>, inner: &mut Inner) {
    if inner.reaper_running {
        return;
    }
    inner.reaper_running = true;
    let state = state.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(REAP_EVERY).await;
            let expired: Vec<Slot> = {
                let mut inner = state.lock().unwrap();
                let ids: Vec<String> = inner
                    .slots
                    .iter()
                    .filter(|(_, s)| match s {
                        Slot::Live { last, .. } => last.elapsed() >= IDLE,
                        Slot::Failed { at, .. } => at.elapsed() >= BACKOFF,
                    })
                    .map(|(id, _)| id.clone())
                    .collect();
                let gone = ids.iter().filter_map(|id| inner.slots.remove(id)).collect();
                if inner.slots.is_empty() {
                    inner.reaper_running = false;
                    drop(inner);
                    drop(gone);
                    return;
                }
                gone
            };
            drop(expired); // outside the lock; each Drop sends EOF + close
        }
    });
}

#[tauri::command]
pub async fn procs_sample(state: State<'_, AppState>, procs: State<'_, ProcsState>, server_id: String) -> CmdResult<ProcUsage> {
    let existing = {
        let mut inner = procs.0.lock().unwrap();
        match inner.slots.get_mut(&server_id) {
            Some(Slot::Live { watch, last }) => {
                *last = Instant::now();
                Some(watch.clone())
            }
            Some(Slot::Failed { at, msg }) if at.elapsed() < BACKOFF => return Err(msg.clone()),
            _ => None,
        }
    };
    let watch = match existing {
        Some(w) => w,
        None => {
            let s = session(&state, &server_id)?;
            let w = match ProcWatch::start(&s).await {
                Ok(w) => Arc::new(tokio::sync::Mutex::new(w)),
                Err(e) => {
                    let msg = e.to_string();
                    procs.fail(&server_id, &msg, None);
                    return Err(msg);
                }
            };
            let mut inner = procs.0.lock().unwrap();
            // A concurrent call may have started one meanwhile: keep that one (ours drops and closes).
            let w = match inner.slots.get(&server_id) {
                Some(Slot::Live { watch, .. }) => watch.clone(),
                _ => {
                    inner.slots.insert(server_id.clone(), Slot::Live { watch: w.clone(), last: Instant::now() });
                    w
                }
            };
            spawn_reaper(&procs.0, &mut inner);
            w
        }
    };
    let r = watch.lock().await.sample().await;
    r.map_err(|e| {
        let msg = e.to_string();
        procs.fail(&server_id, &msg, Some(&watch));
        msg
    })
}

/// Closes the watch now (the UI left the view).
#[tauri::command]
pub async fn procs_stop(procs: State<'_, ProcsState>, server_id: String) -> CmdResult<()> {
    procs.remove(&server_id);
    Ok(())
}
