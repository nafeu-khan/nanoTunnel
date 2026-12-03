//! Saved server profiles (servers.json in the app data folder). Contains **no
//! secrets**: passwords/passphrases live only in the OS keychain (secrets.rs).

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// Path to a private key file; `None` means password auth.
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    /// Log in with the keys of a running SSH agent (no password/passphrase asked).
    #[serde(default)]
    pub use_agent: bool,
    /// Id of another saved server to connect through (like `ssh -J`).
    #[serde(default)]
    pub jump_via: Option<String>,
    /// Saved port forwards, started from the Tunnels tab.
    #[serde(default)]
    pub tunnels: Vec<ssh_core::tunnel::TunnelSpec>,
    /// New shells start ~/.nanotunnel/shell/start.sh (the opt-in styled shell).
    #[serde(default)]
    pub styled_shell: bool,
}

fn path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("servers.json"))
}

#[tauri::command]
pub fn servers_load(app: AppHandle) -> Result<Vec<ServerProfile>, String> {
    match std::fs::read_to_string(path(&app)?) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn servers_save(app: AppHandle, servers: Vec<ServerProfile>) -> Result<(), String> {
    let p = path(&app)?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Write-then-rename so a crash never leaves a half-written file.
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&servers).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(tmp, p).map_err(|e| e.to_string())
}
