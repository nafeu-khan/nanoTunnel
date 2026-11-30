//! Low-overhead server monitoring. No agent is installed on the server.
//!
//! Tier A (`Sftp`): read `/proc/*` through the already-open SFTP channel.
//!   The remote `sftp-server` process is long-lived, so a sample starts
//!   **zero** processes; it is just a few `read()`s of in-memory kernel files.
//!   Disk usage uses the `statvfs@openssh.com` extension instead of `df`.
//!
//! Tier B (`ExecLoop`, used when SFTP is disabled or chrooted): one persistent
//!   `bash` that blocks on stdin and dumps the same files using *builtins only*
//!   (`read`, `printf`) each time we send a newline. Still zero processes started
//!   per sample; one idle bash process lives for the whole session.
//!
//! In both tiers the client decides when to sample (pull-based), so the
//! server is completely idle between ticks and while the dashboard is hidden.

use std::io::SeekFrom;
use std::sync::Arc;
use std::time::Duration;

use metrics_core::{parse_mounts, DiskUsage, Metrics, Sampler, Snapshot, TICK_FILES};
use russh::client::Msg;
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use russh_sftp::client::fs::File;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::{Error, Result, SshSession};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PollMode {
    /// Dashboard visible.
    Foreground,
    /// App open but this server's dashboard is not on screen.
    Background,
    /// App minimized / Android in background: zero traffic.
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    Sftp,
    ExecLoop,
}

#[derive(Debug, Clone)]
pub struct MonitorConfig {
    pub foreground: Duration,
    pub background: Duration,
    pub disk: Duration,
    pub mounts_refresh: Duration,
}

impl Default for MonitorConfig {
    fn default() -> Self {
        Self {
            foreground: Duration::from_secs(2),
            background: Duration::from_secs(15),
            disk: Duration::from_secs(60),
            mounts_refresh: Duration::from_secs(600),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MonitorEvent {
    Started { tier: Tier },
    Metrics { metrics: Metrics },
    Disks { disks: Vec<DiskUsage> },
    Error { message: String },
    Stopped,
}

// ---------------------------------------------------------------- sources

/// Bash builtins only: `read`, `mapfile`, `printf`, `for`, `while`. No fork per sample.
/// `mapfile` reads each file in a few large reads; a `while read` loop would
/// seek back after every line, and each backward seek on a /proc file makes
/// the kernel regenerate it (cost grows with core count for /proc/stat).
/// RS (\036) prefixes a file name line; GS (\035) ends a sample.
/// Exits on stdin EOF, so it can never spin or outlive the connection.
const EXEC_LOOP_SCRIPT: &str = r#"while IFS= read -r _; do for f in /proc/uptime /proc/stat /proc/meminfo /proc/loadavg /proc/net/dev; do printf "\036%s\n" "$f"; mapfile -t l < "$f"; printf "%s\n" "${l[@]}"; done; printf "\035\n"; done"#;

struct ExecLoop {
    read: ChannelReadHalf,
    /// `None` only while being dropped.
    write: Option<ChannelWriteHalf<Msg>>,
    buf: Vec<u8>,
}

impl ExecLoop {
    async fn start(session: &SshSession) -> Result<Self> {
        let cmd = format!("exec bash --noprofile --norc -c '{EXEC_LOOP_SCRIPT}'");
        let (read, write) = session.open_exec(&cmd).await?.split();
        let mut me = Self { read, write: Some(write), buf: Vec::new() };
        me.sample().await?; // fails fast if bash is missing
        Ok(me)
    }

    async fn sample(&mut self) -> Result<[String; 5]> {
        self.write.as_ref().ok_or(Error::ChannelClosed)?.data_bytes(&b"\n"[..]).await?;
        loop {
            if let Some(end) = self.buf.windows(2).position(|w| w == b"\x1d\n") {
                let chunk: Vec<u8> = self.buf.drain(..end + 2).collect();
                return split_exec_sample(&chunk[..end]);
            }
            match self.read.wait().await {
                Some(ChannelMsg::Data { data }) => self.buf.extend_from_slice(&data),
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    let msg = String::from_utf8_lossy(&data).trim().to_string();
                    return Err(Error::MetricsUnavailable(msg));
                }
                Some(_) => {}
                None => return Err(Error::ChannelClosed),
            }
        }
    }
}

impl Drop for ExecLoop {
    /// russh does not close a channel when its halves are dropped; without this
    /// the idle bash would live on the server until the SSH connection ends
    /// (e.g. after monitor_stop while still connected).
    fn drop(&mut self) {
        if let (Some(write), Ok(rt)) = (self.write.take(), tokio::runtime::Handle::try_current()) {
            rt.spawn(async move {
                let _ = write.eof().await;
                let _ = write.close().await;
            });
        }
    }
}

fn split_exec_sample(raw: &[u8]) -> Result<[String; 5]> {
    let text = String::from_utf8_lossy(raw);
    let mut out: [String; 5] = Default::default();
    let mut current: Option<usize> = None;
    for line in text.split_inclusive('\n') {
        if let Some(name) = line.strip_prefix('\x1e') {
            current = TICK_FILES.iter().position(|f| *f == name.trim_end());
        } else if let Some(i) = current {
            out[i].push_str(line);
        }
    }
    Ok(out)
}

/// The tick files stay open for the whole session. A sample is, per file,
/// seek(0) plus reads until EOF, each a single SFTP request (usually 2 in
/// total), instead of open + 1 read + 16 read-ahead requests + close that
/// `SftpSession::read` costs. Seeking a /proc (seq_file) handle back to 0
/// makes the kernel regenerate it, so every sample is fresh.
struct ProcFiles {
    sftp: Arc<SftpSession>,
    /// (handle, reusable buffer) per `TICK_FILES` entry; `None` = (re)open on next sample.
    open: Option<Box<[OpenProcFile; 5]>>,
}

/// An open /proc handle and the buffer reused for its contents.
type OpenProcFile = (File, Vec<u8>);

/// A hostile server could serve an endless "/proc" file; stop well before that hurts.
const MAX_PROC_BYTES: usize = 4 * 1024 * 1024;

impl ProcFiles {
    async fn sample(&mut self) -> Result<[String; 5]> {
        if self.open.is_none() {
            let s = &*self.sftp;
            let (a, b, c, d, e) = tokio::try_join!(
                s.open(TICK_FILES[0]),
                s.open(TICK_FILES[1]),
                s.open(TICK_FILES[2]),
                s.open(TICK_FILES[3]),
                s.open(TICK_FILES[4]),
            )?;
            self.open = Some(Box::new([a, b, c, d, e].map(|f| (f, Vec::new()))));
        }
        let [a, b, c, d, e] = &mut **self.open.as_mut().expect("opened above");
        let r = tokio::try_join!(read_from_start(a), read_from_start(b), read_from_start(c), read_from_start(d), read_from_start(e));
        match r {
            Ok((a, b, c, d, e)) => Ok([a, b, c, d, e]),
            Err(err) => {
                self.open = None; // stale handle? reopen next time
                Err(err)
            }
        }
    }
}

async fn read_from_start((f, buf): &mut OpenProcFile) -> Result<String> {
    buf.clear();
    f.seek(SeekFrom::Start(0)).await?;
    loop {
        if buf.capacity() - buf.len() < 16 * 1024 {
            buf.reserve(64 * 1024);
        }
        if f.read_buf(buf).await? == 0 {
            break;
        }
        if buf.len() > MAX_PROC_BYTES {
            return Err(Error::MetricsUnavailable("/proc file too large".into()));
        }
        // A seek resets the handle's read-ahead, so the next read is one
        // request (usually the EOF reply) rather than a queue of 16.
        f.seek(SeekFrom::Current(0)).await?;
    }
    Ok(String::from_utf8_lossy(buf).into_owned())
}

enum Source {
    Sftp(ProcFiles),
    Exec(ExecLoop),
}

async fn sftp_read_string(sftp: &SftpSession, path: &str) -> Result<String> {
    // /proc files report size 0; `read` reads until EOF, so this is correct.
    let bytes = sftp.read(path).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

impl Source {
    async fn probe(session: &SshSession) -> Result<(Self, Tier)> {
        match session.sftp().await {
            Ok(sftp) => match sftp_read_string(&sftp, "/proc/uptime").await {
                Ok(s) if metrics_core::parse_uptime(&s).is_ok() => {
                    return Ok((Source::Sftp(ProcFiles { sftp, open: None }), Tier::Sftp))
                }
                other => tracing::info!("sftp /proc unavailable ({:?}), trying exec loop", other.err()),
            },
            Err(e) => tracing::info!("sftp unavailable ({e}), trying exec loop"),
        }
        let exec = ExecLoop::start(session).await?;
        Ok((Source::Exec(exec), Tier::ExecLoop))
    }

    async fn sample(&mut self) -> Result<Snapshot> {
        let files = match self {
            // All five files are read concurrently: they share round-trips.
            Source::Sftp(p) => p.sample().await?,
            Source::Exec(e) => e.sample().await?,
        };
        Ok(Snapshot::parse(&files)?)
    }
}

async fn sftp_disks(sftp: &SftpSession, mounts: &[String]) -> Result<Option<Vec<DiskUsage>>> {
    let mut out = Vec::with_capacity(mounts.len());
    for m in mounts {
        let Some(st) = sftp.fs_info(m.as_str()).await? else { return Ok(None) };
        let frag = st.fragment_size.max(1);
        let total = st.blocks * frag;
        out.push(DiskUsage {
            mount: m.clone(),
            total_bytes: total,
            used_bytes: total.saturating_sub(st.blocks_free * frag),
            avail_bytes: st.blocks_avail * frag,
        });
    }
    Ok(Some(out))
}

/// Fallback for servers without SFTP: one `df` process per disk interval (60s).
async fn exec_disks(session: &SshSession) -> Result<Vec<DiskUsage>> {
    let (_, out) = session
        .exec_capture("LC_ALL=C df -P -B1 -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null")
        .await?;
    let disks = parse_df(&String::from_utf8_lossy(&out));
    if !disks.is_empty() {
        return Ok(disks);
    }
    let (_, out) = session.exec_capture("LC_ALL=C df -P -B1 / 2>/dev/null").await?;
    Ok(parse_df(&String::from_utf8_lossy(&out).replace("overlay ", "/overlay ")))
}

/// Files Docker bind-mounts into containers; `df` lists them as filesystems.
const CONTAINER_FILE_MOUNTS: &[&str] = &["/etc/hosts", "/etc/hostname", "/etc/resolv.conf"];

pub(crate) fn parse_df(s: &str) -> Vec<DiskUsage> {
    s.lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 6 || !f[0].starts_with('/') || CONTAINER_FILE_MOUNTS.contains(&f[5]) {
                return None;
            }
            Some(DiskUsage {
                total_bytes: f[1].parse().ok()?,
                used_bytes: f[2].parse().ok()?,
                avail_bytes: f[3].parse().ok()?,
                mount: f[5..].join(" "),
            })
        })
        .collect()
}

// ---------------------------------------------------------------- scheduler

pub struct MonitorHandle {
    mode: watch::Sender<PollMode>,
    task: JoinHandle<()>,
}

impl MonitorHandle {
    /// Changing the mode triggers an immediate sample (e.g. dashboard opened).
    pub fn set_mode(&self, mode: PollMode) {
        let _ = self.mode.send(mode);
    }
}

impl Drop for MonitorHandle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub fn spawn_monitor(
    session: SshSession,
    cfg: MonitorConfig,
    initial: PollMode,
    tx: mpsc::Sender<MonitorEvent>,
) -> MonitorHandle {
    let (mode_tx, mode_rx) = watch::channel(initial);
    let task = tokio::spawn(run_monitor(session, cfg, mode_rx, tx));
    MonitorHandle { mode: mode_tx, task }
}

async fn run_monitor(
    session: SshSession,
    cfg: MonitorConfig,
    mut mode_rx: watch::Receiver<PollMode>,
    tx: mpsc::Sender<MonitorEvent>,
) {
    let send = |ev| {
        let tx = tx.clone();
        async move { tx.send(ev).await.is_ok() }
    };

    let (mut source, tier) = match Source::probe(&session).await {
        Ok(v) => v,
        Err(e) => {
            send(MonitorEvent::Error { message: e.to_string() }).await;
            send(MonitorEvent::Stopped).await;
            return;
        }
    };
    if !send(MonitorEvent::Started { tier }).await {
        return;
    }

    let mut sampler = Sampler::new();
    let mut mounts: Vec<String> = Vec::new();
    let mut mounts_at: Option<Instant> = None;
    let mut disk_at: Option<Instant> = None;
    let mut failures = 0u32;

    loop {
        let mode = *mode_rx.borrow_and_update();
        if mode == PollMode::Paused {
            // A rate averaged over a long pause is misleading; start fresh.
            sampler.reset();
            if mode_rx.changed().await.is_err() {
                break;
            }
            continue;
        }

        match source.sample().await {
            Ok(snap) => {
                failures = 0;
                if !send(MonitorEvent::Metrics { metrics: sampler.push(snap) }).await {
                    break;
                }
            }
            Err(e) => {
                failures += 1;
                if session.is_closed() || failures >= 5 {
                    send(MonitorEvent::Error { message: e.to_string() }).await;
                    break;
                }
                tracing::warn!("sample failed ({failures}): {e}");
            }
        }

        // Disks: only while the dashboard is on screen, at most once per `cfg.disk`.
        if mode == PollMode::Foreground && disk_at.is_none_or(|t| t.elapsed() >= cfg.disk) {
            disk_at = Some(Instant::now());
            let disks = match &source {
                Source::Sftp(p) => {
                    let sftp = &p.sftp;
                    if mounts_at.is_none_or(|t| t.elapsed() >= cfg.mounts_refresh) {
                        mounts_at = Some(Instant::now());
                        if let Ok(m) = sftp_read_string(sftp, "/proc/mounts").await {
                            // Drop file bind-mounts (e.g. Docker's /etc/hostname): only directories are volumes.
                            mounts.clear();
                            for mnt in parse_mounts(&m) {
                                if sftp.metadata(mnt.as_str()).await.is_ok_and(|md| md.is_dir()) {
                                    mounts.push(mnt);
                                }
                            }
                            if mounts.is_empty() {
                                mounts.push("/".into()); // e.g. overlay root inside a container
                            }
                        }
                    }
                    match sftp_disks(sftp, &mounts).await {
                        Ok(Some(d)) => Ok(d),
                        Ok(None) => exec_disks(&session).await, // no statvfs extension
                        Err(e) => Err(e),
                    }
                }
                Source::Exec(_) => exec_disks(&session).await,
            };
            match disks {
                Ok(disks) => {
                    if !send(MonitorEvent::Disks { disks }).await {
                        break;
                    }
                }
                Err(e) => tracing::warn!("disk sample failed: {e}"),
            }
        }

        let wait = match mode {
            PollMode::Foreground => cfg.foreground,
            _ => cfg.background,
        };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            changed = mode_rx.changed() => if changed.is_err() { break },
        }
    }
    send(MonitorEvent::Stopped).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exec_sample_split() {
        let raw = "\x1e/proc/uptime\n12.5 3.0\n\x1e/proc/stat\ncpu  1 2 3 4\n\x1e/proc/meminfo\nMemTotal: 1 kB\n\x1e/proc/loadavg\n0 0 0 1/2 3\n\x1e/proc/net/dev\nh\nh\n";
        let f = split_exec_sample(raw.as_bytes()).unwrap();
        assert_eq!(f[0], "12.5 3.0\n");
        assert_eq!(f[1], "cpu  1 2 3 4\n");
        assert_eq!(f[4], "h\nh\n");
    }

    #[test]
    fn df_parse() {
        let s = "Filesystem 1B-blocks Used Available Capacity Mounted on\n\
/dev/sda1 1000 400 600 40% /\n/dev/sdb1 10 5 5 50% /mnt/my disk\nnone 1 1 0 100% /x\n";
        let d = parse_df(s);
        assert_eq!(d.len(), 2);
        assert_eq!(d[1].mount, "/mnt/my disk");
        assert_eq!(d[0].used_bytes, 400);
    }

    #[test]
    fn script_is_safe_inside_single_quotes() {
        // It is embedded in bash -c '...'.
        assert!(!EXEC_LOOP_SCRIPT.contains('\''));
    }
}
