//! SSH key manager: make ed25519 keys, list the keys on this computer, and
//! add/list/remove keys in a connected server's ~/.ssh/authorized_keys.
//! The server work is in `ssh_core::authkeys`; everything here is local files.
//!
//! App-made keys live in `<app data>/keys/` (folder 0700, private keys 0600).
//! `~/.ssh` is only read (the `*.pub` files), never written.

use std::path::{Path, PathBuf};

use serde::Serialize;
use ssh_core::authkeys::{self, ServerKeys};
use tauri::{AppHandle, Manager, State};

use crate::{session, AppState, CmdResult};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalKey {
    /// File name without `.pub`.
    name: String,
    /// The private key next to the .pub file, if there is one.
    private_path: Option<String>,
    public_path: String,
    #[serde(flatten)]
    info: authkeys::PublicKeyInfo,
    /// "app" (made by nanoTunnel) or "ssh" (~/.ssh).
    source: &'static str,
    /// The private key asks for a passphrase (`None`: unknown format).
    encrypted: Option<bool>,
}

fn keys_dir(app: &AppHandle) -> CmdResult<PathBuf> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("keys"))
}

fn read_dir_keys(dir: &Path, source: &'static str, out: &mut Vec<LocalKey>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut found: Vec<LocalKey> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_str()?.strip_suffix(".pub")?.to_string();
            // Small files only: a .pub is one line.
            if e.metadata().ok()?.len() > 16 * 1024 {
                return None;
            }
            let info = authkeys::describe_public_key(std::fs::read_to_string(&p).ok()?.trim()).ok()?;
            let private = p.with_file_name(&name);
            let (private_path, encrypted) = match std::fs::read_to_string(&private) {
                Ok(text) => (Some(private.display().to_string()), authkeys::private_key_encrypted(&text)),
                Err(_) if private.exists() => (Some(private.display().to_string()), None),
                Err(_) => (None, None),
            };
            Some(LocalKey { name, private_path, public_path: p.display().to_string(), info, source, encrypted })
        })
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    out.extend(found);
}

/// App keys first, then ~/.ssh/*.pub.
#[tauri::command]
pub fn keys_list(app: AppHandle) -> CmdResult<Vec<LocalKey>> {
    let mut out = Vec::new();
    read_dir_keys(&keys_dir(&app)?, "app", &mut out);
    if let Ok(home) = app.path().home_dir() {
        read_dir_keys(&home.join(".ssh"), "ssh", &mut out);
    }
    Ok(out)
}

fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 64 && !n.starts_with('.') && n.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
}

/// Creates `path` with `mode`, refusing to replace an existing file.
fn write_new(path: &Path, data: &str, mode: u32) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, mode);
    #[cfg(not(unix))]
    let _ = mode;
    let mut f = o.open(path)?;
    f.write_all(data.as_bytes())?;
    f.sync_all()
}

/// Makes an ed25519 key pair. `path` (from a save dialog) wins over `name`
/// (a file in the app's keys folder). Never overwrites an existing key.
#[tauri::command]
pub async fn keys_generate(
    app: AppHandle,
    name: Option<String>,
    path: Option<String>,
    comment: String,
    passphrase: Option<String>,
) -> CmdResult<LocalKey> {
    let (private, source) = match path.filter(|p| !p.trim().is_empty()) {
        Some(p) => (PathBuf::from(p), "ssh"),
        None => {
            let name = name.unwrap_or_else(|| "id_ed25519".into());
            if !valid_name(&name) {
                return Err("use letters, digits, '.', '_' or '-' for the key name".into());
            }
            let dir = keys_dir(&app)?;
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
            }
            (dir.join(name), "app")
        }
    };
    let mut public = private.clone().into_os_string();
    public.push(".pub");
    let public = PathBuf::from(public);
    for p in [&private, &public] {
        if p.exists() {
            return Err(format!("{} already exists; pick another name", p.display()));
        }
    }
    // ed25519 generation is instant, but the passphrase KDF (bcrypt-pbkdf) takes a moment.
    let (priv_text, pub_line) =
        tauri::async_runtime::spawn_blocking(move || authkeys::generate_ed25519(&comment, passphrase.as_deref()))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    write_new(&private, &priv_text, 0o600).map_err(|e| format!("could not write {}: {e}", private.display()))?;
    if let Err(e) = write_new(&public, &format!("{pub_line}\n"), 0o644) {
        let _ = std::fs::remove_file(&private);
        return Err(format!("could not write {}: {e}", public.display()));
    }
    let info = authkeys::describe_public_key(&pub_line).map_err(|e| e.to_string())?;
    let encrypted = authkeys::private_key_encrypted(&priv_text);
    Ok(LocalKey {
        name: private.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        private_path: Some(private.display().to_string()),
        public_path: public.display().to_string(),
        info,
        source,
        encrypted,
    })
}

/// "Keys on this server": one SFTP read (or one `cat` without SFTP).
#[tauri::command]
pub async fn keys_server_list(state: State<'_, AppState>, server_id: String) -> CmdResult<ServerKeys> {
    let s = session(&state, &server_id)?;
    authkeys::list(&s).await.map_err(|e| e.to_string())
}

/// Adds the key to ~/.ssh/authorized_keys. `false`: it was already there.
#[tauri::command]
pub async fn keys_server_install(state: State<'_, AppState>, server_id: String, public_key: String) -> CmdResult<bool> {
    let s = session(&state, &server_id)?;
    authkeys::install(&s, &public_key).await.map_err(|e| e.to_string())
}

/// Removes one line, if it still reads `raw`. The session's own key is refused.
#[tauri::command]
pub async fn keys_server_remove(state: State<'_, AppState>, server_id: String, line: usize, raw: String) -> CmdResult<()> {
    let s = session(&state, &server_id)?;
    authkeys::remove(&s, line, &raw).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert!(valid_name("id_ed25519_work"));
        assert!(!valid_name("../x"));
        assert!(!valid_name(".hidden"));
        assert!(!valid_name("a b"));
    }

    #[test]
    fn lists_pub_files_with_private_key_state() {
        let dir = std::env::temp_dir().join(format!("nt-keys-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (priv_text, pub_line) = authkeys::generate_ed25519("c", Some("pw")).unwrap();
        write_new(&dir.join("k1"), &priv_text, 0o600).unwrap();
        write_new(&dir.join("k1.pub"), &pub_line, 0o644).unwrap();
        std::fs::write(dir.join("broken.pub"), "nope").unwrap();
        assert!(write_new(&dir.join("k1"), "x", 0o600).is_err(), "must not overwrite");
        let mut v = Vec::new();
        read_dir_keys(&dir, "app", &mut v);
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].name, "k1");
        assert_eq!(v[0].encrypted, Some(true));
        assert!(v[0].info.fingerprint.starts_with("SHA256:"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.join("k1")).unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
