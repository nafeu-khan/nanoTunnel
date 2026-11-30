//! Cron job commands. All logic (parsing, scheduling, editing) lives in
//! ssh-core::cron; these are thin wrappers. Nothing here runs on a timer.

use ssh_core::cron::{self, CronChange, CronOverview, EnvVar, Preview, RunResult, Timer, UserCrontab};
use tauri::State;

use crate::{session, AppState, CmdResult};

fn e(err: cron::CronError) -> String {
    err.to_string()
}

/// User crontab (one exec) + read-only system jobs (SFTP reads).
#[tauri::command]
pub async fn cron_load(state: State<'_, AppState>, server_id: String) -> CmdResult<CronOverview> {
    session(&state, &server_id)?.cron_load().await.map_err(e)
}

/// Apply one change to the crontab the UI loaded (`base` = its exact text).
/// Refused with "Crontab changed on the server — reload" if it differs now.
#[tauri::command]
pub async fn cron_save(state: State<'_, AppState>, server_id: String, base: String, change: CronChange) -> CmdResult<UserCrontab> {
    session(&state, &server_id)?.cron_save(&base, &change).await.map_err(e)
}

/// Validate an expression and describe it; `now`/`offset` = server clock.
/// Pure computation: no server traffic.
#[tauri::command]
pub fn cron_preview(expr: String, now: i64, offset: i32) -> Preview {
    cron::preview(&expr, now, offset)
}

/// Run a job's command now (sh -c, 300 s limit).
#[tauri::command]
pub async fn cron_run(state: State<'_, AppState>, server_id: String, command: String, env: Vec<EnvVar>) -> CmdResult<RunResult> {
    session(&state, &server_id)?.cron_run(&command, &env).await.map_err(e)
}

/// `systemctl list-timers --all` (one exec, on demand).
#[tauri::command]
pub async fn cron_timers(state: State<'_, AppState>, server_id: String) -> CmdResult<Vec<Timer>> {
    session(&state, &server_id)?.cron_timers().await.map_err(e)
}
