//! Alerts: settings persistence (`alerts.json`) and the on-server commands.
//! Rule evaluation for "In app" mode lives in the frontend
//! (src/features/alerts/engine.ts); the server-side script in ssh-core.

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use ssh_core::alerts::{AlertStatus, ServerAlertConfig, TestResult};
use tauri::{AppHandle, Manager, State};

use crate::{session, AppState, CmdResult};

const HISTORY_MAX: usize = 300;

/// ssh-core reports its own alert errors as io errors; drop the "io: " prefix for the UI.
fn e(err: ssh_core::Error) -> String {
    let s = err.to_string();
    s.strip_prefix("io: ").map(str::to_string).unwrap_or(s)
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Rule {
    pub enabled: bool,
    pub threshold: f64,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Global {
    /// "off" | "app" | "server" | "both"
    pub default_mode: String,
    pub channels: ssh_core::alerts::Channels,
    /// Rule key (cpu, mem, swap, load, disk, down) → rule. Missing keys use built-in defaults.
    pub default_rules: BTreeMap<String, Rule>,
    pub cooldown_min: u32,
}

impl Default for Global {
    fn default() -> Self {
        Self {
            default_mode: "app".into(),
            channels: Default::default(),
            default_rules: BTreeMap::new(),
            cooldown_min: 10,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PerServer {
    /// None = use the global default.
    pub mode: Option<String>,
    pub rules: BTreeMap<String, Rule>,
    pub server_interval: Option<u32>,
    /// Fingerprint of the config last installed on the server (to show "update needed").
    pub installed_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryEvent {
    pub id: String,
    /// Unix milliseconds.
    pub time: f64,
    pub server_id: String,
    pub server_name: String,
    pub rule: String,
    pub label: String,
    pub value: Option<f64>,
    pub threshold: Option<f64>,
    /// "fired" | "recovered"
    pub status: String,
    /// "app" | "server"
    pub source: String,
    pub detail: Option<String>,
}

impl Default for HistoryEvent {
    fn default() -> Self {
        Self {
            id: String::new(),
            time: 0.0,
            server_id: String::new(),
            server_name: String::new(),
            rule: String::new(),
            label: String::new(),
            value: None,
            threshold: None,
            status: "fired".into(),
            source: "app".into(),
            detail: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AlertsSettings {
    pub global: Global,
    pub per_server: BTreeMap<String, PerServer>,
    pub history: Vec<HistoryEvent>,
}

/// Serialises saves (the engine appends history while the settings UI may save).
static WRITE: Mutex<()> = Mutex::new(());

fn path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("alerts.json"))
}

/// Write-then-rename; on unix the file is created 0600 because it holds
/// webhook URLs and bot tokens.
fn write_private(p: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = p.with_extension("json.tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, p)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[tauri::command]
pub fn alerts_load(app: AppHandle) -> CmdResult<AlertsSettings> {
    match std::fs::read_to_string(path(&app)?) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("alerts.json: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(AlertsSettings::default()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn alerts_save(app: AppHandle, mut settings: AlertsSettings) -> CmdResult<()> {
    if settings.history.len() > HISTORY_MAX {
        let cut = settings.history.len() - HISTORY_MAX;
        settings.history.drain(..cut);
    }
    let p = path(&app)?;
    let data = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    write_private(&p, &data).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn alerts_server_install(
    state: State<'_, AppState>,
    server_id: String,
    config: ServerAlertConfig,
) -> CmdResult<AlertStatus> {
    ssh_core::alerts::validate(&config)?;
    let s = session(&state, &server_id)?;
    s.alerts_install(&config).await.map_err(e)
}

#[tauri::command]
pub async fn alerts_server_uninstall(state: State<'_, AppState>, server_id: String) -> CmdResult<()> {
    session(&state, &server_id)?.alerts_uninstall().await.map_err(e)
}

#[tauri::command]
pub async fn alerts_server_status(state: State<'_, AppState>, server_id: String) -> CmdResult<AlertStatus> {
    session(&state, &server_id)?.alerts_status().await.map_err(e)
}

#[tauri::command]
pub async fn alerts_server_test(
    state: State<'_, AppState>,
    server_id: String,
    config: ServerAlertConfig,
) -> CmdResult<TestResult> {
    ssh_core::alerts::validate(&config)?;
    session(&state, &server_id)?.alerts_test(&config).await.map_err(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_partial_json_with_defaults() {
        let s: AlertsSettings = serde_json::from_str(r#"{"global":{"defaultMode":"both"},"perServer":{"a":{"mode":null}}}"#).unwrap();
        assert_eq!(s.global.default_mode, "both");
        assert_eq!(s.global.cooldown_min, 10);
        assert!(s.per_server["a"].mode.is_none());
        assert!(s.history.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn private_write_is_0600() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("nanotunnel-alerts-json-{}", std::process::id()));
        let p = d.join("alerts.json");
        write_private(&p, b"{}").unwrap();
        write_private(&p, b"{\"a\":1}").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"a\":1}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
