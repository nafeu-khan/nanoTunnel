//! Server-list sync with the nanoTunnel VS Code extension on the same computer
//! (docs/SYNC.md). One encrypted file, `~/.nanotunnel/sync/servers.ntsync`, in the
//! `.ntbackup` NTBK1 container, opened with a random link code kept in the keychain.
//!
//! [`merge`] is the whole sync round without I/O; [`round`] does the I/O around it
//! (lock, file, keychain, key files, state). Only SSH servers take part; servers.json
//! stays free of secrets.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use hmac::{KeyInit as _, Mac as _};
use rand::Rng as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

use crate::backup::{self, Kdf, OpenError};
use crate::servers::{self, Protocol, ServerProfile};

/// The link code is 160 random bits, so a slow KDF adds nothing.
const SYNC_KDF: Kdf = Kdf { m_cost: 8192, t_cost: 1, p_cost: 1 };
const CODE_ID: &str = "nanotunnel-sync-code";
const APP_TAG: &str = "nanoTunnel-sync";
const ME: &str = "app";
const TOMBSTONE_MS: u64 = 90 * 24 * 3600 * 1000;
const CODE_LEN: usize = 32;

// ------------------------------------------------------------------ link code

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// RFC 4648 base32, no padding.
fn base32(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(5) * 8);
    let (mut buf, mut bits) = (0u32, 0u32);
    for &b in data {
        buf = (buf << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(B32[((buf >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(B32[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

/// Uppercase, keep only `A-Z2-7`; must then be exactly 32 chars.
pub fn normalize_code(code: &str) -> Option<String> {
    let n: String = code.chars().map(|c| c.to_ascii_uppercase()).filter(|c| c.is_ascii_uppercase() || ('2'..='7').contains(c)).collect();
    (n.len() == CODE_LEN).then_some(n)
}

/// `ABCD-EFGH-…`: 8 groups of 4.
pub fn format_code(normalized: &str) -> String {
    normalized.as_bytes().chunks(4).map(|c| std::str::from_utf8(c).unwrap_or_default()).collect::<Vec<_>>().join("-")
}

fn new_code() -> String {
    let mut b = [0u8; 20];
    rand::rng().fill_bytes(&mut b);
    base32(&b)
}

// ------------------------------------------------------------------ payload and state

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Doc {
    pub app: String,
    pub v: u32,
    #[serde(default)]
    pub servers: BTreeMap<String, Entry>,
    #[serde(default)]
    pub deleted: BTreeMap<String, u64>,
    /// Fields from a newer writer: kept as they are.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

impl Default for Doc {
    fn default() -> Self {
        Doc { app: APP_TAG.into(), v: 1, servers: BTreeMap::new(), deleted: BTreeMap::new(), other: Map::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Entry {
    pub rev: u64,
    pub by: String,
    /// Desktop ServerProfile (camelCase); unknown fields are kept (overlay).
    pub server: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    /// `{name, privateKey, publicKey}` from the extension's vault.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<Value>,
    /// Extension-only fields; the app never changes them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ext: Option<Value>,
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub known: BTreeMap<String, String>,
    #[serde(default)]
    pub seen: BTreeMap<String, u64>,
}

// ------------------------------------------------------------------ hashing

/// Keys sorted recursively; `null`, `""`, `false`, `[]` and `{}` dropped.
fn canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(m) => {
            out.push('{');
            let mut keys: Vec<&String> = m.keys().filter(|k| !is_empty(&m[*k])).collect();
            keys.sort();
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                canonical(&m[k], out);
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            let mut first = true;
            for x in a.iter().filter(|x| !is_empty(x)) {
                if !first {
                    out.push(',');
                }
                first = false;
                canonical(x, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// Dropped by [`canonical`]; an object/array is empty if nothing in it survives.
fn is_empty(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => true,
        Value::String(s) => s.is_empty(),
        Value::Array(a) => a.iter().all(is_empty),
        Value::Object(m) => m.values().all(is_empty),
        _ => false,
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// HMAC of the app's local projection `{server, secret}`.
fn hash(code: &str, s: &ServerProfile, secret: Option<&String>) -> String {
    let proj = serde_json::json!({ "server": serde_json::to_value(s).unwrap_or(Value::Null), "secret": secret });
    let mut text = String::new();
    canonical(&proj, &mut text);
    let mut mac = hmac::Hmac::<sha2::Sha256>::new_from_slice(code.as_bytes()).expect("HMAC takes any key length");
    mac.update(text.as_bytes());
    hex(&mac.finalize().into_bytes())
}

// ------------------------------------------------------------------ merge

/// Key files written for servers that come with a vault key from the extension.
pub fn key_file(keys_dir: &Path, id: &str) -> PathBuf {
    keys_dir.join(format!("{id}.key"))
}

/// Ids become file names (`keys/<id>.key`): letters, digits, `-` and `_` only.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn is_ssh(s: &ServerProfile) -> bool {
    s.protocol == Protocol::Ssh
}

pub struct Input<'a> {
    pub doc: Doc,
    pub state: State,
    /// The whole local list, all protocols, in order.
    pub local: Vec<ServerProfile>,
    /// Keychain values of the local SSH servers that have one.
    pub secrets: BTreeMap<String, String>,
    pub now: u64,
    /// Normalized link code (HMAC key).
    pub code: &'a str,
    /// `<app_data>/keys`.
    pub keys_dir: &'a Path,
}

#[derive(Debug, Default)]
pub struct Output {
    pub doc: Doc,
    pub doc_changed: bool,
    pub local: Vec<ServerProfile>,
    pub local_changed: bool,
    /// id → new secret (`Some`) or remove it (`None`).
    pub secrets: BTreeMap<String, Option<String>>,
    /// Private keys to write (path, PEM text), 0600.
    pub key_writes: Vec<(PathBuf, String)>,
    /// Key files of servers deleted by sync.
    pub key_removes: Vec<PathBuf>,
    pub state: State,
}

/// One sync round (docs/SYNC.md, "One sync round") without any I/O.
pub fn merge(inp: Input) -> Output {
    let Input { mut doc, state, mut local, mut secrets, now, code, keys_dir } = inp;
    let mut out = Output::default();
    let first = state.known.is_empty();
    let key_path_of = |id: &str| key_file(keys_dir, id).to_string_lossy().into_owned();

    // First sync on this side: adopt the doc's id for a server that is already there.
    if first {
        let local_ids: BTreeSet<String> = local.iter().map(|s| s.id.clone()).collect();
        let mut claimed = BTreeSet::new();
        for i in 0..local.len() {
            let l = &local[i];
            if !is_ssh(l) || doc.servers.contains_key(&l.id) {
                continue;
            }
            let same = |m: &Map<String, Value>| {
                let p = m.get("port").and_then(Value::as_u64).unwrap_or(22);
                m.get("host").and_then(Value::as_str) == Some(l.host.as_str())
                    && p == l.port as u64
                    && m.get("user").and_then(Value::as_str) == Some(l.user.as_str())
                    && m.get("name").and_then(Value::as_str) == Some(l.name.as_str())
            };
            let Some(eid) = doc.servers.iter().find(|(id, e)| !local_ids.contains(*id) && !claimed.contains(*id) && same(&e.server)).map(|(id, _)| id.clone())
            else {
                continue;
            };
            claimed.insert(eid.clone());
            let old = std::mem::replace(&mut local[i].id, eid.clone());
            if let Some(v) = secrets.remove(&old) {
                out.secrets.insert(old.clone(), None);
                out.secrets.insert(eid.clone(), Some(v.clone()));
                secrets.insert(eid.clone(), v);
            }
            for s in local.iter_mut() {
                if s.jump_via.as_deref() == Some(old.as_str()) {
                    s.jump_via = Some(eid.clone());
                }
            }
            out.local_changed = true;
        }
    }

    let ssh_ids = |l: &[ServerProfile]| -> BTreeSet<String> { l.iter().filter(|s| is_ssh(s)).map(|s| s.id.clone()).collect() };
    let local_ssh = ssh_ids(&local);
    let changed: BTreeSet<String> = local
        .iter()
        .filter(|s| is_ssh(s) && state.known.get(&s.id) != Some(&hash(code, s, secrets.get(&s.id))))
        .map(|s| s.id.clone())
        .collect();
    let removed: Vec<String> = state.known.keys().filter(|id| !local_ssh.contains(*id)).cloned().collect();

    // Push local changes (overlay, so fields this side doesn't know survive).
    for s in local.iter().filter(|s| changed.contains(&s.id)) {
        let prev = doc.servers.remove(&s.id);
        let mut server = prev.as_ref().map(|e| e.server.clone()).unwrap_or_default();
        if let Ok(Value::Object(mine)) = serde_json::to_value(s) {
            server.extend(mine);
        }
        let ours = s.key_path.as_deref() == Some(key_path_of(&s.id).as_str());
        let entry = Entry {
            rev: now,
            by: ME.into(),
            server,
            secret: secrets.get(&s.id).cloned().or_else(|| prev.as_ref().and_then(|e| e.secret.clone())),
            key: if ours { prev.as_ref().and_then(|e| e.key.clone()) } else { None },
            ext: prev.as_ref().and_then(|e| e.ext.clone()),
            other: prev.map(|e| e.other).unwrap_or_default(),
        };
        doc.servers.insert(s.id.clone(), entry);
        doc.deleted.remove(&s.id);
        out.doc_changed = true;
    }
    for id in &removed {
        if doc.servers.remove(id).is_some() {
            doc.deleted.insert(id.clone(), now);
            out.doc_changed = true;
        }
    }

    // Take the other side's changes.
    for (id, e) in &doc.servers {
        if changed.contains(id) || (local_ssh.contains(id) && state.seen.get(id) == Some(&e.rev)) {
            continue;
        }
        let pos = local.iter().position(|s| &s.id == id);
        if pos.is_some_and(|p| !is_ssh(&local[p])) {
            continue; // never touch a telnet/serial/ftp/rdp server
        }
        let mut s: ServerProfile = match serde_json::from_value(Value::Object(e.server.clone())) {
            Ok(s) => s,
            Err(err) => {
                tracing::warn!("sync: skipping server {id}: {err}");
                continue;
            }
        };
        if !is_ssh(&s) {
            continue;
        }
        s.id = id.clone();
        let pem = e.key.as_ref().and_then(|k| k.get("privateKey")).and_then(Value::as_str).filter(|p| !p.is_empty());
        if let (Some(pem), true) = (pem, safe_id(id)) {
            out.key_writes.push((key_file(keys_dir, id), pem.to_string()));
            s.key_path = Some(key_path_of(id));
        }
        if let Some(v) = &e.secret {
            if secrets.get(id) != Some(v) {
                secrets.insert(id.clone(), v.clone());
                out.secrets.insert(id.clone(), Some(v.clone()));
            }
        }
        match pos {
            Some(p) => local[p] = s,
            None => local.push(s),
        }
        out.local_changed = true;
    }
    for id in doc.deleted.keys() {
        if !local_ssh.contains(id) || changed.contains(id) {
            continue;
        }
        if let Some(p) = local.iter().position(|s| &s.id == id && is_ssh(s)) {
            let s = local.remove(p);
            if s.key_path.as_deref() == Some(key_path_of(id).as_str()) {
                out.key_removes.push(key_file(keys_dir, id));
            }
            if secrets.remove(id).is_some() {
                out.secrets.insert(id.clone(), None);
            }
            out.local_changed = true;
        }
    }

    let before = doc.deleted.len();
    doc.deleted.retain(|_, t| now.saturating_sub(*t) <= TOMBSTONE_MS);
    if doc.deleted.len() != before {
        out.doc_changed = true;
    }

    out.state = State {
        known: local.iter().filter(|s| is_ssh(s)).map(|s| (s.id.clone(), hash(code, s, secrets.get(&s.id)))).collect(),
        seen: doc.servers.iter().map(|(id, e)| (id.clone(), e.rev)).collect(),
    };
    out.doc = doc;
    out.local = local;
    out
}

// ------------------------------------------------------------------ file I/O

fn sync_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = match std::env::var_os(var).filter(|h| !h.is_empty()) {
        Some(h) => PathBuf::from(h),
        None => app.path().home_dir().map_err(|e| e.to_string())?,
    };
    Ok(home.join(".nanotunnel").join("sync"))
}

fn ensure_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn app_data(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map_err(|e| e.to_string())
}

/// `<dir>/lock`, removed on drop.
struct Lock(PathBuf);

impl Lock {
    /// Retries every 100 ms for up to 3 s; a lock older than 15 s is stale. `None`: give up this round.
    fn acquire(dir: &Path) -> Option<Lock> {
        let p = dir.join("lock");
        let start = std::time::Instant::now();
        loop {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
                Ok(_) => return Some(Lock(p)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let stale = std::fs::metadata(&p)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| SystemTime::now().duration_since(t).ok())
                        .is_some_and(|age| age > Duration::from_secs(15));
                    if stale {
                        let _ = std::fs::remove_file(&p);
                        continue;
                    }
                }
                Err(e) => {
                    tracing::warn!("sync: cannot create the lock file: {e}");
                    return None;
                }
            }
            if start.elapsed() >= Duration::from_secs(3) {
                return None;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[derive(Debug)]
enum ReadError {
    WrongCode,
    Other(String),
}

fn decode_doc(data: &[u8], code: &str) -> Result<Doc, ReadError> {
    let plain = backup::open(data, code).map_err(|e| match e {
        OpenError::Decrypt => ReadError::WrongCode,
        e => ReadError::Other(e.to_string()),
    })?;
    let doc: Doc = serde_json::from_slice(&plain).map_err(|e| ReadError::Other(format!("the sync file is damaged ({e})")))?;
    if doc.app != APP_TAG {
        return Err(ReadError::Other("not a nanoTunnel sync file".into()));
    }
    if doc.v != 1 {
        return Err(ReadError::Other("the sync file was written by a newer version; update nanoTunnel".into()));
    }
    Ok(doc)
}

/// `None` when the file doesn't exist.
fn read_doc(file: &Path, code: &str) -> Result<Option<Doc>, ReadError> {
    match std::fs::read(file) {
        Ok(d) => decode_doc(&d, code).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(ReadError::Other(e.to_string())),
    }
}

fn write_doc(file: &Path, doc: &Doc, code: &str) -> Result<(), String> {
    let plain = serde_json::to_vec(doc).map_err(|e| e.to_string())?;
    let data = backup::seal(&plain, code, SYNC_KDF)?;
    backup::write_private(file, &data).map_err(|e| format!("could not write {}: {e}", file.display()))
}

/// Writes a private key file (0600) unless it already holds exactly this text.
pub fn write_key(path: &Path, pem: &str) -> std::io::Result<()> {
    if std::fs::read_to_string(path).is_ok_and(|cur| cur == pem) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    backup::write_private(path, pem.as_bytes())
}

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data(app)?.join("sync-state.json"))
}

fn load_state(app: &AppHandle) -> State {
    state_path(app).ok().and_then(|p| std::fs::read(p).ok()).and_then(|d| serde_json::from_slice(&d).ok()).unwrap_or_default()
}

fn save_state(app: &AppHandle, s: &State) -> Result<(), String> {
    let p = state_path(app)?;
    std::fs::create_dir_all(app_data(app)?).map_err(|e| e.to_string())?;
    backup::write_private(&p, &serde_json::to_vec(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn clear_state(app: &AppHandle) {
    if let Ok(p) = state_path(app) {
        let _ = std::fs::remove_file(p);
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn stored_code() -> Result<Option<String>, String> {
    Ok(crate::secrets::get_now(CODE_ID)?.and_then(|c| normalize_code(&c)))
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    linked: bool,
    changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    servers: Option<Vec<ServerProfile>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// One whole round with its I/O. Errors are reported in the result, never thrown.
fn round(app: &AppHandle) -> SyncResult {
    let code = match stored_code() {
        Ok(Some(c)) => c,
        Ok(None) => return SyncResult::default(),
        Err(e) => return SyncResult { error: Some(e), ..Default::default() },
    };
    let linked = |error: Option<String>| SyncResult { linked: true, error, ..Default::default() };
    let dir = match sync_dir(app) {
        Ok(d) => d,
        Err(e) => return linked(Some(e)),
    };
    if let Err(e) = ensure_dir(&dir) {
        return linked(Some(e.to_string()));
    }
    let Some(lock) = Lock::acquire(&dir) else { return linked(None) };
    let file = dir.join("servers.ntsync");
    let (doc, missing) = match read_doc(&file, &code) {
        Ok(Some(d)) => (d, false),
        Ok(None) => (Doc::default(), true),
        Err(ReadError::WrongCode) => {
            return SyncResult { error: Some("the sync file was made with another link code".into()), ..Default::default() }
        }
        Err(ReadError::Other(e)) => return linked(Some(e)),
    };
    let _list = servers::LIST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let result = (|| -> Result<Output, String> {
        let local = servers::servers_load(app.clone())?;
        let mut secrets = BTreeMap::new();
        for s in local.iter().filter(|s| is_ssh(s)) {
            match crate::secrets::get_now(&s.id) {
                Ok(Some(v)) => {
                    secrets.insert(s.id.clone(), v);
                }
                Ok(None) => {}
                Err(e) => tracing::warn!("sync: keychain read failed for {}: {e}", s.id),
            }
        }
        let keys_dir = app_data(app)?.join("keys");
        let out = merge(Input { doc, state: load_state(app), local, secrets, now: now_ms(), code: &code, keys_dir: &keys_dir });
        for (p, pem) in &out.key_writes {
            write_key(p, pem).map_err(|e| format!("could not write {}: {e}", p.display()))?;
        }
        if out.local_changed {
            servers::save_unlocked(app, &out.local)?;
        }
        for (id, v) in &out.secrets {
            let r = match v {
                Some(v) => crate::secrets::set_now(id, v),
                None => crate::secrets::delete_now(id),
            };
            if let Err(e) = r {
                tracing::warn!("sync: keychain update failed for {id}: {e}");
            }
        }
        for p in &out.key_removes {
            let _ = std::fs::remove_file(p);
        }
        if out.doc_changed || missing {
            write_doc(&file, &out.doc, &code)?;
        }
        save_state(app, &out.state)?;
        Ok(out)
    })();
    drop(lock);
    match result {
        Ok(out) => SyncResult { linked: true, changed: out.local_changed, servers: out.local_changed.then_some(out.local), error: None },
        Err(e) => linked(Some(e)),
    }
}

// ------------------------------------------------------------------ commands

const UNSUPPORTED: &str = "VS Code sync is not available on this platform";

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    linked: bool,
    file_exists: bool,
}

#[tauri::command]
pub async fn sync_status(app: AppHandle) -> Result<SyncStatus, String> {
    if cfg!(mobile) {
        return Ok(SyncStatus { linked: false, file_exists: false });
    }
    blocking(move || {
        let file_exists = sync_dir(&app)?.join("servers.ntsync").exists();
        Ok(SyncStatus { linked: stored_code()?.is_some(), file_exists })
    })
    .await
}

/// No sync file yet: make a code, create the file (empty payload), return the code to show.
#[tauri::command]
pub async fn sync_link_new(app: AppHandle) -> Result<String, String> {
    if cfg!(mobile) {
        return Err(UNSUPPORTED.into());
    }
    blocking(move || {
        let dir = sync_dir(&app)?;
        ensure_dir(&dir).map_err(|e| e.to_string())?;
        let lock = Lock::acquire(&dir).ok_or("the sync file is busy; try again")?;
        let file = dir.join("servers.ntsync");
        if file.exists() {
            return Err("a sync file already exists: enter the link code shown in VS Code".into());
        }
        let code = new_code();
        // Keychain first: a file nobody has the code for would block every later link.
        crate::secrets::set_now(CODE_ID, &code)?;
        if let Err(e) = write_doc(&file, &Doc::default(), &code) {
            let _ = crate::secrets::delete_now(CODE_ID);
            return Err(e);
        }
        drop(lock);
        clear_state(&app);
        Ok(format_code(&code))
    })
    .await
}

/// The sync file exists: accept the code only if it opens the file.
#[tauri::command]
pub async fn sync_link_existing(app: AppHandle, code: String) -> Result<(), String> {
    if cfg!(mobile) {
        return Err(UNSUPPORTED.into());
    }
    blocking(move || {
        let code = normalize_code(&code).ok_or("a link code has 32 letters and digits")?;
        let file = sync_dir(&app)?.join("servers.ntsync");
        match read_doc(&file, &code) {
            Ok(Some(_)) => {}
            Ok(None) => return Err("there is no sync file yet: link from here to make a new code".into()),
            Err(ReadError::WrongCode) => return Err("this code doesn't open the sync file".into()),
            Err(ReadError::Other(e)) => return Err(e),
        }
        crate::secrets::set_now(CODE_ID, &code)?;
        clear_state(&app);
        Ok(())
    })
    .await
}

/// Forget the code and the state on this side only; the file and the other side stay.
#[tauri::command]
pub async fn sync_unlink(app: AppHandle) -> Result<(), String> {
    if cfg!(mobile) {
        return Ok(());
    }
    blocking(move || {
        crate::secrets::delete_now(CODE_ID)?;
        clear_state(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn sync_show_code() -> Result<String, String> {
    if cfg!(mobile) {
        return Err(UNSUPPORTED.into());
    }
    blocking(|| stored_code()?.map(|c| format_code(&c)).ok_or_else(|| "not linked".to_string())).await
}

/// One sync round. Quiet no-op when not linked.
#[tauri::command]
pub async fn sync_now(app: AppHandle) -> Result<SyncResult, String> {
    if cfg!(mobile) {
        return Ok(SyncResult::default());
    }
    blocking(move || {
        let r = round(&app);
        if let Some(e) = &r.error {
            tracing::warn!("sync: {e}");
        }
        Ok(r)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const T0: u64 = 1_765_700_000_000;

    fn srv(id: &str, name: &str, host: &str) -> ServerProfile {
        serde_json::from_value(serde_json::json!({"id": id, "name": name, "host": host, "port": 22, "user": "root"})).unwrap()
    }

    fn run(doc: Doc, state: State, local: Vec<ServerProfile>, secrets: &[(&str, &str)], now: u64) -> Output {
        let secrets = secrets.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        merge(Input { doc, state, local, secrets, now, code: CODE, keys_dir: Path::new("/data/keys") })
    }

    /// Feeds the output back in as the next round's input (secrets as stored after applying it).
    fn again(prev: &Output, secrets: BTreeMap<String, String>, now: u64) -> Output {
        merge(Input { doc: prev.doc.clone(), state: prev.state.clone(), local: prev.local.clone(), secrets, now, code: CODE, keys_dir: Path::new("/data/keys") })
    }

    fn entry(server: Value, rev: u64, by: &str) -> Entry {
        serde_json::from_value(serde_json::json!({"rev": rev, "by": by, "server": server})).unwrap()
    }

    fn names(l: &[ServerProfile]) -> Vec<&str> {
        l.iter().map(|s| s.name.as_str()).collect()
    }

    #[test]
    fn code_normalize_and_format() {
        let c = new_code();
        assert_eq!(c.len(), 32);
        assert!(normalize_code(&c).is_some());
        let f = format_code(CODE);
        assert_eq!(f, "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567");
        assert_eq!(normalize_code(&f).as_deref(), Some(CODE));
        assert_eq!(normalize_code(" abcd efgh-ijkl_mnop.qrst uvwx yz23 4567\n").as_deref(), Some(CODE));
        assert_eq!(normalize_code("ABCD-EFGH"), None);
        assert_eq!(normalize_code(&format!("{CODE}A")), None);
        // RFC 4648 test vectors (padding dropped).
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
        assert_eq!(base32(b"fooba"), "MZXW6YTB");
        assert_eq!(base32(&[0xff; 20]), "7".repeat(32));
    }

    #[test]
    fn canonical_json_is_stable() {
        let mut a = String::new();
        canonical(&serde_json::json!({"b": 1, "a": {"z": [], "y": false, "x": ""}, "c": null, "d": [1, null], "e": "s"}), &mut a);
        assert_eq!(a, r#"{"b":1,"d":[1],"e":"s"}"#);
        let s = srv("a", "A", "h");
        assert_eq!(hash(CODE, &s, None), hash(CODE, &s, None));
        assert_ne!(hash(CODE, &s, None), hash(CODE, &s, Some(&"pw".into())));
    }

    #[test]
    fn first_link_dedupes() {
        // The extension already pushed "web" (same host/port/user/name) and "db".
        let mut doc = Doc::default();
        doc.servers.insert("X1".into(), entry(serde_json::json!({"id": "X1", "name": "web", "host": "10.0.0.1", "port": 22, "user": "root", "futureField": 7}), T0, "vscode"));
        doc.servers.insert("X2".into(), entry(serde_json::json!({"id": "X2", "name": "db", "host": "10.0.0.2", "port": 22, "user": "root"}), T0, "vscode"));
        let mut via = srv("L2", "via-web", "10.0.0.9");
        via.jump_via = Some("L1".into());
        let local = vec![srv("L1", "web", "10.0.0.1"), via];
        let out = run(doc, State::default(), local, &[("L1", "pw")], T0 + 10);

        assert!(out.local_changed && out.doc_changed);
        assert_eq!(out.local.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["X1", "L2", "X2"]);
        assert_eq!(out.local[1].jump_via.as_deref(), Some("X1"));
        assert_eq!(out.secrets.get("L1"), Some(&None));
        assert_eq!(out.secrets.get("X1"), Some(&Some("pw".into())));
        assert_eq!(out.doc.servers.len(), 3);
        let x1 = &out.doc.servers["X1"];
        assert_eq!((x1.rev, x1.by.as_str(), x1.secret.as_deref()), (T0 + 10, "app", Some("pw")));
        assert_eq!(x1.server["futureField"], 7);
        assert_eq!(out.state.known.len(), 3);
        // Nothing left to do on the next round.
        let secrets = [("X1".to_string(), "pw".to_string())].into();
        let next = again(&out, secrets, T0 + 20);
        assert!(!next.doc_changed && !next.local_changed && next.secrets.is_empty());
    }

    fn linked() -> (Output, BTreeMap<String, String>) {
        let out = run(Doc::default(), State::default(), vec![srv("a", "A", "h1"), srv("b", "B", "h2")], &[], T0);
        (out, BTreeMap::new())
    }

    #[test]
    fn edit_on_app_side_is_pushed() {
        let (mut out, secrets) = linked();
        out.local[0].name = "A2".into();
        let next = again(&out, secrets, T0 + 5);
        assert!(next.doc_changed && !next.local_changed);
        assert_eq!(next.doc.servers["a"].server["name"], "A2");
        assert_eq!(next.doc.servers["a"].rev, T0 + 5);
        assert_eq!(next.doc.servers["b"].rev, T0);
    }

    #[test]
    fn edit_on_other_side_is_applied() {
        let (mut out, secrets) = linked();
        let e = out.doc.servers.get_mut("b").unwrap();
        e.server.insert("host".into(), "h2-new".into());
        e.rev = T0 + 7;
        e.by = "vscode".into();
        e.secret = Some("s3cret".into());
        let next = again(&out, secrets, T0 + 9);
        assert!(next.local_changed && !next.doc_changed);
        assert_eq!(next.local[1].host, "h2-new");
        assert_eq!(next.secrets.get("b"), Some(&Some("s3cret".into())));
        assert_eq!(next.state.seen["b"], T0 + 7);
        // Applied state is stable.
        let again2 = again(&next, [("b".to_string(), "s3cret".to_string())].into(), T0 + 11);
        assert!(!again2.local_changed && !again2.doc_changed);
    }

    #[test]
    fn delete_propagates_with_tombstones() {
        // App deletes "a": tombstone in the doc.
        let (mut out, secrets) = linked();
        out.local.remove(0);
        let next = again(&out, secrets.clone(), T0 + 3);
        assert!(next.doc_changed);
        assert!(!next.doc.servers.contains_key("a"));
        assert_eq!(next.doc.deleted["a"], T0 + 3);

        // The other side deletes "b": removed locally with its secret.
        let (mut out, _) = linked();
        out.doc.servers.remove("b");
        out.doc.deleted.insert("b".into(), T0 + 4);
        let next = again(&out, [("b".to_string(), "pw".to_string())].into(), T0 + 5);
        // "b" has a secret now, so its hash changed: it counts as a local edit and wins.
        assert!(next.local.iter().any(|s| s.id == "b"));
        let next = again(&out, BTreeMap::new(), T0 + 5);
        assert_eq!(names(&next.local), ["A"]);
        assert!(next.local_changed);

        // Old tombstones are pruned; non-SSH servers are never deleted by sync.
        let mut doc = Doc::default();
        doc.deleted.insert("old".into(), T0);
        doc.deleted.insert("t".into(), T0 + TOMBSTONE_MS);
        let mut tel = srv("t", "telnet box", "h");
        tel.protocol = Protocol::Telnet;
        let out = run(doc, State { known: [("x".to_string(), "h".to_string())].into(), seen: BTreeMap::new() }, vec![tel], &[], T0 + TOMBSTONE_MS + 1);
        assert!(!out.doc.deleted.contains_key("old") && out.doc.deleted.contains_key("t"));
        assert_eq!(names(&out.local), ["telnet box"]);
        assert!(out.doc.servers.is_empty());
    }

    #[test]
    fn unknown_fields_and_ext_survive_an_app_edit() {
        let (mut out, secrets) = linked();
        let e = out.doc.servers.get_mut("a").unwrap();
        e.server.insert("newThing".into(), serde_json::json!({"x": 1}));
        e.ext = Some(serde_json::json!({"defaultPath": "/srv"}));
        e.other.insert("extra".into(), Value::Bool(true));
        e.rev = T0 + 1;
        // Apply first (rev differs), then edit locally.
        let mut next = again(&out, secrets.clone(), T0 + 2);
        next.local[0].group = Some("prod".into());
        let next = again(&next, secrets, T0 + 3);
        let a = &next.doc.servers["a"];
        assert_eq!(a.server["group"], "prod");
        assert_eq!(a.server["newThing"]["x"], 1);
        assert_eq!(a.ext.as_ref().unwrap()["defaultPath"], "/srv");
        let json = serde_json::to_value(a).unwrap();
        assert_eq!(json["extra"], true);
    }

    #[test]
    fn secret_kept_when_writer_has_none() {
        let mut doc = Doc::default();
        let mut e = entry(serde_json::json!({"id": "a", "name": "A", "host": "h1", "port": 22, "user": "root"}), T0, "vscode");
        e.secret = Some("from-vscode".into());
        doc.servers.insert("a".into(), e);
        let state = State { known: [("a".to_string(), "stale".to_string())].into(), seen: [("a".to_string(), T0)].into() };
        // Local edit without a keychain entry: the doc keeps the old secret.
        let out = run(doc, state, vec![srv("a", "A renamed", "h1")], &[], T0 + 1);
        assert_eq!(out.doc.servers["a"].secret.as_deref(), Some("from-vscode"));
        assert_eq!(out.doc.servers["a"].server["name"], "A renamed");
    }

    #[test]
    fn vault_key_becomes_key_file() {
        let mut doc = Doc::default();
        let mut e = entry(serde_json::json!({"id": "k1", "name": "K", "host": "h", "port": 22, "user": "u"}), T0, "vscode");
        e.key = Some(serde_json::json!({"name": "id_ed25519", "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n", "publicKey": "ssh-ed25519 AAA"}));
        doc.servers.insert("k1".into(), e);
        let mut bad = entry(serde_json::json!({"id": "../x", "name": "Bad", "host": "h", "port": 22, "user": "u"}), T0, "vscode");
        bad.key = Some(serde_json::json!({"privateKey": "k"}));
        doc.servers.insert("../x".into(), bad);
        let out = run(doc, State { known: [("z".to_string(), "h".to_string())].into(), seen: BTreeMap::new() }, vec![], &[], T0 + 1);
        assert_eq!(out.key_writes, vec![(PathBuf::from("/data/keys/k1.key"), "-----BEGIN OPENSSH PRIVATE KEY-----\nx\n".to_string())]);
        let k = |l: &[ServerProfile]| l.iter().position(|s| s.id == "k1").unwrap();
        let ki = k(&out.local);
        assert_eq!(out.local[ki].key_path.as_deref(), Some("/data/keys/k1.key"));
        assert_eq!(out.local[1 - ki].key_path, None, "unsafe id: no key file");

        // Pushed back: `key` kept while keyPath points at our file, dropped otherwise.
        let mut next = again(&out, BTreeMap::new(), T0 + 2);
        next.local[ki].name = "K2".into();
        let mut n2 = again(&next, BTreeMap::new(), T0 + 3);
        assert_eq!(n2.doc.servers["k1"].rev, T0 + 3);
        assert!(n2.doc.servers["k1"].key.is_some());
        n2.local[ki].key_path = Some("/home/u/.ssh/id_rsa".into());
        let n3 = again(&n2, BTreeMap::new(), T0 + 4);
        assert!(n3.doc.servers["k1"].key.is_none());
    }

    #[test]
    fn key_file_written_owner_only() {
        let dir = std::env::temp_dir().join(format!("nt-sync-test-{}", std::process::id()));
        let p = key_file(&dir.join("keys"), "abc");
        write_key(&p, "PEM").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "PEM");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
        write_key(&p, "PEM2").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "PEM2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wrong_code_is_detected() {
        let file = backup::seal(&serde_json::to_vec(&Doc::default()).unwrap(), CODE, Kdf { m_cost: 64, t_cost: 1, p_cost: 1 }).unwrap();
        assert!(matches!(decode_doc(&file, "B".repeat(32).as_str()), Err(ReadError::WrongCode)));
        assert!(decode_doc(&file, CODE).is_ok());
    }

    fn sample_doc() -> Doc {
        let mut doc = Doc::default();
        let mut a = entry(
            serde_json::json!({"id": "srv-pass", "name": "web", "host": "10.0.0.5", "port": 22, "user": "deploy", "group": "prod"}),
            T0,
            "app",
        );
        a.secret = Some("hunter2".into());
        doc.servers.insert("srv-pass".into(), a);
        let mut b = entry(
            serde_json::json!({"id": "srv-tun", "name": "db", "host": "db.example.com", "port": 2222, "user": "admin",
                "keyPath": "/home/me/.ssh/id_ed25519",
                "tunnels": [{"kind": "local", "bindHost": "127.0.0.1", "localPort": 5433, "remoteHost": "127.0.0.1", "remotePort": 5432, "autoStart": true}]}),
            T0 + 1,
            "vscode",
        );
        b.ext = Some(serde_json::json!({"defaultPath": "/srv", "persistTerminals": true}));
        doc.servers.insert("srv-tun".into(), b);
        doc.deleted.insert("srv-gone".into(), T0 + 2);
        doc
    }

    const FIXTURE_CODE: &str = "ABCD-EFGH-IJKL-MNOP-QRST-UVWX-YZ23-4567";

    /// Regenerates tests/fixtures/sync-sample.ntsync: `cargo test -p nanotunnel-desktop write_sync_fixture -- --ignored`.
    #[test]
    #[ignore]
    fn write_sync_fixture() {
        let code = normalize_code(FIXTURE_CODE).unwrap();
        let data = backup::seal(&serde_json::to_vec_pretty(&sample_doc()).unwrap(), &code, SYNC_KDF).unwrap();
        std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/sync-sample.ntsync"), data).unwrap();
    }

    /// Written by the VS Code extension's tests (extensions/vscode/test/fixtures).
    #[test]
    fn extension_fixture_applies_to_empty_app() {
        let data = include_bytes!("../../extensions/vscode/test/fixtures/sync-from-ext.ntsync");
        let code = normalize_code(FIXTURE_CODE).unwrap();
        let doc = decode_doc(data, &code).unwrap();
        assert_eq!(doc.deleted.len(), 1);
        let out = merge(Input { doc, state: State::default(), local: vec![], secrets: BTreeMap::new(), now: T0, code: &code, keys_dir: Path::new("/k") });
        let web = out.local.iter().find(|s| s.name == "web").unwrap();
        let db = out.local.iter().find(|s| s.name == "db").unwrap();
        assert_eq!(out.secrets.get(&web.id), Some(&Some("web-pw".into())));
        assert_eq!(web.key_path, None);
        assert_eq!((db.user.as_str(), db.host.as_str(), db.port), ("pg", "db.example", 2222));
        assert_eq!(db.jump_via.as_deref(), Some(web.id.as_str()));
        assert_eq!(db.tunnels.len(), 2);
        assert!(db.tunnels.iter().any(|t| t.local_port == 5433 && t.remote_port == 5432));
        assert!(db.tunnels.iter().any(|t| t.local_port == 1080 && t.auto_start));
        // `key` present with keyPath null: key auth through our key file.
        let kf = key_file(Path::new("/k"), &db.id);
        assert_eq!(db.key_path.as_deref(), Some(kf.to_string_lossy().as_ref()));
        assert_eq!(out.key_writes.len(), 1);
        assert_eq!(out.key_writes[0].0, kf);
        assert!(out.key_writes[0].1.contains("PRIVATE KEY"));
        // Pushing "db" back keeps `key` and `ext`; nothing else changes on the next round.
        let next = again_with(&out, &code, out.secrets.iter().filter_map(|(k, v)| Some((k.clone(), v.clone()?))).collect(), T0 + 1, "/k");
        assert!(!next.doc_changed && !next.local_changed);
    }

    fn again_with(prev: &Output, code: &str, secrets: BTreeMap<String, String>, now: u64, keys: &str) -> Output {
        merge(Input { doc: prev.doc.clone(), state: prev.state.clone(), local: prev.local.clone(), secrets, now, code, keys_dir: Path::new(keys) })
    }

    #[test]
    fn fixture_decrypts_and_parses() {
        let data = include_bytes!("../tests/fixtures/sync-sample.ntsync");
        let code = normalize_code(FIXTURE_CODE).unwrap();
        let doc = decode_doc(data, &code).unwrap();
        assert_eq!(doc.servers.len(), 2);
        assert_eq!(doc.servers["srv-pass"].secret.as_deref(), Some("hunter2"));
        let tun: ServerProfile = serde_json::from_value(Value::Object(doc.servers["srv-tun"].server.clone())).unwrap();
        assert_eq!(tun.tunnels.len(), 1);
        assert_eq!(tun.port, 2222);
        assert_eq!(doc.deleted["srv-gone"], T0 + 2);
        // KDF settings in the header are the sync ones.
        assert_eq!(&data[..5], b"NTBK1");
        assert_eq!(u32::from_le_bytes(data[5..9].try_into().unwrap()), SYNC_KDF.m_cost);
        // Applying it to an empty app gives both servers and the secret.
        let out = merge(Input { doc, state: State::default(), local: vec![], secrets: BTreeMap::new(), now: T0 + 5, code: &code, keys_dir: Path::new("/k") });
        assert_eq!(names(&out.local), ["web", "db"]);
        assert_eq!(out.secrets.get("srv-pass"), Some(&Some("hunter2".into())));
    }
}
