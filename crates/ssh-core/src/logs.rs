//! Log viewer: discovery of `/var/log`, tail / follow of plain files and the
//! systemd journal.
//!
//! Server-load rules: files are only ever touched through the already-open
//! SFTP channel (stat, readdir, ranged reads), so viewing or following a file
//! starts no process on the server. The journal needs `journalctl`: one exec
//! per view, and ONE long-lived `journalctl -f` while the user follows it,
//! closed as soon as they stop.

use std::io::SeekFrom;
use std::path::Path;
use std::time::Duration;

use russh::ChannelMsg;
use russh_sftp::client::fs::File;
use russh_sftp::protocol::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::oneshot;

use crate::{Error, Result, SshSession};

pub const LOG_ROOT: &str = "/var/log";
/// Backwards reading: first chunk 64 KiB (covers a typical 200-line tail in
/// one request), later chunks 240 KiB (just under OpenSSH's 255 KiB read size).
const FIRST_CHUNK: u64 = 64 * 1024;
const NEXT_CHUNK: u64 = 240 * 1024;
/// Never read more than this to find N lines.
pub const TAIL_CAP: u64 = 8 * 1024 * 1024;
pub const MAX_LINES: usize = 5000;
/// One very long line is cut here so the UI never gets a multi-MiB row.
pub const MAX_LINE_BYTES: usize = 64 * 1024;
/// Follow: if more than this appeared between two polls, skip to the last
/// `FOLLOW_RESUME` bytes instead of shipping it all.
const FOLLOW_JUMP: u64 = 4 * 1024 * 1024;
const FOLLOW_RESUME: u64 = 1024 * 1024;
pub const FOLLOW_INTERVAL: Duration = Duration::from_millis(1500);
/// Lines per event sent to the UI.
const BATCH: usize = 1000;
pub const DOWNLOAD_CAP: u64 = 50 * 1024 * 1024;
/// Discovery stops after this many files (a /var/log with thousands of
/// rotated files is not unusual on old servers).
const MAX_SOURCES: usize = 3000;

pub const PERMISSION_HINT: &str = "Your SSH user can't read this log. Add it to the log groups, then reconnect:\n  sudo usermod -aG adm,systemd-journal $USER";

// ---------------------------------------------------------------- types

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum LogGroup {
    System,
    Web,
    Databases,
    Apps,
    Custom,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSource {
    /// Absolute path on the server.
    pub path: String,
    /// Path relative to /var/log (or the full path for custom sources).
    pub name: String,
    /// `name` without its rotation suffix: rotated files share it with their live file.
    pub base: String,
    pub size: u64,
    /// Unix seconds (server clock).
    pub mtime: Option<u32>,
    pub group: LogGroup,
    pub rotated: bool,
    pub compressed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    pub sources: Vec<LogSource>,
    /// `journalctl` exists on the server.
    pub journal: bool,
    /// Folders under /var/log we could not list (permission denied).
    pub denied: Vec<String>,
    /// More than MAX_SOURCES files; the rest are not listed.
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailResult {
    pub lines: Vec<String>,
    /// File size when read; following starts here.
    pub size: u64,
    pub mtime: Option<u32>,
    /// The 8 MiB cap was hit before N lines were found.
    pub capped: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FollowEvent {
    Lines { lines: Vec<String> },
    /// The file got smaller (truncated or rotated); reading restarts at 0.
    Rotated,
    /// Too much was written between two polls; `bytes` were skipped.
    Skipped { bytes: u64 },
    /// A non-fatal problem (e.g. file missing for a moment during rotation)
    /// or stderr text from journalctl.
    Error { message: String, permission: bool },
    /// The stream is over (stopped, session closed or journalctl exited).
    Ended,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalFilter {
    pub unit: Option<String>,
    /// emerg/alert/crit/err/warning/notice/info/debug
    pub priority: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalView {
    pub lines: Vec<String>,
    /// journalctl's stderr, e.g. the "not seeing messages from other users" hint.
    pub warning: Option<String>,
    /// The warning is a permission problem.
    pub permission: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub bytes: u64,
    /// Only the last DOWNLOAD_CAP bytes were copied.
    pub truncated: bool,
}

// ---------------------------------------------------------------- pure helpers

/// Quote for a POSIX shell: `'…'` with embedded quotes as `'\''`.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

const COMPRESSED: [&str; 7] = [".gz", ".xz", ".zst", ".bz2", ".lz4", ".zip", ".z"];

/// Splits a log file name into (base name, rotated?, compressed?).
/// Recognises `x.1`, `x.2.gz`, `x.gz`, `x.xz`, `x.zst`, `x-20240101`,
/// `x-20240101.gz`, `x.old`.
pub fn rotation_info(name: &str) -> (String, bool, bool) {
    let mut base = name.to_string();
    let lower = name.to_ascii_lowercase();
    let mut compressed = false;
    for ext in COMPRESSED {
        if lower.ends_with(ext) && lower.len() > ext.len() {
            base.truncate(base.len() - ext.len());
            compressed = true;
            break;
        }
    }
    let mut rotated = compressed;
    // `.N` (logrotate numbering)
    if let Some((head, tail)) = base.rsplit_once('.') {
        let numbered = !tail.is_empty() && tail.len() <= 4 && tail.bytes().all(|b| b.is_ascii_digit());
        if !head.is_empty() && (numbered || tail.eq_ignore_ascii_case("old")) {
            base = head.to_string();
            rotated = true;
        }
    }
    // `-YYYYMMDD` (dateext), optionally `-YYYYMMDDHH`
    if let Some((head, tail)) = base.rsplit_once('-') {
        if !head.is_empty() && (tail.len() == 8 || tail.len() == 10) && tail.bytes().all(|b| b.is_ascii_digit()) && tail.starts_with("20") {
            base = head.to_string();
            rotated = true;
        }
    }
    (base, rotated, compressed)
}

const SYSTEM_FILES: [&str; 26] = [
    "syslog", "messages", "auth.log", "secure", "kern.log", "dmesg", "daemon.log", "cron", "cron.log", "boot.log",
    "user.log", "debug", "mail.log", "maillog", "mail.err", "mail.warn", "mail.info", "dpkg.log", "alternatives.log",
    "ufw.log", "cloud-init.log", "cloud-init-output.log", "yum.log", "dnf.log", "audit.log", "fail2ban.log",
];
const SYSTEM_DIRS: [&str; 6] = ["apt", "audit", "installer", "unattended-upgrades", "sssd", "landscape"];
const WEB: [&str; 6] = ["nginx", "apache2", "apache", "httpd", "caddy", "lighttpd"];
const DB: [&str; 7] = ["mysql", "mariadb", "postgresql", "postgres", "redis", "mongodb", "mongo"];

/// Group for a path relative to /var/log (e.g. `nginx/access.log`, `syslog.1`).
pub fn classify(rel: &str) -> LogGroup {
    let rel = rel.trim_start_matches('/');
    let (dir, file) = match rel.split_once('/') {
        Some((d, f)) => (Some(d.to_ascii_lowercase()), f),
        None => (None, rel),
    };
    let base = rotation_info(file).0.to_ascii_lowercase();
    let starts = |list: &[&str], s: &str| list.iter().any(|p| s == *p || s.starts_with(&format!("{p}.")) || s.starts_with(&format!("{p}-")) || s.starts_with(&format!("{p}_")));
    match dir.as_deref() {
        Some(d) if WEB.contains(&d) => LogGroup::Web,
        Some(d) if DB.contains(&d) || d.starts_with("postgresql") || d.starts_with("mysql") => LogGroup::Databases,
        Some(d) if SYSTEM_DIRS.contains(&d) => LogGroup::System,
        Some(_) => LogGroup::Apps,
        None if SYSTEM_FILES.contains(&base.as_str()) => LogGroup::System,
        None if starts(&WEB, &base) => LogGroup::Web,
        None if starts(&DB, &base) => LogGroup::Databases,
        None => LogGroup::Apps,
    }
}

/// Binary or noisy things under /var/log that are not text logs.
fn skip_name(name: &str) -> bool {
    matches!(name, "wtmp" | "btmp" | "lastlog" | "faillog" | "tallylog" | "journal" | "README")
        || name.starts_with("wtmp.")
        || name.starts_with("btmp")
        || name.ends_with(".journal")
        || name.ends_with(".journal~")
}

/// Order: group, then base name, live file before its rotations, then by
/// rotation (newest first by mtime).
pub fn sort_sources(v: &mut [LogSource]) {
    v.sort_by(|a, b| {
        (a.group, a.base.to_lowercase(), a.rotated, std::cmp::Reverse(a.mtime), &a.name).cmp(&(
            b.group,
            b.base.to_lowercase(),
            b.rotated,
            std::cmp::Reverse(b.mtime),
            &b.name,
        ))
    });
}

fn line_from(bytes: &[u8]) -> String {
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    if bytes.len() > MAX_LINE_BYTES {
        let mut s = String::from_utf8_lossy(&bytes[..MAX_LINE_BYTES]).into_owned();
        s.push_str(" …[line truncated]");
        s
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// Collects chunks read backwards from the end of a file until it holds
/// `want` complete lines.
#[derive(Debug)]
pub struct BackLines {
    want: usize,
    /// Chunks in the order they were read (last chunk of the file first).
    chunks: Vec<Vec<u8>>,
    newlines: usize,
    bytes: u64,
    ends_with_newline: Option<bool>,
}

impl BackLines {
    pub fn new(want: usize) -> Self {
        Self { want: want.max(1), chunks: Vec::new(), newlines: 0, bytes: 0, ends_with_newline: None }
    }

    /// Adds the chunk that precedes everything pushed so far. Returns true
    /// once enough lines are known.
    pub fn push(&mut self, chunk: Vec<u8>) -> bool {
        if self.ends_with_newline.is_none() && !chunk.is_empty() {
            self.ends_with_newline = Some(chunk.last() == Some(&b'\n'));
        }
        self.newlines += chunk.iter().filter(|&&b| b == b'\n').count();
        self.bytes += chunk.len() as u64;
        self.chunks.push(chunk);
        self.enough()
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// Every line after the first newline is complete; the trailing newline
    /// of the file does not start a new line.
    pub fn enough(&self) -> bool {
        let separators = self.newlines - usize::from(self.ends_with_newline == Some(true));
        separators >= self.want
    }

    /// The last `want` lines. `at_start`: the first chunk began at offset 0,
    /// so the first line is complete too.
    pub fn finish(self, at_start: bool) -> Vec<String> {
        let mut data = Vec::with_capacity(self.bytes as usize);
        for c in self.chunks.iter().rev() {
            data.extend_from_slice(c);
        }
        if data.is_empty() {
            return Vec::new();
        }
        let mut body: &[u8] = &data;
        if body.last() == Some(&b'\n') {
            body = &body[..body.len() - 1];
        }
        let mut parts: Vec<&[u8]> = body.split(|&b| b == b'\n').collect();
        // The first piece started mid-line: drop it if there is anything else.
        if !at_start && parts.len() > 1 {
            parts.remove(0);
        }
        let skip = parts.len().saturating_sub(self.want);
        parts[skip..].iter().map(|p| line_from(p)).collect()
    }
}

/// Turns appended bytes into complete lines, carrying a partial last line.
#[derive(Debug, Default)]
pub struct LineSplitter {
    carry: Vec<u8>,
}

impl LineSplitter {
    pub fn push(&mut self, data: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = data;
        while let Some(i) = rest.iter().position(|&b| b == b'\n') {
            if self.carry.is_empty() {
                out.push(line_from(&rest[..i]));
            } else {
                self.carry.extend_from_slice(&rest[..i]);
                out.push(line_from(&self.carry));
                self.carry.clear();
            }
            rest = &rest[i + 1..];
        }
        self.carry.extend_from_slice(rest);
        // A runaway line without newline: flush it rather than grow forever.
        if self.carry.len() > MAX_LINE_BYTES {
            out.push(line_from(&self.carry));
            self.carry.clear();
        }
        out
    }

    pub fn clear(&mut self) {
        self.carry.clear();
    }

    /// Remaining partial line (used at the end of a journal stream).
    pub fn flush(&mut self) -> Option<String> {
        (!self.carry.is_empty()).then(|| {
            let l = line_from(&self.carry);
            self.carry.clear();
            l
        })
    }
}

/// Service names from `systemctl list-units --type=service --no-legend --plain --no-pager`.
pub fn parse_units(text: &str) -> Vec<String> {
    let mut v: Vec<String> = text
        .lines()
        .filter_map(|l| l.split_whitespace().find(|w| w.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())))
        .filter(|u| u.ends_with(".service") && valid_unit(u))
        .map(str::to_string)
        .collect();
    v.sort();
    v.dedup();
    v
}

/// systemd unit names: letters, digits, `:-_.\@`, at most 256 chars.
pub fn valid_unit(u: &str) -> bool {
    !u.is_empty()
        && u.len() <= 256
        && !u.starts_with('-')
        && u.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '_' | '.' | '\\' | '@'))
}

const PRIORITIES: [&str; 8] = ["emerg", "alert", "crit", "err", "warning", "notice", "info", "debug"];

/// Builds the journalctl command line. `follow`: `-f -n 0`, else `-n lines`.
pub fn journal_command(filter: &JournalFilter, lines: usize, follow: bool) -> Result<String> {
    let mut cmd = String::from("journalctl --no-pager -o short-iso");
    if follow {
        cmd.push_str(" -f -n 0");
    } else {
        cmd.push_str(&format!(" -n {}", lines.clamp(1, MAX_LINES)));
    }
    if let Some(u) = filter.unit.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
        if !valid_unit(u) {
            return Err(other(format!("invalid unit name {u:?}")));
        }
        cmd.push_str(" -u ");
        cmd.push_str(&sh_quote(u));
    }
    if let Some(p) = filter.priority.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        if !PRIORITIES.contains(&p) {
            return Err(other(format!("invalid priority {p:?}")));
        }
        cmd.push_str(" -p ");
        cmd.push_str(p);
    }
    Ok(cmd)
}

/// journalctl's stderr when the user lacks journal access.
pub fn journal_permission_text(stderr: &str) -> bool {
    let s = stderr.to_ascii_lowercase();
    s.contains("insufficient permissions") || s.contains("not seeing messages from other users") || s.contains("permission denied")
}

// ---------------------------------------------------------------- errors

fn other(msg: String) -> Error {
    Error::Io(std::io::Error::other(msg))
}

/// True for SFTP "permission denied" (and the io equivalent).
pub fn is_permission_denied(e: &Error) -> bool {
    match e {
        Error::Sftp(russh_sftp::client::error::Error::Status(s)) => s.status_code == StatusCode::PermissionDenied,
        Error::Io(io) => io.kind() == std::io::ErrorKind::PermissionDenied,
        _ => false,
    }
}

fn is_not_found(e: &Error) -> bool {
    matches!(e, Error::Sftp(russh_sftp::client::error::Error::Status(s)) if s.status_code == StatusCode::NoSuchFile)
}

/// User-facing text for a log error: permission problems get the usermod hint.
pub fn friendly_error(e: &Error, path: &str) -> String {
    if is_permission_denied(e) {
        return format!("Permission denied: {path}\n{PERMISSION_HINT}");
    }
    if is_not_found(e) {
        return format!("{path}: no such file");
    }
    match e {
        // Drop the "io: " prefix for our own messages.
        Error::Io(io) if io.kind() == std::io::ErrorKind::Other => io.to_string(),
        _ => e.to_string(),
    }
}

// ---------------------------------------------------------------- I/O

struct FollowState {
    file: Option<File>,
    pos: u64,
    split: LineSplitter,
}

/// Reads [pos, size) from the open handle into line events.
async fn read_appended(file: &mut File, size: u64, pos: &mut u64, split: &mut LineSplitter, events: &mut Vec<FollowEvent>) -> Result<()> {
    if size <= *pos {
        return Ok(());
    }
    let mut start = *pos;
    if size - *pos > FOLLOW_JUMP {
        start = size - FOLLOW_RESUME;
        events.push(FollowEvent::Skipped { bytes: start - *pos });
        split.clear();
    }
    let data = read_range(file, start, size - start).await?;
    let mut lines = split.push(&data);
    if start != *pos && !lines.is_empty() {
        lines.remove(0); // partial line after the skip
    }
    *pos = start + data.len() as u64;
    while !lines.is_empty() {
        let rest = lines.split_off(lines.len().min(BATCH));
        events.push(FollowEvent::Lines { lines });
        lines = rest;
    }
    Ok(())
}

async fn read_range(file: &mut File, from: u64, len: u64) -> Result<Vec<u8>> {
    file.seek(SeekFrom::Start(from)).await?;
    let mut buf = vec![0u8; len as usize];
    let mut got = 0;
    while got < buf.len() {
        let n = file.read(&mut buf[got..]).await?;
        if n == 0 {
            break;
        }
        got += n;
    }
    buf.truncate(got);
    Ok(buf)
}

/// Canonicalises `path`, checks it is a regular file BEFORE opening (a FIFO
/// would block the shared sftp-server on open; /dev/zero never ends), opens
/// it and re-checks the open handle. Returns (handle, real path, metadata).
async fn open_regular(sftp: &russh_sftp::client::SftpSession, path: &str) -> Result<(File, String, russh_sftp::client::fs::Metadata)> {
    let real = sftp.canonicalize(path).await?.to_string();
    let md = sftp.metadata(real.as_str()).await?;
    if !md.file_type().is_file() {
        return Err(Error::NotRegular(path.to_string()));
    }
    let f = sftp.open(real.as_str()).await?;
    let md = f.metadata().await?;
    if !md.file_type().is_file() {
        return Err(Error::NotRegular(path.to_string()));
    }
    Ok((f, real, md))
}

fn rel_name(path: &str) -> String {
    path.strip_prefix(LOG_ROOT).map(|r| r.trim_start_matches('/').to_string()).filter(|r| !r.is_empty()).unwrap_or_else(|| path.to_string())
}

fn source_for(path: String, size: u64, mtime: Option<u32>, group: LogGroup) -> LogSource {
    let name = rel_name(&path);
    let file = name.rsplit('/').next().unwrap_or(&name);
    let (base_file, rotated, compressed) = rotation_info(file);
    let base = match name.rsplit_once('/') {
        Some((d, _)) => format!("{d}/{base_file}"),
        None => base_file,
    };
    LogSource { path, name, base, size, mtime, group, rotated, compressed }
}

fn journal_flag(r: Result<(Option<u32>, Vec<u8>)>) -> bool {
    matches!(r, Ok((Some(0), out)) if !out.trim_ascii().is_empty())
}

impl SshSession {
    /// Lists /var/log (two levels deep) over SFTP and checks once for journalctl.
    pub async fn logs_discover(&self) -> Result<Discovery> {
        let walk = async {
            let sftp = self.sftp().await?;
            let mut sources = Vec::new();
            let mut denied = Vec::new();
            let mut truncated = false;
            let mut dirs = Vec::new();
            let top = match sftp.read_dir(LOG_ROOT).await {
                Ok(r) => r,
                Err(e) => {
                    let e = Error::from(e);
                    if is_permission_denied(&e) {
                        denied.push(LOG_ROOT.to_string());
                        return Ok::<_, Error>((sources, denied, truncated));
                    }
                    return Err(e);
                }
            };
            for entry in top {
                let name = entry.file_name().to_string();
                if skip_name(&name) {
                    continue;
                }
                let path = format!("{LOG_ROOT}/{name}");
                let mut md = entry.metadata();
                if md.file_type().is_symlink() {
                    match sftp.metadata(path.as_str()).await {
                        Ok(m) => md = m,
                        Err(_) => continue,
                    }
                }
                if md.file_type().is_dir() {
                    dirs.push(path);
                } else if md.file_type().is_file() {
                    let group = classify(&name);
                    sources.push(source_for(path, md.len(), md.mtime, group));
                }
            }
            'dirs: for dir in dirs {
                let listing = match sftp.read_dir(dir.as_str()).await {
                    Ok(r) => r,
                    Err(e) => {
                        if is_permission_denied(&Error::from(e)) {
                            denied.push(dir);
                        }
                        continue;
                    }
                };
                for entry in listing {
                    let name = entry.file_name().to_string();
                    if skip_name(&name) {
                        continue;
                    }
                    let md = entry.metadata();
                    // Depth 2 only: files here, sub-folders ignored; symlinks
                    // at this level are skipped to keep discovery to readdirs.
                    if !md.file_type().is_file() {
                        continue;
                    }
                    let path = format!("{dir}/{name}");
                    let group = classify(&rel_name(&path));
                    sources.push(source_for(path, md.len(), md.mtime, group));
                    if sources.len() >= MAX_SOURCES {
                        truncated = true;
                        break 'dirs;
                    }
                }
            }
            sort_sources(&mut sources);
            denied.sort();
            Ok((sources, denied, truncated))
        };
        let journal = async { journal_flag(self.exec_capture("command -v journalctl").await) };
        let (walked, journal) = tokio::join!(walk, journal);
        let (sources, denied, truncated) = walked?;
        Ok(Discovery { sources, journal, denied, truncated })
    }

    /// Size/mtime of one file (custom paths).
    pub async fn log_stat(&self, path: &str) -> Result<LogSource> {
        let sftp = self.sftp().await?;
        let real = sftp.canonicalize(path).await?.to_string();
        let md = sftp.metadata(real.as_str()).await?;
        if !md.file_type().is_file() {
            return Err(Error::NotRegular(path.to_string()));
        }
        let mut s = source_for(path.to_string(), md.len(), md.mtime, LogGroup::Custom);
        if !path.starts_with(&format!("{LOG_ROOT}/")) {
            s.name = path.to_string();
        }
        Ok(s)
    }

    /// The last `lines` lines of a file, read backwards over SFTP.
    pub async fn log_tail(&self, path: &str, lines: usize) -> Result<TailResult> {
        let (_, _, compressed) = rotation_info(path.rsplit('/').next().unwrap_or(path));
        if compressed {
            return Err(other(format!("{path} is compressed; it can't be shown here (use Download)")));
        }
        let sftp = self.sftp().await?;
        let (mut file, _, md) = open_regular(&sftp, path).await?;
        let size = md.len();
        let mut back = BackLines::new(lines.clamp(1, MAX_LINES));
        let mut pos = size;
        let mut chunk = FIRST_CHUNK;
        let mut capped = false;
        while pos > 0 {
            if back.bytes() >= TAIL_CAP {
                capped = true;
                break;
            }
            let len = chunk.min(pos).min(TAIL_CAP - back.bytes());
            let from = pos - len;
            let data = read_range(&mut file, from, len).await?;
            if (data.len() as u64) < len {
                // The file shrank under us; use what we have from here.
                pos = from;
                if back.push(data) {
                    break;
                }
                continue;
            }
            pos = from;
            chunk = NEXT_CHUNK;
            if back.push(data) {
                break;
            }
        }
        let _ = file.close().await;
        Ok(TailResult { lines: back.finish(pos == 0), size, mtime: md.mtime, capped })
    }

    /// Follows a file without a process: the file is opened ONCE and its
    /// open handle is fstat'ed every FOLLOW_INTERVAL; appended bytes are sent
    /// as lines. Every ROTATION_CHECK polls the path is stat'ed too: if it now
    /// holds less than we've read, the file was rotated: the old handle is
    /// drained and the new file is opened from 0. Truncation (copytruncate)
    /// shows up on the handle itself. Runs until `stop` fires (or its sender
    /// is dropped), the session closes, or `emit` returns false.
    pub async fn log_follow(&self, path: &str, from: u64, mut stop: oneshot::Receiver<()>, mut emit: impl FnMut(FollowEvent) -> bool + Send) {
        const ROTATION_CHECK: u32 = 4;
        let mut st = FollowState { file: None, pos: from, split: LineSplitter::default() };
        let mut last_err: Option<String> = None;
        let mut tick = 0u32;
        loop {
            tokio::select! {
                _ = &mut stop => break,
                _ = tokio::time::sleep(FOLLOW_INTERVAL) => {}
            }
            if self.is_closed() {
                break;
            }
            tick = tick.wrapping_add(1);
            let mut events = Vec::new();
            let res = self.follow_step(path, &mut st, tick.is_multiple_of(ROTATION_CHECK), &mut events).await;
            for ev in events {
                if !emit(ev) {
                    return;
                }
            }
            match res {
                Ok(()) => last_err = None,
                Err(e) => {
                    // Report each distinct error once (a file briefly missing
                    // during rotation would otherwise repeat every poll).
                    let msg = friendly_error(&e, path);
                    if last_err.as_deref() != Some(msg.as_str()) {
                        let permission = is_permission_denied(&e);
                        if !emit(FollowEvent::Error { message: msg.clone(), permission }) {
                            return;
                        }
                        last_err = Some(msg);
                    }
                }
            }
        }
        if let Some(f) = st.file.take() {
            let _ = f.close().await;
        }
        emit(FollowEvent::Ended);
    }

    async fn follow_step(&self, path: &str, st: &mut FollowState, check_path: bool, events: &mut Vec<FollowEvent>) -> Result<()> {
        let sftp = self.sftp().await?;
        if st.file.is_none() {
            // First poll, or the file was missing after a rotation.
            let (f, _, md) = open_regular(&sftp, path).await?;
            if md.len() < st.pos {
                events.push(FollowEvent::Rotated);
                st.pos = 0;
                st.split.clear();
            }
            st.file = Some(f);
        }
        let file = st.file.as_mut().expect("opened above");
        let size = file.metadata().await?.len();
        if size < st.pos {
            // Truncated in place (copytruncate).
            events.push(FollowEvent::Rotated);
            st.pos = 0;
            st.split.clear();
        }
        read_appended(file, size, &mut st.pos, &mut st.split, events).await?;
        if check_path {
            match sftp.metadata(path).await {
                Ok(md) if md.len() < st.pos => {
                    // A new, smaller file sits at the path: rotated. The old
                    // handle was drained above; switch to the new file.
                    if let Some(old) = st.file.take() {
                        let _ = old.close().await;
                    }
                    if let Some(l) = st.split.flush() {
                        events.push(FollowEvent::Lines { lines: vec![l] });
                    }
                    events.push(FollowEvent::Rotated);
                    st.pos = 0;
                    let (mut f, _, md) = open_regular(&sftp, path).await?;
                    read_appended(&mut f, md.len(), &mut st.pos, &mut st.split, events).await?;
                    st.file = Some(f);
                }
                // Missing for a moment during rotation: keep the old handle.
                _ => {}
            }
        }
        Ok(())
    }

    /// Copies up to the last DOWNLOAD_CAP bytes of a log to a local file.
    /// Compressed files are copied whole (cut they'd be useless) or refused.
    pub async fn log_download(&self, path: &str, local: &Path) -> Result<DownloadResult> {
        let (_, _, compressed) = rotation_info(path.rsplit('/').next().unwrap_or(path));
        let sftp = self.sftp().await?;
        let (mut file, _, md) = open_regular(&sftp, path).await?;
        let size = md.len();
        if compressed && size > DOWNLOAD_CAP {
            return Err(other(format!("{path} is a compressed file over 50 MiB; use the file manager to download it")));
        }
        let mut start = size.saturating_sub(DOWNLOAD_CAP);
        let truncated = start > 0;
        file.seek(SeekFrom::Start(start)).await?;
        let mut out = tokio::fs::File::create(local).await?;
        let mut buf = vec![0u8; 256 * 1024];
        let mut written = 0u64;
        let mut first = truncated;
        while start < size {
            let want = ((size - start) as usize).min(buf.len());
            let n = file.read(&mut buf[..want]).await?;
            if n == 0 {
                break;
            }
            start += n as u64;
            let mut slice = &buf[..n];
            if first {
                // Start at a line boundary when the head was cut off.
                match slice.iter().position(|&b| b == b'\n') {
                    Some(i) => {
                        slice = &slice[i + 1..];
                        first = false;
                    }
                    None => continue,
                }
            }
            out.write_all(slice).await?;
            written += slice.len() as u64;
        }
        out.flush().await?;
        let _ = file.close().await;
        Ok(DownloadResult { bytes: written, truncated })
    }

    /// `systemctl list-units` service names (one exec, on demand).
    pub async fn journal_units(&self) -> Result<Vec<String>> {
        let (_, out) = self.exec_capture("systemctl list-units --type=service --no-legend --plain --no-pager").await?;
        Ok(parse_units(&String::from_utf8_lossy(&out)))
    }

    /// One `journalctl -n N` exec; stdout and stderr captured separately.
    pub async fn journal_view(&self, filter: &JournalFilter, lines: usize) -> Result<JournalView> {
        let cmd = journal_command(filter, lines, false)?;
        let mut ch = self.open_exec(&cmd).await?;
        let (mut out, mut err) = (Vec::new(), Vec::new());
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } if err.len() < 64 * 1024 => err.extend_from_slice(&data),
                _ => {}
            }
        }
        let mut split = LineSplitter::default();
        let mut lines = split.push(&out);
        lines.extend(split.flush());
        let stderr = String::from_utf8_lossy(&err).trim().to_string();
        let permission = journal_permission_text(&stderr);
        let warning = (!stderr.is_empty()).then(|| if permission { format!("{stderr}\n{PERMISSION_HINT}") } else { stderr });
        Ok(JournalView { lines, warning, permission })
    }

    /// ONE long-lived `journalctl -f` streamed to `emit` until `stop` fires,
    /// the process exits, or `emit` returns false. The channel is always
    /// closed (TERM signal + EOF + close) so nothing stays on the server.
    pub async fn journal_follow(
        &self,
        filter: &JournalFilter,
        mut stop: oneshot::Receiver<()>,
        mut emit: impl FnMut(FollowEvent) -> bool + Send,
    ) -> Result<()> {
        let cmd = journal_command(filter, 0, true)?;
        let mut ch = self.open_exec(&cmd).await?;
        let mut split = LineSplitter::default();
        let mut errbuf = LineSplitter::default();
        loop {
            let msg = tokio::select! {
                _ = &mut stop => break,
                m = ch.wait() => m,
            };
            let ok = match msg {
                Some(ChannelMsg::Data { data }) => {
                    let lines = split.push(&data);
                    lines.is_empty() || emit(FollowEvent::Lines { lines })
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    let mut ok = true;
                    for message in errbuf.push(&data) {
                        let permission = journal_permission_text(&message);
                        let message = if permission { format!("{message}\n{PERMISSION_HINT}") } else { message };
                        ok &= emit(FollowEvent::Error { message, permission });
                    }
                    ok
                }
                Some(ChannelMsg::Eof | ChannelMsg::Close) | None => break,
                Some(_) => true,
            };
            if !ok {
                break;
            }
        }
        let _ = ch.signal(russh::Sig::TERM).await;
        let _ = ch.eof().await;
        let _ = ch.close().await;
        emit(FollowEvent::Ended);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds `data` to BackLines in `chunk`-sized pieces from the end, like log_tail.
    fn tail(data: &[u8], n: usize, chunk: usize) -> Vec<String> {
        let mut b = BackLines::new(n);
        let mut pos = data.len();
        while pos > 0 {
            let from = pos.saturating_sub(chunk);
            let done = b.push(data[from..pos].to_vec());
            pos = from;
            if done {
                break;
            }
        }
        b.finish(pos == 0)
    }

    #[test]
    fn backwards_lines() {
        let data = b"one\ntwo\nthree\nfour\nfive\n";
        for chunk in [1, 2, 3, 5, 7, 64, 1000] {
            assert_eq!(tail(data, 2, chunk), ["four", "five"], "chunk {chunk}");
            assert_eq!(tail(data, 5, chunk), ["one", "two", "three", "four", "five"], "chunk {chunk}");
            assert_eq!(tail(data, 50, chunk), ["one", "two", "three", "four", "five"], "chunk {chunk}");
        }
    }

    #[test]
    fn backwards_no_trailing_newline_and_crlf() {
        assert_eq!(tail(b"a\nb\nc", 2, 2), ["b", "c"]);
        assert_eq!(tail(b"a\r\nb\r\n", 5, 3), ["a", "b"]);
        assert_eq!(tail(b"", 5, 3), Vec::<String>::new());
        assert_eq!(tail(b"\n", 5, 3), [""]);
        assert_eq!(tail(b"x\n\n\ny\n", 3, 1), ["", "", "y"]);
    }

    #[test]
    fn backwards_stops_early_and_drops_partial_first_line() {
        let mut data = Vec::new();
        for i in 0..1000 {
            data.extend_from_slice(format!("line {i}\n").as_bytes());
        }
        let mut b = BackLines::new(3);
        let n = data.len();
        // 20 bytes hold "e 997\nline 998\nline 999\n"-ish: partial first line must be dropped.
        assert!(!b.push(data[n - 20..].to_vec()));
        assert!(b.push(data[n - 40..n - 20].to_vec()));
        assert_eq!(b.finish(false), ["line 997", "line 998", "line 999"]);
    }

    #[test]
    fn backwards_cap_keeps_partial_when_single_line() {
        let mut b = BackLines::new(10);
        b.push(b"tail-of-a-huge-line\n".to_vec());
        assert_eq!(b.finish(false), ["tail-of-a-huge-line"]);
    }

    #[test]
    fn invalid_utf8_is_lossy() {
        let mut b = BackLines::new(5);
        b.push(b"ok\nbad \xff\xfe here\n".to_vec());
        assert_eq!(b.finish(true), ["ok", "bad \u{FFFD}\u{FFFD} here"]);
        let mut s = LineSplitter::default();
        // A multi-byte char split across two pushes is joined before decoding.
        let euro = "€".as_bytes();
        assert!(s.push(&[b'x', euro[0]]).is_empty());
        assert_eq!(s.push(&[euro[1], euro[2], b'\n', 0xc3, b'\n']), ["x€", "\u{FFFD}"]);
    }

    #[test]
    fn splitter_carries_partial_lines() {
        let mut s = LineSplitter::default();
        assert_eq!(s.push(b"ab"), Vec::<String>::new());
        assert_eq!(s.push(b"c\nde"), ["abc"]);
        assert_eq!(s.push(b"\n\nf\r\n"), ["de", "", "f"]);
        assert_eq!(s.flush(), None);
        s.push(b"tail");
        assert_eq!(s.flush().as_deref(), Some("tail"));
        let long = vec![b'x'; MAX_LINE_BYTES + 10];
        let out = s.push(&long);
        assert_eq!(out.len(), 1);
        assert!(out[0].ends_with("[line truncated]"));
    }

    #[test]
    fn rotation_names() {
        let r = |n: &str| rotation_info(n);
        assert_eq!(r("syslog"), ("syslog".into(), false, false));
        assert_eq!(r("syslog.1"), ("syslog".into(), true, false));
        assert_eq!(r("syslog.2.gz"), ("syslog".into(), true, true));
        assert_eq!(r("access.log.14.gz"), ("access.log".into(), true, true));
        assert_eq!(r("access.log"), ("access.log".into(), false, false));
        assert_eq!(r("error.log.xz"), ("error.log".into(), true, true));
        assert_eq!(r("kern.log.zst"), ("kern.log".into(), true, true));
        assert_eq!(r("messages-20240101"), ("messages".into(), true, false));
        assert_eq!(r("secure-20240101.gz"), ("secure".into(), true, true));
        assert_eq!(r("dpkg.log.old"), ("dpkg.log".into(), true, false));
        // Not rotations: version-like or non-date dashes.
        assert_eq!(r("php8.2-fpm.log"), ("php8.2-fpm.log".into(), false, false));
        assert_eq!(r("cloud-init.log"), ("cloud-init.log".into(), false, false));
        assert_eq!(r("app-12345678"), ("app-12345678".into(), false, false));
        assert_eq!(r(".gz"), (".gz".into(), false, false));
    }

    #[test]
    fn grouping() {
        assert_eq!(classify("syslog"), LogGroup::System);
        assert_eq!(classify("syslog.3.gz"), LogGroup::System);
        assert_eq!(classify("auth.log"), LogGroup::System);
        assert_eq!(classify("messages-20240101"), LogGroup::System);
        assert_eq!(classify("apt/history.log"), LogGroup::System);
        assert_eq!(classify("nginx/access.log"), LogGroup::Web);
        assert_eq!(classify("apache2/error.log.1"), LogGroup::Web);
        assert_eq!(classify("httpd/access_log"), LogGroup::Web);
        assert_eq!(classify("caddy/x.log"), LogGroup::Web);
        assert_eq!(classify("mysql/error.log"), LogGroup::Databases);
        assert_eq!(classify("postgresql/postgresql-16-main.log"), LogGroup::Databases);
        assert_eq!(classify("redis/redis-server.log"), LogGroup::Databases);
        assert_eq!(classify("mongodb/mongod.log"), LogGroup::Databases);
        assert_eq!(classify("mysqld.log"), LogGroup::Apps);
        assert_eq!(classify("mysql.log"), LogGroup::Databases);
        assert_eq!(classify("redis-server.log"), LogGroup::Databases);
        assert_eq!(classify("myapp/app.log"), LogGroup::Apps);
        assert_eq!(classify("fontconfig.log"), LogGroup::Apps);
    }

    #[test]
    fn sorting_puts_live_before_rotated() {
        let mk = |p: &str, m: u32| source_for(format!("/var/log/{p}"), 1, Some(m), classify(p));
        let mut v = vec![mk("syslog.2.gz", 1), mk("nginx/access.log", 9), mk("syslog.1", 5), mk("syslog", 10), mk("auth.log", 3)];
        sort_sources(&mut v);
        let names: Vec<_> = v.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["auth.log", "syslog", "syslog.1", "syslog.2.gz", "nginx/access.log"]);
        assert_eq!(v[3].base, "syslog");
        assert_eq!(v[4].base, "nginx/access.log");
    }

    #[test]
    fn units_and_commands() {
        let text = "ssh.service loaded active running OpenBSD Secure Shell server\n\
                    ● nginx.service loaded failed failed A high performance web server\n\
                    cron.service   loaded active running Regular background program processing daemon\n\
                    foo.mount loaded active mounted x\n";
        assert_eq!(parse_units(text), ["cron.service", "nginx.service", "ssh.service"]);
        assert!(valid_unit("getty@tty1.service"));
        assert!(!valid_unit("a;rm -rf /"));
        assert!(!valid_unit("-x"));
        let f = JournalFilter { unit: Some("nginx.service".into()), priority: Some("err".into()) };
        assert_eq!(journal_command(&f, 200, false).unwrap(), "journalctl --no-pager -o short-iso -n 200 -u 'nginx.service' -p err");
        assert_eq!(journal_command(&JournalFilter::default(), 0, true).unwrap(), "journalctl --no-pager -o short-iso -f -n 0");
        assert!(journal_command(&JournalFilter { unit: Some("x'; id".into()), priority: None }, 10, false).is_err());
        assert!(journal_command(&JournalFilter { unit: None, priority: Some("loud".into()) }, 10, false).is_err());
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert!(journal_permission_text("Hint: You are currently not seeing messages from other users and the system."));
    }
}
