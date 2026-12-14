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
    /// How to connect. Missing in old servers.json = SSH.
    #[serde(default)]
    pub protocol: Protocol,
    /// Line settings when `protocol` is serial (`host`/`user` unused then).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub serial: Option<SerialConfig>,
    /// FTP/FTPS options when `protocol` is ftp or ftps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ftp: Option<FtpOptions>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[default]
    Ssh,
    Telnet,
    Serial,
    Ftp,
    Ftps,
    /// Remote Desktop: opened in the system's RDP client (rdp.rs), optionally via `jump_via`.
    Rdp,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Parity {
    #[default]
    None,
    Even,
    Odd,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlowControl {
    #[default]
    None,
    Software,
    Hardware,
}

/// Serial line settings (like `screen /dev/ttyUSB0 115200` / PuTTY's serial page).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialConfig {
    pub path: String,
    pub baud: u32,
    /// 5, 6, 7 or 8.
    pub data_bits: u8,
    pub parity: Parity,
    /// 1 or 2.
    pub stop_bits: u8,
    pub flow: FlowControl,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FtpOptions {
    #[serde(default = "yes")]
    pub passive: bool,
    /// FTPS with TLS from the first byte (port 990) instead of AUTH TLS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implicit_tls: Option<bool>,
}

fn yes() -> bool {
    true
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

/// Held while servers.json is written, and by a sync round (sync.rs) for its whole
/// load → merge → save, so the two never interleave.
pub(crate) static LIST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[tauri::command]
pub fn servers_save(app: AppHandle, servers: Vec<ServerProfile>) -> Result<(), String> {
    let _g = LIST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    save_unlocked(&app, &servers)
}

/// [`servers_save`] for a caller that already holds [`LIST_LOCK`].
pub(crate) fn save_unlocked(app: &AppHandle, servers: &[ServerProfile]) -> Result<(), String> {
    let p = path(app)?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Write-then-rename so a crash never leaves a half-written file; owner-only (0600) on Unix.
    let data = serde_json::to_vec_pretty(&servers).map_err(|e| e.to_string())?;
    crate::backup::write_private(&p, &data).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_profiles_are_ssh_and_new_fields_round_trip() {
        let old: ServerProfile = serde_json::from_str(r#"{"id":"a","name":"A","host":"h","port":22,"user":"u"}"#).unwrap();
        assert_eq!(old.protocol, Protocol::Ssh);
        assert!(old.serial.is_none() && old.ftp.is_none());
        let s: ServerProfile = serde_json::from_str(
            r#"{"id":"b","name":"B","host":"","port":0,"user":"","protocol":"serial",
                "serial":{"path":"/dev/ttyUSB0","baud":9600,"dataBits":7,"parity":"odd","stopBits":2,"flow":"hardware"}}"#,
        )
        .unwrap();
        assert_eq!(s.protocol, Protocol::Serial);
        assert_eq!(s.serial.as_ref().unwrap().parity, Parity::Odd);
        let f: ServerProfile = serde_json::from_str(r#"{"id":"c","name":"C","host":"h","port":990,"user":"u","protocol":"ftps","ftp":{"passive":false,"implicitTls":true}}"#).unwrap();
        assert_eq!(f.ftp, Some(FtpOptions { passive: false, implicit_tls: Some(true) }));
        let back: ServerProfile = serde_json::from_value(serde_json::to_value(&s).unwrap()).unwrap();
        assert_eq!(back.serial, s.serial);
        assert_eq!(serde_json::to_value(&f).unwrap()["protocol"], "ftps");
    }
}
