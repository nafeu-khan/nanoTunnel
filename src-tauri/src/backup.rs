//! Encrypted backup of the server list (`*.ntbackup`): servers.json and, only
//! when the user ticks the box, the saved passwords/passphrases from the OS
//! keychain. One file, sealed with a passphrase.
//!
//! File format (all integers little-endian):
//! ```text
//! "NTBK1"            5 bytes  magic; the trailing digit is the format version
//! m_cost u32         Argon2id memory in KiB
//! t_cost u32         Argon2id iterations
//! p_cost u32         Argon2id lanes
//! salt   16 bytes
//! nonce  12 bytes
//! ciphertext         AES-256-GCM of the JSON payload, 16-byte tag at the end
//! ```
//! The whole header is the AEAD's associated data, so changing any header byte
//! (e.g. weaker KDF settings) makes decryption fail like a wrong passphrase.
//! AES-256-GCM rather than XChaCha20-Poly1305 because its crate is already in
//! the build (russh); a random 96-bit nonce is fine for one message per key, and
//! every file gets a fresh salt, so a fresh key.

use std::collections::BTreeMap;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::servers::{self, ServerProfile};

const MAGIC: &[u8; 5] = b"NTBK1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const HEADER_LEN: usize = MAGIC.len() + 12 + SALT_LEN + NONCE_LEN;
const TAG_LEN: usize = 16;
/// Never ask for more than 1 GiB while opening a file, whatever its header says.
const MAX_M_COST: u32 = 1024 * 1024;
const MAX_T_COST: u32 = 64;
const MAX_P_COST: u32 = 16;
const MIN_PASSPHRASE: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Kdf {
    pub m_cost: u32,
    pub t_cost: u32,
    pub p_cost: u32,
}

/// 64 MiB, 3 passes: about half a second on a laptop, expensive to brute-force.
pub const DEFAULT_KDF: Kdf = Kdf { m_cost: 64 * 1024, t_cost: 3, p_cost: 1 };

#[derive(Debug, PartialEq, Eq)]
pub enum OpenError {
    NotBackup,
    NewerFormat,
    /// Wrong passphrase or a damaged file: AES-GCM cannot tell which.
    Decrypt,
    Damaged(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::NotBackup => f.write_str("this is not a nanoTunnel backup file"),
            OpenError::NewerFormat => f.write_str("this backup was made by a newer nanoTunnel; update the app to open it"),
            OpenError::Decrypt => f.write_str("wrong passphrase, or the file is damaged"),
            OpenError::Damaged(why) => write!(f, "the backup file is damaged ({why})"),
        }
    }
}

fn derive_key(pass: &str, salt: &[u8], kdf: Kdf) -> Result<[u8; 32], String> {
    let params = argon2::Params::new(kdf.m_cost, kdf.t_cost, kdf.p_cost, Some(32)).map_err(|e| e.to_string())?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    argon.hash_password_into(pass.as_bytes(), salt, &mut key).map_err(|e| e.to_string())?;
    Ok(key)
}

/// Encrypts `plain` into a complete `.ntbackup` file.
pub fn seal(plain: &[u8], pass: &str, kdf: Kdf) -> Result<Vec<u8>, String> {
    let mut rng = rand::rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce);
    let mut out = Vec::with_capacity(HEADER_LEN + plain.len() + TAG_LEN);
    out.extend_from_slice(MAGIC);
    for v in [kdf.m_cost, kdf.t_cost, kdf.p_cost] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    let key = derive_key(pass, &salt, kdf)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
    let ct = cipher
        .encrypt(&aes_gcm::Nonce::from(nonce), Payload { msg: plain, aad: &out })
        .map_err(|_| "encryption failed".to_string())?;
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Decrypts a `.ntbackup` file.
pub fn open(data: &[u8], pass: &str) -> Result<Vec<u8>, OpenError> {
    if data.len() < MAGIC.len() || &data[..4] != b"NTBK" {
        return Err(OpenError::NotBackup);
    }
    if &data[..MAGIC.len()] != MAGIC {
        return Err(OpenError::NewerFormat);
    }
    if data.len() < HEADER_LEN + TAG_LEN {
        return Err(OpenError::Damaged("too short".into()));
    }
    let u32_at = |i: usize| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
    let kdf = Kdf { m_cost: u32_at(5), t_cost: u32_at(9), p_cost: u32_at(13) };
    if kdf.m_cost > MAX_M_COST || kdf.t_cost == 0 || kdf.t_cost > MAX_T_COST || kdf.p_cost == 0 || kdf.p_cost > MAX_P_COST {
        return Err(OpenError::Damaged("bad key-derivation settings".into()));
    }
    let salt = &data[17..17 + SALT_LEN];
    let nonce: [u8; NONCE_LEN] = data[17 + SALT_LEN..HEADER_LEN].try_into().unwrap();
    let key = derive_key(pass, salt, kdf).map_err(OpenError::Damaged)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| OpenError::Damaged(e.to_string()))?;
    cipher
        .decrypt(&aes_gcm::Nonce::from(nonce), Payload { msg: &data[HEADER_LEN..], aad: &data[..HEADER_LEN] })
        .map_err(|_| OpenError::Decrypt)
}

/// What is inside the encrypted part.
#[derive(Serialize, Deserialize)]
pub struct Contents {
    pub app: String,
    /// Unix seconds.
    pub created: u64,
    pub servers: Vec<ServerProfile>,
    /// server id → saved password / key passphrase. Empty unless the user opted in.
    #[serde(default)]
    pub secrets: BTreeMap<String, String>,
}

fn decode(data: &[u8], pass: &str) -> Result<Contents, String> {
    let plain = open(data, pass).map_err(|e| e.to_string())?;
    serde_json::from_slice(&plain).map_err(|e| OpenError::Damaged(e.to_string()).to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportMode {
    /// Add servers the app doesn't have; keep existing ones as they are.
    Skip,
    /// Add new servers and replace existing ones (same id) with the backup's copy.
    Overwrite,
    /// The backup's list becomes the whole list.
    Replace,
}

/// The merged list and the ids whose profile now comes from the backup.
pub fn merge(current: Vec<ServerProfile>, incoming: Vec<ServerProfile>, mode: ImportMode) -> (Vec<ServerProfile>, Vec<String>) {
    if mode == ImportMode::Replace {
        let ids = incoming.iter().map(|s| s.id.clone()).collect();
        return (incoming, ids);
    }
    let mut out = current;
    let mut taken = Vec::new();
    for s in incoming {
        match out.iter_mut().find(|c| c.id == s.id) {
            Some(c) if mode == ImportMode::Overwrite => {
                taken.push(s.id.clone());
                *c = s;
            }
            Some(_) => {}
            None => {
                taken.push(s.id.clone());
                out.push(s);
            }
        }
    }
    (out, taken)
}

// ------------------------------------------------------------------ commands

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    servers: usize,
    secrets: usize,
}

#[tauri::command]
pub async fn backup_export(app: AppHandle, path: String, passphrase: String, include_secrets: bool) -> Result<ExportResult, String> {
    if passphrase.chars().count() < MIN_PASSPHRASE {
        return Err(format!("the passphrase must be at least {MIN_PASSPHRASE} characters"));
    }
    let list = servers::servers_load(app)?;
    let mut secrets = BTreeMap::new();
    if include_secrets {
        for s in &list {
            if let Some(v) = crate::secrets::secret_get(s.id.clone()).await? {
                secrets.insert(s.id.clone(), v);
            }
        }
    }
    let created = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let result = ExportResult { servers: list.len(), secrets: secrets.len() };
    let contents = Contents { app: "nanoTunnel".into(), created, servers: list, secrets };
    blocking(move || {
        let plain = serde_json::to_vec(&contents).map_err(|e| e.to_string())?;
        let data = seal(&plain, &passphrase, DEFAULT_KDF)?;
        write_private(std::path::Path::new(&path), &data).map_err(|e| format!("could not write {path}: {e}"))
    })
    .await?;
    Ok(result)
}

/// Temp file + rename; owner-only on Unix (the file may hold passwords, even if encrypted).
pub(crate) fn write_private(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".part");
    let tmp = path.with_file_name(name);
    let _ = std::fs::remove_file(&tmp);
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(&tmp)?;
    f.write_all(data)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    created: u64,
    total: usize,
    new: usize,
    existing: usize,
    /// Saved passwords included in the file.
    secrets: usize,
    /// Names of the servers in the backup the app doesn't have yet.
    new_names: Vec<String>,
    /// Ids of all servers in the backup (the UI disconnects the ones a replace removes).
    ids: Vec<String>,
}

async fn read_backup(path: String, passphrase: String) -> Result<Contents, String> {
    blocking(move || {
        let data = std::fs::read(&path).map_err(|e| format!("could not read {path}: {e}"))?;
        decode(&data, &passphrase)
    })
    .await
}

#[tauri::command]
pub async fn backup_preview(app: AppHandle, path: String, passphrase: String) -> Result<Preview, String> {
    let c = read_backup(path, passphrase).await?;
    let current = servers::servers_load(app)?;
    let is_new = |s: &ServerProfile| !current.iter().any(|c| c.id == s.id);
    let new_names: Vec<String> = c.servers.iter().filter(|s| is_new(s)).map(|s| s.name.clone()).collect();
    Ok(Preview {
        created: c.created,
        total: c.servers.len(),
        new: new_names.len(),
        existing: c.servers.len() - new_names.len(),
        secrets: c.secrets.len(),
        new_names,
        ids: c.servers.iter().map(|s| s.id.clone()).collect(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    servers: Vec<ServerProfile>,
    secrets_saved: usize,
    secrets_failed: usize,
}

/// Decrypts again (the passphrase is not kept between preview and import),
/// writes the merged servers.json and the backup's saved passwords for the
/// servers taken from it. In `replace` mode, saved passwords of servers no
/// longer in the list are removed from the keychain.
#[tauri::command]
pub async fn backup_import(
    app: AppHandle,
    path: String,
    passphrase: String,
    mode: ImportMode,
    import_secrets: bool,
) -> Result<ImportResult, String> {
    let c = read_backup(path, passphrase).await?;
    let current = servers::servers_load(app.clone())?;
    let old_ids: Vec<String> = current.iter().map(|s| s.id.clone()).collect();
    let (list, taken) = merge(current, c.servers, mode);
    servers::servers_save(app, list.clone())?;
    if mode == ImportMode::Replace {
        for id in old_ids.iter().filter(|id| !list.iter().any(|s| &s.id == *id)) {
            let _ = crate::secrets::secret_delete(id.clone()).await;
        }
    }
    let (mut saved, mut failed) = (0, 0);
    if import_secrets {
        for id in &taken {
            if let Some(v) = c.secrets.get(id) {
                match crate::secrets::secret_set(id.clone(), v.clone()).await {
                    Ok(()) => saved += 1,
                    Err(e) => {
                        tracing::warn!("backup import: keychain refused the secret for {id}: {e}");
                        failed += 1;
                    }
                }
            }
        }
    }
    Ok(ImportResult { servers: list, secrets_saved: saved, secrets_failed: failed })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Tiny KDF so the tests run fast in debug builds.
    const FAST: Kdf = Kdf { m_cost: 64, t_cost: 1, p_cost: 1 };

    fn server(id: &str, name: &str) -> ServerProfile {
        serde_json::from_value(serde_json::json!({"id": id, "name": name, "host": "h", "port": 22, "user": "u"})).unwrap()
    }

    #[test]
    fn round_trip() {
        let mut secrets = BTreeMap::new();
        secrets.insert("a".to_string(), "pw".to_string());
        let c = Contents { app: "nanoTunnel".into(), created: 1, servers: vec![server("a", "A"), server("b", "B")], secrets };
        let file = seal(&serde_json::to_vec(&c).unwrap(), "correct horse", FAST).unwrap();
        assert_eq!(&file[..5], b"NTBK1");
        let back = decode(&file, "correct horse").unwrap();
        assert_eq!(back.servers.len(), 2);
        assert_eq!(back.servers[1].name, "B");
        assert_eq!(back.secrets.get("a").map(String::as_str), Some("pw"));
        // Fresh salt and nonce each time.
        assert_ne!(file, seal(&serde_json::to_vec(&c).unwrap(), "correct horse", FAST).unwrap());
    }

    #[test]
    fn default_kdf_params_are_valid() {
        assert!(argon2::Params::new(DEFAULT_KDF.m_cost, DEFAULT_KDF.t_cost, DEFAULT_KDF.p_cost, Some(32)).is_ok());
    }

    #[test]
    fn wrong_passphrase() {
        let file = seal(b"{}", "right passphrase", FAST).unwrap();
        assert_eq!(open(&file, "wrong passphrase"), Err(OpenError::Decrypt));
    }

    #[test]
    fn corrupt_files() {
        let file = seal(b"secret stuff", "passphrase", FAST).unwrap();
        // A flipped bit in the ciphertext, the tag, the salt or the KDF settings.
        for i in [HEADER_LEN + 2, file.len() - 1, 20, 9] {
            let mut bad = file.clone();
            bad[i] ^= 1;
            assert!(open(&bad, "passphrase").is_err(), "byte {i}");
        }
        assert_eq!(open(&file[..HEADER_LEN + 3], "passphrase"), Err(OpenError::Damaged("too short".into())));
        assert_eq!(open(b"{\"servers\":[]}", "passphrase"), Err(OpenError::NotBackup));
        assert_eq!(open(b"NTBK2xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "p"), Err(OpenError::NewerFormat));
        let mut huge = file.clone();
        huge[5..9].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(matches!(open(&huge, "passphrase"), Err(OpenError::Damaged(_))));
        // Decrypts, but is not our JSON.
        let junk = seal(b"not json", "passphrase", FAST).unwrap();
        assert!(decode(&junk, "passphrase").is_err());
    }

    #[test]
    fn merge_modes() {
        let cur = || vec![server("a", "old A"), server("b", "B")];
        let inc = || vec![server("a", "new A"), server("c", "C")];

        let (l, taken) = merge(cur(), inc(), ImportMode::Skip);
        assert_eq!(l.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["old A", "B", "C"]);
        assert_eq!(taken, ["c"]);

        let (l, taken) = merge(cur(), inc(), ImportMode::Overwrite);
        assert_eq!(l.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["new A", "B", "C"]);
        assert_eq!(taken, ["a", "c"]);

        let (l, taken) = merge(cur(), inc(), ImportMode::Replace);
        assert_eq!(l.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["new A", "C"]);
        assert_eq!(taken, ["a", "c"]);
    }
}
