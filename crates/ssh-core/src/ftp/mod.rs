//! FTP and FTPS (explicit `AUTH TLS` and implicit) file manager, with the same
//! listing / transfer / bulk-action shapes as the SFTP file manager (files.rs), so the
//! UI uses one Files view for both.
//!
//! One control connection per server profile, behind a lock: commands and transfers
//! run one after another on it. Nothing runs on a timer. Before a user action on a
//! connection that sat idle for a while, one `NOOP` checks it is still alive; if the
//! server has closed it (idle timeout), the action logs in again first.

pub mod list;
pub mod tls;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use suppaftp::tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream};
use suppaftp::types::FileType;
use suppaftp::{FtpError, Mode, Status};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::files::{check_delete_target, join, parse_mode, Cancel, ChmodScope, rel_parent, scan_upload, BulkReport, EntryKind, ItemError, Listing, RemoteEntry, TextFile, UploadPlan, MAX_EDIT_BYTES, MAX_ERRORS};
use crate::{Error, Result};
pub use tls::CertTrust;

type Stream = AsyncRustlsFtpStream;

const CHUNK: usize = 256 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Idle longer than this: send one NOOP before the next action to find a dead connection.
const IDLE_CHECK: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Security {
    /// Plain FTP: password and data in clear text.
    Plain,
    /// `AUTH TLS` on the normal port, then protected data connections (`PROT P`).
    Explicit,
    /// TLS from the first byte (usually port 990).
    Implicit,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FtpConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    pub security: Security,
    /// Passive (default): we open the data connections. Active: the server connects back to us.
    #[serde(default = "yes")]
    pub passive: bool,
}

fn yes() -> bool {
    true
}

impl std::fmt::Debug for FtpConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FtpConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("user", &self.user)
            .field("security", &self.security)
            .field("passive", &self.passive)
            .finish_non_exhaustive()
    }
}

struct Conn {
    ftp: Stream,
    home: String,
    mlsd: bool,
    rest: bool,
    last: Instant,
}

struct Inner {
    cfg: FtpConfig,
    password: Zeroizing<String>,
    conn: Option<Conn>,
}

/// One logged-in FTP server. Cheap to clone; clones share the control connection.
#[derive(Clone)]
pub struct FtpSession {
    inner: Arc<Mutex<Inner>>,
    trust: Arc<CertTrust>,
    label: Arc<str>,
}

/// Server reply or transport error as readable text.
fn ftp_err(e: FtpError) -> Error {
    match e {
        FtpError::UnexpectedResponse(r) => {
            let body = String::from_utf8_lossy(&r.body).trim().to_string();
            let code = r.status.code().to_string();
            let text = if body.starts_with(&code) { body } else { format!("{code} {body}") };
            if r.status == Status::NotLoggedIn || r.status == Status::InvalidCredentials {
                Error::Ftp(format!("authentication failed: {text}"))
            } else {
                Error::Ftp(text)
            }
        }
        FtpError::ConnectionError(io) => Error::Ftp(format!("connection: {io}")),
        other => Error::Ftp(other.to_string()),
    }
}

/// Errors after which the control connection can't be trusted any more.
fn is_conn_err(e: &FtpError) -> bool {
    match e {
        FtpError::ConnectionError(_) | FtpError::BadResponse | FtpError::SecureError(_) => true,
        FtpError::UnexpectedResponse(r) => r.status == Status::NotAvailable,
        _ => false,
    }
}

fn check_name(name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') || name.contains(['\r', '\n']) {
        return Err(Error::InvalidName(name.to_string()));
    }
    Ok(())
}

/// Path arguments go on one command line: CR/LF would let a second command in.
fn check_path(p: &str) -> Result<()> {
    if p.contains(['\r', '\n', '\0']) {
        return Err(Error::InvalidName(p.to_string()));
    }
    Ok(())
}

fn parent_of(p: &str) -> &str {
    match p.rsplit_once('/') {
        Some(("", _)) => "/",
        Some((a, _)) => a,
        None => ".",
    }
}

fn name_of(p: &str) -> &str {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or(p)
}

fn now_unix() -> u32 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as u32).unwrap_or(0)
}

fn fail(r: &mut BulkReport, path: &str, err: impl std::fmt::Display) {
    r.failed += 1;
    if r.errors.len() < MAX_ERRORS {
        r.errors.push(ItemError { path: path.to_string(), error: err.to_string() });
    }
}

async fn open(cfg: &FtpConfig, password: &str, trust: &CertTrust) -> Result<Conn> {
    let tcp = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect((cfg.host.as_str(), cfg.port)))
        .await
        .map_err(|_| Error::Timeout)??;
    let v6 = tcp.peer_addr().map(|a| a.is_ipv6()).unwrap_or(false);
    let rejected = tls::Rejected::default();
    let connector = || -> Result<AsyncRustlsConnector> {
        Ok(AsyncRustlsConnector::from(tls::connector(trust.trusted(&cfg.host, cfg.port), rejected.clone()).map_err(Error::Ftp)?))
    };
    let handshake = async {
        match cfg.security {
            Security::Plain => Stream::connect_with_stream(tcp).await,
            Security::Explicit => match Stream::connect_with_stream(tcp).await {
                Ok(s) => s.into_secure(connector()?, &cfg.host).await,
                Err(e) => Err(e),
            },
            Security::Implicit => Stream::connect_secure_implicit_with_stream(tcp, connector()?, &cfg.host).await,
        }
        .map_err(|e| match rejected.lock().unwrap().take() {
            Some((fingerprint, reason)) => {
                let changed = !trust.trusted(&cfg.host, cfg.port).is_empty();
                Error::CertUntrusted { host: cfg.host.clone(), port: cfg.port, fingerprint, reason, changed }
            }
            None => ftp_err(e),
        })
    };
    let mut ftp = tokio::time::timeout(CONNECT_TIMEOUT, handshake).await.map_err(|_| Error::Timeout)??;
    if cfg.security == Security::Implicit {
        // suppaftp sends these only after AUTH TLS; without PROT P the server would send
        // the data connections in clear text while we expect TLS on them.
        ftp.custom_command("PBSZ 0", &[Status::CommandOk]).await.map_err(ftp_err)?;
        ftp.custom_command("PROT P", &[Status::CommandOk]).await.map_err(ftp_err)?;
    }
    if cfg.passive {
        // EPSV on IPv6 (PASV is IPv4-only). For PASV, connect to the address of the control
        // connection, not the one in the reply: servers behind NAT often announce a private one.
        if v6 {
            ftp.set_mode(Mode::ExtendedPassive);
        } else {
            ftp.set_passive_nat_workaround(true);
        }
    } else {
        ftp = ftp.active_mode(Duration::from_secs(30));
    }
    let user = if cfg.user.is_empty() { "anonymous" } else { cfg.user.as_str() };
    ftp.login(user, password).await.map_err(ftp_err)?;
    ftp.transfer_type(FileType::Binary).await.map_err(ftp_err)?;
    let home = ftp.pwd().await.unwrap_or_else(|_| "/".into());
    // FEAT is optional (old servers): without it, LIST and no resume.
    let feats = ftp.feat().await.unwrap_or_default();
    let has = |k: &str| feats.keys().any(|f| f.eq_ignore_ascii_case(k));
    Ok(Conn { ftp, home, mlsd: has("MLST"), rest: has("REST"), last: Instant::now() })
}

impl FtpSession {
    /// Connects and logs in. A certificate that fails validation and isn't trusted yet
    /// gives [`Error::CertUntrusted`]: trust it with [`CertTrust::trust`], then connect again.
    pub async fn connect(cfg: FtpConfig, trust: Arc<CertTrust>) -> Result<Self> {
        let password = Zeroizing::new(cfg.password.clone());
        let mut cfg = cfg;
        cfg.password.clear();
        let conn = open(&cfg, &password, &trust).await?;
        let label = format!("{}@{}:{}", cfg.user, cfg.host, cfg.port);
        Ok(Self { inner: Arc::new(Mutex::new(Inner { cfg, password, conn: Some(conn) })), trust, label: label.into() })
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    /// The control connection, logged in and checked if it sat idle.
    async fn ready<'a>(&self, g: &'a mut Inner) -> Result<&'a mut Conn> {
        if let Some(c) = g.conn.as_mut() {
            if c.last.elapsed() > IDLE_CHECK && c.ftp.noop().await.is_err() {
                tracing::info!("ftp {}: connection was closed, logging in again", self.label);
                g.conn = None;
            }
        }
        if g.conn.is_none() {
            g.conn = Some(open(&g.cfg, &g.password, &self.trust).await?);
        }
        let c = g.conn.as_mut().unwrap();
        c.last = Instant::now();
        Ok(c)
    }

    /// Runs after each action: a broken connection is dropped (the next action reconnects).
    fn after<T>(g: &mut Inner, r: std::result::Result<T, FtpError>) -> Result<T> {
        match r {
            Ok(v) => {
                if let Some(c) = g.conn.as_mut() {
                    c.last = Instant::now();
                }
                Ok(v)
            }
            Err(e) => {
                if is_conn_err(&e) {
                    g.conn = None;
                }
                Err(ftp_err(e))
            }
        }
    }

    pub async fn disconnect(&self) {
        let mut g = self.inner.lock().await;
        if let Some(mut c) = g.conn.take() {
            let _ = tokio::time::timeout(Duration::from_secs(3), c.ftp.quit()).await;
        }
    }

    fn resolve(home: &str, p: &str) -> String {
        let p = p.trim();
        if p.is_empty() || p == "~" {
            home.to_string()
        } else if let Some(rest) = p.strip_prefix("~/") {
            join(home, rest)
        } else if p.starts_with('/') {
            p.to_string()
        } else {
            join(home, p)
        }
    }

    // ── listing ──

    /// Lists `dir` (absolute). MLSD when the server has it, else `LIST -a`, else `LIST`.
    async fn entries(c: &mut Conn, dir: &str) -> std::result::Result<Vec<RemoteEntry>, FtpError> {
        c.ftp.cwd(dir).await?;
        if c.mlsd {
            match c.ftp.mlsd(None).await {
                Ok(lines) => return Ok(lines.iter().filter_map(|l| list::parse_mlsd(l, dir)).collect()),
                Err(e) if is_conn_err(&e) => return Err(e),
                Err(_) => c.mlsd = false,
            }
        }
        // `-a` shows dot files on vsftpd / pure-ftpd; servers that don't take options say 5xx.
        let lines = match c.ftp.list(Some("-a")).await {
            Ok(l) => l,
            Err(e) if is_conn_err(&e) => return Err(e),
            Err(_) => c.ftp.list(None).await?,
        };
        let now = now_unix();
        Ok(lines.iter().filter_map(|l| list::parse_list(l, dir, now)).collect())
    }

    pub async fn list_dir(&self, path: &str) -> Result<Listing> {
        check_path(path)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let dir = Self::resolve(&c.home, path);
        let r = async {
            c.ftp.cwd(&dir).await?;
            let abs = c.ftp.pwd().await.unwrap_or_else(|_| dir.clone());
            let mut entries = Self::entries(c, &abs).await?;
            entries.sort_by_key(|e| (e.kind != EntryKind::Dir, e.name.to_lowercase()));
            Ok(Listing { path: abs, entries })
        }
        .await;
        Self::after(&mut g, r)
    }

    /// Follows links (CWD into it): for opening a symlink from the list.
    pub async fn is_dir(&self, path: &str) -> Result<bool> {
        check_path(path)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        match c.ftp.cwd(path).await {
            Ok(()) => Ok(true),
            Err(e) if is_conn_err(&e) => Self::after(&mut g, Err(e)),
            Err(_) => Ok(false),
        }
    }

    /// The entry for `path` as its parent folder lists it (links are not followed).
    async fn stat(c: &mut Conn, path: &str) -> std::result::Result<Option<RemoteEntry>, FtpError> {
        let name = name_of(path);
        let parent = parent_of(path);
        match Self::entries(c, parent).await {
            Ok(list) => Ok(list.into_iter().find(|e| e.name == name)),
            Err(e) if is_conn_err(&e) => Err(e),
            Err(_) => Ok(None),
        }
    }

    async fn exists(c: &mut Conn, path: &str) -> std::result::Result<bool, FtpError> {
        if c.mlsd {
            match c.ftp.mlst(Some(path)).await {
                Ok(_) => return Ok(true),
                Err(e) if is_conn_err(&e) => return Err(e),
                Err(FtpError::UnexpectedResponse(r)) if r.status == Status::FileUnavailable => return Ok(false),
                Err(_) => {}
            }
        }
        Ok(Self::stat(c, path).await?.is_some())
    }

    // ── single actions ──

    pub async fn mkdir(&self, dir: &str, name: &str) -> Result<String> {
        check_name(name)?;
        check_path(dir)?;
        let p = join(dir, name);
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = c.ftp.mkdir(&p).await;
        Self::after(&mut g, r).map(|()| p)
    }

    pub async fn rename(&self, from: &str, new_name: &str) -> Result<String> {
        check_name(new_name)?;
        check_path(from)?;
        let to = join(parent_of(from), new_name);
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = async {
            if Self::exists(c, &to).await? {
                return Ok(Err(Error::Exists(to.clone())));
            }
            c.ftp.rename(from, &to).await.map(|()| Ok(to.clone()))
        }
        .await;
        Self::after(&mut g, r)?
    }

    /// Deletes a file, link or **empty** folder.
    pub async fn remove(&self, path: &str) -> Result<()> {
        check_path(path)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = match c.ftp.rm(path).await {
            Err(e) if !is_conn_err(&e) => c.ftp.rmdir(path).await.map_err(|_| e),
            r => r,
        };
        Self::after(&mut g, r)
    }

    /// `SITE CHMOD` (most Unix servers have it; Windows servers usually don't). `mode`: octal like `644`.
    pub async fn chmod(&self, path: &str, mode: &str) -> Result<()> {
        let r = self.chmod_many(path, mode, ChmodScope::This, |_, _| {}).await?;
        match r.errors.into_iter().next() {
            Some(e) => Err(Error::Ftp(e.error)),
            None => Ok(()),
        }
    }

    /// `SITE CHMOD` for `path` and, with a recursive `scope`, everything below it (links
    /// are skipped, never followed). A server without SITE CHMOD fails on the first item
    /// with a clear error. `progress(done, total)` counts items.
    pub async fn chmod_many(&self, path: &str, mode: &str, scope: ChmodScope, mut progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        check_path(path)?;
        let bits = parse_mode(mode)?;
        let mode = if bits > 0o777 { format!("{bits:04o}") } else { format!("{bits:03o}") };
        let unsupported = |m: String| {
            if m.starts_with("500") || m.starts_with("502") || m.starts_with("504") {
                Error::Ftp(format!("this server does not support SITE CHMOD ({m})"))
            } else {
                Error::Ftp(m)
            }
        };
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let mut report = BulkReport::default();
        let r = async {
            progress(0, 0);
            let mut targets: Vec<String> = Vec::new();
            if scope == ChmodScope::This {
                targets.push(path.to_string());
            } else {
                match Self::stat(c, path).await? {
                    Some(top) if top.kind == EntryKind::Dir => {
                        for e in Self::walk(c, top, &mut report).await? {
                            if matches!(e.kind, EntryKind::Dir | EntryKind::File) && scope.applies(e.kind == EntryKind::Dir) {
                                targets.push(e.path);
                            }
                        }
                    }
                    Some(top) if top.kind == EntryKind::Symlink => {
                        return Ok(Err(Error::Refused(format!("{path} is a link: change the permissions of its target instead"))));
                    }
                    _ => targets.push(path.to_string()),
                }
            }
            let total = targets.len() as u64;
            progress(0, total);
            for (i, t) in targets.iter().enumerate() {
                match c.ftp.site(format!("CHMOD {mode} {t}")).await {
                    Ok(_) => report.done += 1,
                    Err(e) if is_conn_err(&e) => return Err(e),
                    Err(e) => {
                        let err = unsupported(ftp_err(e).to_string());
                        if i == 0 && err.to_string().contains("does not support") {
                            return Ok(Err(err));
                        }
                        fail(&mut report, t, err);
                    }
                }
                progress(i as u64 + 1, total);
            }
            Ok(Ok(()))
        }
        .await;
        Self::after(&mut g, r)??;
        Ok(report)
    }

    // ── editor ──

    pub async fn open_text(&self, path: &str) -> Result<TextFile> {
        check_path(path)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = async {
            if let Ok(n) = c.ftp.size(path).await {
                if n as u64 > MAX_EDIT_BYTES {
                    return Ok(Err(Error::TooLarge(n as u64)));
                }
            }
            let mut s = c.ftp.retr_as_stream(path).await?;
            let mut buf = Vec::new();
            let read = (&mut s).take(MAX_EDIT_BYTES + 1).read_to_end(&mut buf).await;
            if let Err(e) = read {
                return Err(FtpError::ConnectionError(e));
            }
            s.finish().await?;
            Ok(Ok(buf))
        }
        .await;
        let buf = Self::after(&mut g, r)??;
        if buf.len() as u64 > MAX_EDIT_BYTES {
            return Err(Error::TooLarge(buf.len() as u64));
        }
        let content = String::from_utf8(buf).map_err(|_| Error::NotText)?;
        Ok(TextFile { content, real_path: path.to_string() })
    }

    /// Overwrites `path` (STOR). FTP has no way to pin what a path resolves to.
    pub async fn save_text(&self, path: &str, content: &str) -> Result<()> {
        check_path(path)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = async {
            let mut s = c.ftp.put_with_stream(path).await?;
            s.write_all(content.as_bytes()).await.map_err(FtpError::ConnectionError)?;
            s.finish().await
        }
        .await;
        Self::after(&mut g, r)
    }

    // ── transfers ──

    /// RETR `remote` into `local` via `local.nanotunnel-part`. A part file left by an
    /// interrupted download is continued with REST when the server supports it.
    /// `progress(done, total)`; `total` is 0 if the server has no SIZE.
    async fn retr_to(
        c: &mut Conn,
        remote: &str,
        local: &Path,
        cancel: &Cancel,
        progress: &mut (dyn FnMut(u64, u64) + Send),
    ) -> std::result::Result<Result<u64>, FtpError> {
        if cancel.is_cancelled() {
            return Ok(Err(Error::Cancelled));
        }
        let total = match c.ftp.size(remote).await {
            Ok(n) => Some(n as u64),
            Err(e) if is_conn_err(&e) => return Err(e),
            Err(_) => {
                // SIZE fails on folders (and on servers without SIZE).
                match c.ftp.cwd(remote).await {
                    Ok(()) => return Ok(Err(Error::NotRegular(remote.to_string()))),
                    Err(e) if is_conn_err(&e) => return Err(e),
                    Err(_) => None,
                }
            }
        };
        let Some(fname) = local.file_name() else { return Ok(Err(Error::InvalidName(local.display().to_string()))) };
        let mut part_name = fname.to_os_string();
        part_name.push(".nanotunnel-part");
        let part = local.with_file_name(part_name);
        let have = tokio::fs::symlink_metadata(&part).await.ok().filter(|m| m.is_file()).map(|m| m.len()).unwrap_or(0);
        let mut offset = match total {
            Some(t) if c.rest && have > 0 && have < t => have,
            _ => 0,
        };
        for attempt in 0..2 {
            if offset == 0 {
                match tokio::fs::remove_file(&part).await {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Ok(Err(e.into())),
                }
            }
            let file = if offset > 0 {
                tokio::fs::OpenOptions::new().append(true).open(&part).await
            } else {
                tokio::fs::OpenOptions::new().write(true).create_new(true).open(&part).await
            };
            let mut dst = match file {
                Ok(f) => f,
                Err(e) => return Ok(Err(e.into())),
            };
            if offset > 0 {
                c.ftp.resume_transfer(offset as usize).await?;
            }
            let mut s = match c.ftp.retr_as_stream(remote).await {
                Ok(s) => s,
                // REST refused although FEAT listed it: start over once.
                Err(e) if offset > 0 && attempt == 0 && !is_conn_err(&e) => {
                    offset = 0;
                    continue;
                }
                Err(e) => {
                    drop(dst);
                    if offset == 0 {
                        tokio::fs::remove_file(&part).await.ok();
                    }
                    return Err(e);
                }
            };
            let mut done = offset;
            let mut buf = vec![0u8; CHUNK];
            let copied: std::io::Result<()> = async {
                loop {
                    if cancel.is_cancelled() {
                        return Ok(());
                    }
                    let n = s.read(&mut buf).await?;
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buf[..n]).await?;
                    done += n as u64;
                    progress(done, total.unwrap_or(0).max(done));
                }
                dst.flush().await
            }
            .await;
            drop(dst);
            if copied.is_ok() && cancel.is_cancelled() {
                // The user stopped it: no part file kept for a resume. ABOR keeps the
                // control connection usable (if that fails it is dropped and reopened).
                tokio::fs::remove_file(&part).await.ok();
                c.ftp.abort(s).await?;
                return Ok(Err(Error::Cancelled));
            }
            if let Err(e) = copied {
                // Kept for a later resume if the server can resume; else removed.
                drop(s);
                if !c.rest {
                    tokio::fs::remove_file(&part).await.ok();
                }
                return Err(FtpError::ConnectionError(e));
            }
            s.finish().await?;
            if let Err(e) = tokio::fs::rename(&part, local).await {
                return Ok(Err(e.into()));
            }
            progress(done, done);
            return Ok(Ok(done));
        }
        unreachable!()
    }

    pub async fn download(&self, remote: &str, local: &Path, progress: impl FnMut(u64, u64) + Send) -> Result<u64> {
        self.download_with_cancel(remote, local, &Cancel::default(), progress).await
    }

    /// [`Self::download`] that stops between chunks when `cancel` is set (part file removed).
    pub async fn download_with_cancel(&self, remote: &str, local: &Path, cancel: &Cancel, mut progress: impl FnMut(u64, u64) + Send) -> Result<u64> {
        check_path(remote)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = Self::retr_to(c, remote, local, cancel, &mut progress).await;
        let r = Self::after(&mut g, r);
        Self::cancelled(cancel, &mut g, r)?
    }

    /// After a cancel, whatever went wrong while stopping is reported as [`Error::Cancelled`],
    /// and the control connection is dropped (its replies may be out of step); the next
    /// action logs in again.
    fn cancelled<T>(cancel: &Cancel, g: &mut Inner, r: Result<T>) -> Result<T> {
        match r {
            Err(_) if cancel.is_cancelled() => {
                g.conn = None;
                Err(Error::Cancelled)
            }
            r => r,
        }
    }

    /// Uploads into `remote_dir` as `name.nanotunnel-part`, then renames it into place.
    /// Refuses to overwrite. A part file left on the server by an interrupted upload is
    /// continued with REST when the server supports it.
    pub async fn upload(&self, local: &Path, remote_dir: &str, progress: impl FnMut(u64, u64) + Send) -> Result<String> {
        self.upload_with_cancel(local, remote_dir, &Cancel::default(), progress).await
    }

    /// [`Self::upload`] that stops between chunks when `cancel` is set (the part file on
    /// the server is removed).
    pub async fn upload_with_cancel(&self, local: &Path, remote_dir: &str, cancel: &Cancel, mut progress: impl FnMut(u64, u64) + Send) -> Result<String> {
        let name = local.file_name().and_then(|n| n.to_str()).ok_or_else(|| Error::InvalidName(local.display().to_string()))?;
        check_name(name)?;
        check_path(remote_dir)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let r = Self::stor_from(c, local, remote_dir, cancel, &mut progress).await;
        let r = Self::after(&mut g, r);
        Self::cancelled(cancel, &mut g, r)?
    }

    /// [`Self::upload`] on an open connection. The outer error is the connection's,
    /// the inner one this file's.
    async fn stor_from(
        c: &mut Conn,
        local: &Path,
        remote_dir: &str,
        cancel: &Cancel,
        progress: &mut (dyn FnMut(u64, u64) + Send),
    ) -> std::result::Result<Result<String>, FtpError> {
        if cancel.is_cancelled() {
            return Ok(Err(Error::Cancelled));
        }
        let Some(name) = local.file_name().and_then(|n| n.to_str()) else {
            return Ok(Err(Error::InvalidName(local.display().to_string())));
        };
        if let Err(e) = check_name(name).and_then(|()| check_path(remote_dir)) {
            return Ok(Err(e));
        }
        let remote = join(remote_dir, name);
        let part = join(remote_dir, &format!("{name}.nanotunnel-part"));
        let mut src = match tokio::fs::File::open(local).await {
            Ok(f) => f,
            Err(e) => return Ok(Err(e.into())),
        };
        let total = match src.metadata().await {
            Ok(m) => m.len(),
            Err(e) => return Ok(Err(e.into())),
        };
        {
            if Self::exists(c, &remote).await? {
                return Ok(Err(Error::Exists(remote.clone())));
            }
            let mut offset = if c.rest {
                match c.ftp.size(&part).await {
                    Ok(n) if (n as u64) < total => n as u64,
                    Err(e) if is_conn_err(&e) => return Err(e),
                    _ => 0,
                }
            } else {
                0
            };
            for attempt in 0..2 {
                if let Err(e) = src.seek(std::io::SeekFrom::Start(offset)).await {
                    return Ok(Err(e.into()));
                }
                if offset > 0 {
                    c.ftp.resume_transfer(offset as usize).await?;
                }
                let mut s = match c.ftp.put_with_stream(&part).await {
                    Ok(s) => s,
                    Err(e) if offset > 0 && attempt == 0 && !is_conn_err(&e) => {
                        offset = 0;
                        continue;
                    }
                    Err(e) => return Err(e),
                };
                let mut done = offset;
                let mut buf = vec![0u8; CHUNK];
                loop {
                    if cancel.is_cancelled() {
                        // End the upload normally (ABOR replies differ between servers on
                        // STOR), then remove the part file: the user stopped it, no resume.
                        s.finish().await?;
                        c.ftp.rm(&part).await?;
                        return Ok(Err(Error::Cancelled));
                    }
                    let n = src.read(&mut buf).await.map_err(FtpError::ConnectionError)?;
                    if n == 0 {
                        break;
                    }
                    s.write_all(&buf[..n]).await.map_err(FtpError::ConnectionError)?;
                    done += n as u64;
                    progress(done, total);
                }
                s.finish().await?;
                // Someone may have created it meanwhile; don't rename over it.
                if Self::exists(c, &remote).await? {
                    return Ok(Err(Error::Exists(remote.clone())));
                }
                c.ftp.rename(&part, &remote).await?;
                progress(total, total);
                return Ok(Ok(remote.clone()));
            }
            unreachable!()
        }
    }

    // ── bulk actions (multi-select) ──

    /// All entries under `root` (a folder), children before their folder. Links are
    /// listed as entries, never followed.
    async fn walk(c: &mut Conn, root: RemoteEntry, report: &mut BulkReport) -> std::result::Result<Vec<RemoteEntry>, FtpError> {
        let mut out = Vec::new();
        let mut stack = vec![(root, false)];
        while let Some((e, expanded)) = stack.pop() {
            if e.kind == EntryKind::Dir && !expanded {
                let path = e.path.clone();
                stack.push((e, true));
                match Self::entries(c, &path).await {
                    Ok(children) => stack.extend(children.into_iter().map(|ch| (ch, false))),
                    Err(err) if is_conn_err(&err) => return Err(err),
                    Err(err) => fail(report, &path, ftp_err(err)),
                }
            } else {
                out.push(e);
            }
        }
        Ok(out)
    }

    /// Recursive delete: files, links (never followed) and folders with everything inside.
    /// Refuses `/`, the login folder and folders that contain it. Progress counts entries.
    pub async fn remove_many(&self, paths: &[String], mut progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let mut report = BulkReport::default();
        let home = c.home.clone();
        let r = async {
            let mut all = Vec::new();
            for p in paths {
                let norm = match check_path(p).and_then(|()| check_delete_target(p, &home)) {
                    Ok(n) => n,
                    Err(e) => {
                        fail(&mut report, p, e);
                        continue;
                    }
                };
                match Self::stat(c, &norm).await? {
                    None => fail(&mut report, &norm, "not found"),
                    Some(e) => all.extend(Self::walk(c, e, &mut report).await?),
                }
            }
            let total = all.len() as u64;
            progress(0, total);
            for (i, e) in all.iter().enumerate() {
                let res = if e.kind == EntryKind::Dir { c.ftp.rmdir(&e.path).await } else { c.ftp.rm(&e.path).await };
                match res {
                    Ok(()) => report.done += 1,
                    Err(err) if is_conn_err(&err) => return Err(err),
                    Err(err) => fail(&mut report, &e.path, ftp_err(err)),
                }
                progress(i as u64 + 1, total);
            }
            Ok(())
        }
        .await;
        Self::after(&mut g, r)?;
        Ok(report)
    }

    /// Moves each path into `dest_dir` (RNFR/RNTO). Never overwrites.
    pub async fn move_many(&self, paths: &[String], dest_dir: &str) -> Result<BulkReport> {
        check_path(dest_dir)?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let dest = Self::resolve(&c.home, dest_dir);
        let mut report = BulkReport::default();
        let r = async {
            for p in paths {
                if check_path(p).is_err() {
                    fail(&mut report, p, Error::InvalidName(p.clone()));
                    continue;
                }
                let to = join(&dest, name_of(p));
                if to == *p {
                    continue;
                }
                if dest == *p || dest.starts_with(&format!("{}/", p.trim_end_matches('/'))) {
                    fail(&mut report, p, "can't move a folder into itself");
                    continue;
                }
                if Self::exists(c, &to).await? {
                    fail(&mut report, p, Error::Exists(to));
                    continue;
                }
                match c.ftp.rename(p, &to).await {
                    Ok(()) => report.done += 1,
                    Err(e) if is_conn_err(&e) => return Err(e),
                    Err(e) => fail(&mut report, p, ftp_err(e)),
                }
            }
            Ok(())
        }
        .await;
        Self::after(&mut g, r)?;
        Ok(report)
    }

    /// Downloads files and folders (recursively) into `local_dir`. Never overwrites local
    /// files. Links and special entries are skipped. Progress in bytes.
    pub async fn download_many(&self, paths: &[String], local_dir: &Path, progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        self.download_many_with_cancel(paths, local_dir, &Cancel::default(), progress).await
    }

    /// [`Self::download_many`] that stops between chunks and files when `cancel` is set.
    pub async fn download_many_with_cancel(
        &self,
        paths: &[String],
        local_dir: &Path,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<BulkReport> {
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let mut report = BulkReport::default();
        let r = async {
            // (remote file, local path, size)
            let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
            let mut dirs: Vec<PathBuf> = Vec::new();
            for p in paths {
                if check_path(p).is_err() {
                    fail(&mut report, p, Error::InvalidName(p.clone()));
                    continue;
                }
                let Some(top) = Self::stat(c, p).await? else {
                    fail(&mut report, p, "not found");
                    continue;
                };
                let base = parent_of(&top.path).to_string();
                let items = if top.kind == EntryKind::Dir { Self::walk(c, top, &mut report).await? } else { vec![top] };
                for e in items {
                    // Local path from the names below `base`; every part must be a plain name.
                    let rel = e.path.strip_prefix(&base).unwrap_or(&e.path).trim_start_matches('/');
                    let parts: Vec<&str> = rel.split('/').collect();
                    if parts.iter().any(|n| n.is_empty() || *n == "." || *n == ".." || n.contains('\\') || n.contains('\0')) {
                        fail(&mut report, &e.path, "unsafe name for a local file");
                        continue;
                    }
                    let local = parts.iter().fold(local_dir.to_path_buf(), |acc, n| acc.join(n));
                    match e.kind {
                        EntryKind::Dir => dirs.push(local),
                        EntryKind::File => files.push((e.path, local, e.size)),
                        _ => report.skipped.push(e.path),
                    }
                }
            }
            // Parents first (walk lists children before their folder).
            dirs.sort();
            for d in &dirs {
                if let Err(e) = tokio::fs::create_dir_all(d).await {
                    fail(&mut report, &d.display().to_string(), e);
                }
            }
            let total: u64 = files.iter().map(|f| f.2).sum();
            let mut base = 0u64;
            cancel.set_files_total(files.len());
            progress(0, total);
            for (remote, local, size) in files {
                if tokio::fs::symlink_metadata(&local).await.is_ok() {
                    fail(&mut report, &remote, Error::Exists(local.display().to_string()));
                    base += size;
                    cancel.file_done();
                    continue;
                }
                if let Some(parent) = local.parent() {
                    tokio::fs::create_dir_all(parent).await.ok();
                }
                let mut p = |d: u64, _t: u64| progress(base + d.min(size), total);
                match Self::retr_to(c, &remote, &local, cancel, &mut p).await? {
                    Ok(n) => {
                        report.done += 1;
                        report.bytes += n;
                    }
                    Err(Error::Cancelled) => return Ok(Err(Error::Cancelled)),
                    Err(e) => fail(&mut report, &remote, e),
                }
                base += size;
                cancel.file_done();
                progress(base, total);
            }
            Ok(Ok(()))
        }
        .await;
        let r = Self::after(&mut g, r);
        Self::cancelled(cancel, &mut g, r)??;
        Ok(report)
    }

    /// Uploads local files and folders (recursively) into `remote_dir`. Folders are
    /// created (an existing remote folder is merged into); files never overwrite.
    /// Links and special files inside folders are skipped. Progress in bytes
    /// (total 0 while scanning).
    pub async fn upload_many(&self, locals: &[PathBuf], remote_dir: &str, progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        self.upload_many_with_cancel(locals, remote_dir, &Cancel::default(), progress).await
    }

    /// [`Self::upload_many`] that stops between chunks and files when `cancel` is set
    /// (files already uploaded stay; the one being sent is removed).
    pub async fn upload_many_with_cancel(
        &self,
        locals: &[PathBuf],
        remote_dir: &str,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<BulkReport> {
        check_path(remote_dir)?;
        progress(0, 0);
        let (UploadPlan { dirs, files }, mut report) = scan_upload(locals, check_name).await?;
        cancel.check()?;
        let mut g = self.inner.lock().await;
        let c = self.ready(&mut g).await?;
        let dest = Self::resolve(&c.home, remote_dir);
        let r = async {
            let mut ok_dirs: std::collections::HashSet<&str> = std::collections::HashSet::new();
            for rel in &dirs {
                if cancel.is_cancelled() {
                    return Ok(Err(Error::Cancelled));
                }
                if rel_parent(rel).is_some_and(|p| !ok_dirs.contains(p)) {
                    continue; // its parent failed (already reported)
                }
                let remote = join(&dest, rel);
                match c.ftp.mkdir(&remote).await {
                    Ok(()) => {
                        ok_dirs.insert(rel);
                    }
                    Err(e) if is_conn_err(&e) => return Err(e),
                    // Already there: merge only into a real folder (links are listed as links).
                    Err(e) => match Self::stat(c, &remote).await? {
                        Some(st) if st.kind == EntryKind::Dir => {
                            ok_dirs.insert(rel);
                        }
                        Some(_) => fail(&mut report, &remote, Error::Exists(remote.clone())),
                        None => fail(&mut report, &remote, ftp_err(e)),
                    },
                }
            }
            let total: u64 = files.iter().map(|f| f.2).sum();
            let mut base = 0u64;
            cancel.set_files_total(files.len());
            progress(0, total);
            for (local, rel, size) in &files {
                let size = *size;
                if !rel.is_empty() && !ok_dirs.contains(rel.as_str()) {
                    base += size;
                    cancel.file_done();
                    continue;
                }
                let dir = if rel.is_empty() { dest.clone() } else { join(&dest, rel) };
                let mut p = |d: u64, _t: u64| progress(base + d.min(size), total);
                match Self::stor_from(c, local, &dir, cancel, &mut p).await {
                    Ok(Ok(_)) => {
                        report.done += 1;
                        report.bytes += size;
                    }
                    Ok(Err(Error::Cancelled)) => return Ok(Err(Error::Cancelled)),
                    Ok(Err(e)) => fail(&mut report, &local.display().to_string(), e),
                    Err(e) if is_conn_err(&e) => return Err(e),
                    Err(e) => fail(&mut report, &local.display().to_string(), ftp_err(e)),
                }
                base += size;
                cancel.file_done();
                progress(base.min(total), total);
            }
            Ok(Ok(()))
        }
        .await;
        let r = Self::after(&mut g, r);
        Self::cancelled(cancel, &mut g, r)??;
        Ok(report)
    }
}
