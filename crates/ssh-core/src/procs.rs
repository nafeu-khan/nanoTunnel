//! "Usage by program" (Task-Manager style): CPU and memory per process,
//! grouped into containers, services, user sessions, kernel threads and other.
//!
//! Same low-overhead rule as the Tier B monitor: ONE long-lived
//! `bash --noprofile --norc` exec channel per server, started lazily, that
//! blocks on stdin and scans `/proc` with builtins only (`read`, `mapfile`,
//! `printf`, globbing) each time we send a line. No process is started per
//! sample. One-time extras: `getconf PAGESIZE` at start, and
//! `docker ps` (container names) at most once per 60 s and only when a
//! container id we have never seen appears.
//!
//! All maths (CPU deltas, grouping, sorting) happens on the client.

use std::collections::HashMap;
use std::time::Duration;

use russh::client::Msg;
use russh::{ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use serde::Serialize;
use tokio::time::Instant;

use crate::{Error, Result, SshSession};

/// Per request line `<token>` the script prints:
///   the aggregate `cpu ` line of /proc/stat, then per process
///   `RS pid US cgroup US stat-line`, then `GS token` on its own line.
/// cgroup: a line naming a container runtime wins; else the v2 `0::/x` line
/// or the v1 `name=systemd` line; else the v1 `memory` line; else the first.
/// Vanished pids are skipped (stderr of the per-pid reads goes to /dev/null).
/// Exits on stdin EOF. Wrapped in single quotes, so it must contain none.
const PROCS_SCRIPT: &str = r#"while IFS= read -r t; do IFS= read -r s < /proc/stat; printf "%s\n" "$s"; for d in /proc/[0-9]*; do { mapfile -t c < "$d/cgroup" && IFS= read -r st < "$d/stat"; } 2>/dev/null || continue; g=; m=; for l in "${c[@]}"; do case $l in *docker*|*containerd*|*libpod*|*crio*) g=$l; break;; 0::/?*|*:name=systemd:*) g=$l;; *:memory:*) m=$l;; esac; done; : "${g:=${m:-${c[0]}}}"; printf "\036%s\037%s\037%s\n" "${d#/proc/}" "$g" "$st"; done; printf "\035%s\n" "$t"; done"#;

const NAMES_REFRESH: Duration = Duration::from_secs(60);
const SAMPLE_TIMEOUT: Duration = Duration::from_secs(20);
/// A hostile server could stream forever; a real sample is ~100-500 KB.
const MAX_SAMPLE_BYTES: usize = 32 << 20;

// ------------------------------------------------------------------ output types

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub struct ProcUsage {
    /// False on the first sample (no previous sample to diff against): all CPU values are 0.
    pub cpu_ready: bool,
    pub total_procs: u32,
    /// Top level, sorted by `mem_bytes` desc. Empty groups are omitted.
    pub groups: Vec<UsageNode>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub struct UsageNode {
    /// Stable across samples: "docker", "docker/<fullid>", "services", "svc/<unit>",
    /// "user", "user/<comm>", "kernel", "other", "other/<comm>", "pid/<pid>".
    pub id: String,
    pub label: String,
    /// "containers" | "container" | "services" | "service" | "user" | "app" | "kernel" | "other" | "process"
    pub kind: String,
    /// Share of the whole machine (all cores = 100), summed over the processes below.
    pub cpu_percent: f64,
    /// Resident memory (RSS) summed over the processes below.
    pub mem_bytes: u64,
    pub procs: u32,
    /// Only on process leaves.
    pub pid: Option<u32>,
    /// Sorted by `mem_bytes` desc.
    pub children: Vec<UsageNode>,
}

// ------------------------------------------------------------------ parsing

/// The fields we need from `/proc/<pid>/stat`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stat {
    pub pid: u32,
    pub comm: String,
    pub ppid: u32,
    /// utime + stime, clock ticks.
    pub ticks: u64,
    /// Start time in clock ticks after boot; tells a reused pid apart.
    pub start: u64,
    pub rss_pages: u64,
}

/// comm may contain spaces and ')', so it runs from the first '(' to the LAST ')'.
pub fn parse_stat_line(line: &str) -> Option<Stat> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    if close < open {
        return None;
    }
    let pid = line[..open].trim().parse().ok()?;
    let comm = line[open + 1..close].to_string();
    // Fields after comm: 0 state, 1 ppid, ... 11 utime, 12 stime, 19 starttime, 21 rss.
    let f: Vec<&str> = line[close + 1..].split_whitespace().collect();
    let num = |i: usize| f.get(i).and_then(|v| v.parse::<u64>().ok());
    Some(Stat {
        pid,
        comm,
        ppid: num(1)? as u32,
        ticks: num(11)? + num(12)?,
        start: num(19)?,
        // rss can be negative in theory on odd kernels; treat as 0.
        rss_pages: f.get(21).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0).max(0) as u64,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Class {
    Kernel,
    /// Full container id (hex) and whether `docker ps` can name it.
    Container { id: String, docker: bool },
    Service(String),
    User,
    Other,
}

fn is_hex_id(s: &str) -> bool {
    s.len() >= 12 && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Container id from one cgroup path segment, e.g. `docker-<id>.scope`.
fn container_segment(seg: &str) -> Option<(String, bool)> {
    let stem = seg.strip_suffix(".scope").unwrap_or(seg);
    for (prefix, docker) in [("docker-", true), ("cri-containerd-", false), ("crio-", false), ("libpod-", false)] {
        if let Some(id) = stem.strip_prefix(prefix) {
            if is_hex_id(id) {
                return Some((id.to_string(), docker));
            }
        }
    }
    None
}

/// `line` is one line of /proc/<pid>/cgroup (`hier:controllers:/path`) or a bare path.
pub fn classify(line: &str, pid: u32, ppid: u32) -> Class {
    if pid == 2 || ppid == 2 {
        return Class::Kernel;
    }
    let path = match line.splitn(3, ':').nth(2) {
        Some(p) if !line.starts_with('/') => p,
        _ => line,
    }
    .trim();
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();

    for (i, seg) in segs.iter().enumerate() {
        if let Some((id, docker)) = container_segment(seg) {
            return Class::Container { id, docker };
        }
        // cgroupfs driver: /docker/<id>, also nested under kubepods etc.
        if *seg == "docker" {
            if let Some(id) = segs.get(i + 1).filter(|s| is_hex_id(s)) {
                return Class::Container { id: id.to_string(), docker: true };
            }
        }
    }
    if segs.first() == Some(&"user.slice") {
        return Class::User;
    }
    if let Some(i) = segs.iter().position(|s| *s == "system.slice") {
        let rest = &segs[i + 1..];
        if let Some(svc) = rest.iter().find(|s| s.ends_with(".service")) {
            return Class::Service(svc.to_string());
        }
        if let Some(unit) = rest.iter().find(|s| !s.ends_with(".slice")).or(rest.first()) {
            return Class::Service(unit.to_string());
        }
    }
    Class::Other
}

/// One parsed process record.
#[derive(Debug, Clone, PartialEq)]
pub struct ProcRec {
    pub stat: Stat,
    pub class: Class,
}

/// Splits one sample (everything before the GS end line) into the cpu line and process records.
fn parse_sample(text: &str) -> (Option<u64>, Vec<ProcRec>) {
    let mut parts = text.split('\x1e');
    let head = parts.next().unwrap_or("");
    // The cpu line is the last line of the head (anything before is a stale leftover).
    let total = head
        .lines()
        .rev()
        .find(|l| l.starts_with("cpu "))
        .and_then(|l| metrics_core::parse_stat(l).ok())
        .map(|s| s.total.total());
    let recs = parts
        .filter_map(|rec| {
            let mut f = rec.splitn(3, '\x1f');
            let pid: u32 = f.next()?.trim().parse().ok()?;
            let cg = f.next()?;
            let stat = parse_stat_line(f.next()?.trim_end_matches('\n'))?;
            if stat.pid != pid {
                return None;
            }
            let class = classify(cg, stat.pid, stat.ppid);
            Some(ProcRec { stat, class })
        })
        .collect();
    (total, recs)
}

/// Leftovers of an abandoned (timed-out) request end with their own GS line;
/// keep only what follows the last one.
fn strip_stale(body: &[u8]) -> &[u8] {
    match body.windows(2).rposition(|w| w == b"\n\x1d") {
        Some(i) => {
            let rest = &body[i + 1..];
            rest.iter().position(|&b| b == b'\n').map_or(&[][..], |j| &rest[j + 1..])
        }
        None => body,
    }
}

/// Machine-wide CPU share of one process between two samples.
pub fn cpu_percent(d_ticks: u64, d_total: u64) -> f64 {
    if d_total == 0 {
        return 0.0;
    }
    (d_ticks as f64 / d_total as f64 * 100.0).clamp(0.0, 100.0)
}

/// A process with its computed usage.
#[derive(Debug, Clone)]
pub struct ProcPoint {
    pub rec: ProcRec,
    pub cpu: f64,
    pub mem: u64,
}

fn leaf(p: &ProcPoint) -> UsageNode {
    UsageNode {
        id: format!("pid/{}", p.rec.stat.pid),
        label: p.rec.stat.comm.clone(),
        kind: "process".into(),
        cpu_percent: p.cpu,
        mem_bytes: p.mem,
        procs: 1,
        pid: Some(p.rec.stat.pid),
        children: Vec::new(),
    }
}

fn node(id: String, label: String, kind: &str, children: Vec<UsageNode>) -> UsageNode {
    let mut n = UsageNode {
        id,
        label,
        kind: kind.into(),
        cpu_percent: children.iter().map(|c| c.cpu_percent).sum(),
        mem_bytes: children.iter().map(|c| c.mem_bytes).sum(),
        procs: children.iter().map(|c| c.procs).sum(),
        pid: None,
        children,
    };
    sort_nodes(&mut n.children);
    n
}

fn sort_nodes(v: &mut [UsageNode]) {
    v.sort_by(|a, b| {
        b.mem_bytes
            .cmp(&a.mem_bytes)
            .then(b.cpu_percent.total_cmp(&a.cpu_percent))
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// group -> subgroup -> process. `names` maps full container ids to names.
pub fn group(points: &[ProcPoint], names: &HashMap<String, Option<String>>) -> Vec<UsageNode> {
    // subgroup key -> leaves; the order is fixed by sorting afterwards.
    let mut containers: HashMap<String, Vec<UsageNode>> = HashMap::new();
    let mut services: HashMap<String, Vec<UsageNode>> = HashMap::new();
    let mut user: HashMap<String, Vec<UsageNode>> = HashMap::new();
    let mut other: HashMap<String, Vec<UsageNode>> = HashMap::new();
    let (mut k_cpu, mut k_mem, mut k_n) = (0.0, 0u64, 0u32);

    for p in points {
        match &p.rec.class {
            Class::Kernel => {
                k_cpu += p.cpu;
                k_mem += p.mem;
                k_n += 1;
            }
            Class::Container { id, .. } => containers.entry(id.clone()).or_default().push(leaf(p)),
            Class::Service(s) => services.entry(s.clone()).or_default().push(leaf(p)),
            Class::User => user.entry(p.rec.stat.comm.clone()).or_default().push(leaf(p)),
            Class::Other => other.entry(p.rec.stat.comm.clone()).or_default().push(leaf(p)),
        }
    }

    let mut out = Vec::new();
    if !containers.is_empty() {
        let subs = containers
            .into_iter()
            .map(|(id, kids)| {
                let label = names.get(&id).cloned().flatten().unwrap_or_else(|| id[..12.min(id.len())].to_string());
                node(format!("docker/{id}"), label, "container", kids)
            })
            .collect();
        out.push(node("docker".into(), "Containers".into(), "containers", subs));
    }
    if !services.is_empty() {
        let subs = services.into_iter().map(|(s, kids)| node(format!("svc/{s}"), s, "service", kids)).collect();
        out.push(node("services".into(), "Services".into(), "services", subs));
    }
    if !user.is_empty() {
        let subs = user.into_iter().map(|(c, kids)| node(format!("user/{c}"), c, "app", kids)).collect();
        out.push(node("user".into(), "User sessions".into(), "user", subs));
    }
    if k_n > 0 {
        out.push(UsageNode {
            id: "kernel".into(),
            label: "Kernel threads".into(),
            kind: "kernel".into(),
            cpu_percent: k_cpu,
            mem_bytes: k_mem,
            procs: k_n,
            pid: None,
            children: Vec::new(),
        });
    }
    if !other.is_empty() {
        let subs = other.into_iter().map(|(c, kids)| node(format!("other/{c}"), c, "app", kids)).collect();
        out.push(node("other".into(), "Other".into(), "other", subs));
    }
    sort_nodes(&mut out);
    out
}

/// `docker ps --format '{{.ID}} {{.Names}}'` output -> id -> first name.
pub fn parse_docker_names(s: &str) -> HashMap<String, String> {
    s.lines()
        .filter_map(|l| {
            let (id, names) = l.trim().split_once(' ')?;
            let name = names.split(',').next()?.trim();
            (is_hex_id(id) && !name.is_empty()).then(|| (id.to_string(), name.to_string()))
        })
        .collect()
}

// ------------------------------------------------------------------ the watch

/// Delta state between samples.
#[derive(Debug, Default)]
struct CpuState {
    /// pid -> (start time, utime+stime) at the previous sample.
    prev: HashMap<u32, (u64, u64)>,
    prev_total: Option<u64>,
}

impl CpuState {
    /// Returns (cpu_ready, per-record cpu %) and remembers this sample.
    fn push(&mut self, total: u64, recs: &[ProcRec]) -> (bool, Vec<f64>) {
        let d_total = self.prev_total.and_then(|p| total.checked_sub(p));
        let ready = d_total.is_some_and(|d| d > 0);
        let cpus = recs
            .iter()
            .map(|r| {
                let Some(dt) = d_total.filter(|_| ready) else { return 0.0 };
                let d_ticks = match self.prev.get(&r.stat.pid) {
                    Some(&(start, ticks)) if start == r.stat.start => r.stat.ticks.saturating_sub(ticks),
                    // New (or reused) pid: it started after the previous scan.
                    _ => r.stat.ticks,
                };
                cpu_percent(d_ticks, dt)
            })
            .collect();
        self.prev = recs.iter().map(|r| (r.stat.pid, (r.stat.start, r.stat.ticks))).collect();
        self.prev_total = Some(total);
        (ready, cpus)
    }
}

pub struct ProcWatch {
    session: SshSession,
    read: ChannelReadHalf,
    /// `None` only after `close` (or in Drop).
    write: Option<ChannelWriteHalf<Msg>>,
    buf: Vec<u8>,
    stderr: Vec<u8>,
    page_size: u64,
    cpu: CpuState,
    /// Full container id -> name (`None` = looked up, not found: do not ask again).
    names: HashMap<String, Option<String>>,
    names_at: Option<Instant>,
    /// Request tokens: >15 chars and time-seeded, so a process name (comm,
    /// at most 15 bytes) can never forge the end-of-sample line.
    nonce: u64,
    seq: u64,
}

impl ProcWatch {
    /// Opens the exec channel (no sample yet; the first `sample` has `cpu_ready: false`).
    pub async fn start(session: &SshSession) -> Result<Self> {
        let page_size = match session.exec_capture("getconf PAGESIZE 2>/dev/null").await {
            Ok((_, out)) => String::from_utf8_lossy(&out).trim().parse().ok().filter(|&p: &u64| p > 0).unwrap_or(4096),
            Err(_) => 4096,
        };
        let cmd = format!("exec bash --noprofile --norc -c '{PROCS_SCRIPT}'");
        let (read, write) = session.open_exec(&cmd).await?.split();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x5eed_1234_abcd_ef01);
        Ok(Self {
            session: session.clone(),
            read,
            write: Some(write),
            buf: Vec::new(),
            stderr: Vec::new(),
            page_size,
            cpu: CpuState::default(),
            names: HashMap::new(),
            names_at: None,
            nonce,
            seq: 0,
        })
    }

    pub fn page_size(&self) -> u64 {
        self.page_size
    }

    /// One scan of /proc on the server (no process started), then grouping here.
    pub async fn sample(&mut self) -> Result<ProcUsage> {
        let raw = tokio::time::timeout(SAMPLE_TIMEOUT, self.fetch()).await.map_err(|_| Error::Timeout)??;
        let (total, recs) = parse_sample(&raw);
        let total = total.ok_or_else(|| Error::MetricsUnavailable("process view: cannot read /proc/stat".into()))?;
        self.refresh_names(&recs).await;
        let (cpu_ready, cpus) = self.cpu.push(total, &recs);
        let points: Vec<ProcPoint> = recs
            .into_iter()
            .zip(cpus)
            .map(|(rec, cpu)| {
                let mem = rec.stat.rss_pages * self.page_size;
                ProcPoint { rec, cpu, mem }
            })
            .collect();
        Ok(ProcUsage { cpu_ready, total_procs: points.len() as u32, groups: group(&points, &self.names) })
    }

    async fn fetch(&mut self) -> Result<String> {
        let write = self.write.as_ref().ok_or(Error::ChannelClosed)?;
        self.seq += 1;
        let token = format!("p{:016x}{:x}", self.nonce, self.seq);
        write.data_bytes(format!("{token}\n").into_bytes()).await?;
        let marker = format!("\x1d{token}\n").into_bytes();
        let mut scanned = 0usize;
        let mut exit: Option<u32> = None;
        loop {
            let from = scanned.saturating_sub(marker.len());
            if let Some(pos) = self.buf[from..].windows(marker.len()).position(|w| w == marker).map(|p| p + from) {
                let chunk: Vec<u8> = self.buf.drain(..pos + marker.len()).collect();
                return Ok(String::from_utf8_lossy(strip_stale(&chunk[..pos])).into_owned());
            }
            scanned = self.buf.len();
            if self.buf.len() > MAX_SAMPLE_BYTES {
                self.buf.clear();
                return Err(Error::MetricsUnavailable("process view: sample too large".into()));
            }
            match self.read.wait().await {
                Some(ChannelMsg::Data { data }) => self.buf.extend_from_slice(&data),
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if self.stderr.len() < 4096 {
                        self.stderr.extend_from_slice(&data);
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => exit = Some(exit_status),
                Some(_) => {}
                None => return Err(self.closed_error(exit)),
            }
        }
    }

    fn closed_error(&mut self, exit: Option<u32>) -> Error {
        self.write = None;
        let msg = String::from_utf8_lossy(&self.stderr).trim().to_string();
        if exit == Some(127) || msg.contains("bash: not found") || msg.contains("bash: No such file") {
            Error::MetricsUnavailable("the process view needs bash on the server, and bash was not found".into())
        } else if msg.is_empty() {
            Error::ChannelClosed
        } else {
            Error::MetricsUnavailable(format!("process view: {msg}"))
        }
    }

    /// Asks `docker ps` for names only when a never-seen docker id shows up,
    /// and at most once per `NAMES_REFRESH`.
    async fn refresh_names(&mut self, recs: &[ProcRec]) {
        let mut live: HashMap<&str, bool> = HashMap::new();
        for r in recs {
            if let Class::Container { id, docker } = &r.class {
                live.insert(id, *docker);
            }
        }
        self.names.retain(|id, _| live.contains_key(id.as_str()));
        let unknown: Vec<&str> = live.iter().filter(|(id, _)| !self.names.contains_key(**id)).map(|(id, _)| *id).collect();
        if unknown.is_empty() {
            return;
        }
        let wants_docker = unknown.iter().any(|id| live[id]);
        let may_ask = self.names_at.is_none_or(|t| t.elapsed() >= NAMES_REFRESH);
        if wants_docker && may_ask {
            self.names_at = Some(Instant::now());
            let found = match self.session.exec_capture("docker ps --no-trunc --format '{{.ID}} {{.Names}}' 2>/dev/null").await {
                Ok((_, out)) => parse_docker_names(&String::from_utf8_lossy(&out)),
                Err(_) => HashMap::new(),
            };
            for id in &unknown {
                self.names.insert(id.to_string(), found.get(*id).cloned());
            }
            // Names of known-but-unnamed ids may have appeared too.
            for (id, name) in found {
                if let Some(slot) = self.names.get_mut(&id) {
                    slot.get_or_insert(name);
                }
            }
        } else if !wants_docker {
            // Non-docker runtimes (containerd, CRI-O, podman): short id, never ask.
            for id in unknown {
                self.names.insert(id.to_string(), None);
            }
        }
    }

    /// Sends EOF (the loop's `read` fails, bash exits) and closes the channel.
    pub async fn close(mut self) {
        if let Some(w) = self.write.take() {
            let _ = w.eof().await;
            let _ = w.close().await;
        }
    }
}

impl Drop for ProcWatch {
    /// russh does not close a channel when its halves are dropped; without
    /// this the idle bash would live until the SSH connection ends.
    fn drop(&mut self) {
        if let Some(w) = self.write.take() {
            if let Ok(rt) = tokio::runtime::Handle::try_current() {
                rt.spawn(async move {
                    let _ = w.eof().await;
                    let _ = w.close().await;
                });
            }
        }
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    fn stat_line(pid: u32, comm: &str, ppid: u32, ut: u64, st: u64, start: u64, rss: i64) -> String {
        format!("{pid} ({comm}) S {ppid} 1 1 0 -1 4194560 100 0 0 0 {ut} {st} 0 0 20 0 1 0 {start} 123456 {rss} 18446744073709551615 0 0 0")
    }

    #[test]
    fn script_is_safe_inside_single_quotes() {
        assert!(!PROCS_SCRIPT.contains('\''));
    }

    #[test]
    fn stat_with_spaces_and_parens_in_comm() {
        let s = parse_stat_line(&stat_line(42, "my (weird) prog) x", 7, 10, 5, 999, 300)).unwrap();
        assert_eq!(s.pid, 42);
        assert_eq!(s.comm, "my (weird) prog) x");
        assert_eq!(s.ppid, 7);
        assert_eq!(s.ticks, 15);
        assert_eq!(s.start, 999);
        assert_eq!(s.rss_pages, 300);
        let real = "1 (systemd) S 0 1 1 0 -1 4194560 62337 2286918 117 1005 116 197 6232 2433 20 0 1 0 5 23187456 3227 18446744073709551615 1 1 0 0 0 0 671173123 4096 1260 0 0 0 17 3 0 0 0 0 0";
        let s = parse_stat_line(real).unwrap();
        assert_eq!((s.pid, s.ppid, s.ticks, s.start, s.rss_pages), (1, 0, 313, 5, 3227));
        assert!(parse_stat_line("garbage").is_none());
        assert!(parse_stat_line("5 (short) S 1").is_none());
    }

    #[test]
    fn cgroup_classification() {
        let id = "a".repeat(64);
        // v2, systemd driver
        assert_eq!(
            classify(&format!("0::/system.slice/docker-{id}.scope"), 100, 1),
            Class::Container { id: id.clone(), docker: true }
        );
        // v1, cgroupfs driver
        assert_eq!(classify(&format!("12:memory:/docker/{id}"), 100, 1), Class::Container { id: id.clone(), docker: true });
        assert_eq!(classify(&format!("0::/docker/{id}/init"), 100, 1), Class::Container { id: id.clone(), docker: true });
        assert_eq!(
            classify(&format!("0::/kubepods.slice/kubepods-burstable.slice/cri-containerd-{id}.scope"), 5, 1),
            Class::Container { id: id.clone(), docker: false }
        );
        assert_eq!(
            classify(&format!("0::/machine.slice/libpod-{id}.scope/container"), 5, 1),
            Class::Container { id: id.clone(), docker: false }
        );
        // services
        assert_eq!(classify("0::/system.slice/nginx.service", 9, 1), Class::Service("nginx.service".into()));
        assert_eq!(classify("0::/system.slice/docker.service", 9, 1), Class::Service("docker.service".into()));
        assert_eq!(
            classify("0::/system.slice/system-getty.slice/getty@tty1.service", 9, 1),
            Class::Service("getty@tty1.service".into())
        );
        assert_eq!(classify("1:name=systemd:/system.slice/cron.service", 9, 1), Class::Service("cron.service".into()));
        // user
        assert_eq!(classify("0::/user.slice/user-1000.slice/session-3.scope", 9, 1), Class::User);
        assert_eq!(classify("0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.service", 9, 1), Class::User);
        // kernel
        assert_eq!(classify("0::/", 2, 0), Class::Kernel);
        assert_eq!(classify("0::/", 77, 2), Class::Kernel);
        // other
        assert_eq!(classify("0::/", 1, 0), Class::Other);
        assert_eq!(classify("0::/init.scope", 1, 0), Class::Other);
        assert_eq!(classify("", 300, 1), Class::Other);
        // a short non-hex suffix is not a container
        assert_eq!(classify("0::/system.slice/docker-compose.scope", 9, 1), Class::Service("docker-compose.scope".into()));
    }

    #[test]
    fn sample_parse_and_resync() {
        let id = "b".repeat(64);
        let raw = format!(
            "cpu  1 1 1 1\n\x1e1\x1f0::/\x1f{}\n\x1dold\ncpu  10 0 10 80 0 0 0 0 5 5\n\x1e1\x1f0::/init.scope\x1f{}\n\x1e50\x1f0::/system.slice/docker-{id}.scope\x1f{}\n\x1e51\x1fbroken\n",
            stat_line(9, "x", 1, 1, 1, 1, 1),
            stat_line(1, "systemd", 0, 1, 1, 1, 10),
            stat_line(50, "nginx: worker", 1, 3, 4, 7, 20)
        );
        let (total, recs) = parse_sample(std::str::from_utf8(strip_stale(raw.as_bytes())).unwrap());
        // guest fields (5 5) are not added: they are already in user/nice.
        assert_eq!(total, Some(100));
        assert_eq!(recs.len(), 2);
        assert_eq!(recs[1].stat.comm, "nginx: worker");
        assert_eq!(recs[1].class, Class::Container { id, docker: true });
    }

    #[test]
    fn cpu_delta_math() {
        let rec = |pid, ticks, start| ProcRec {
            stat: Stat { pid, comm: "p".into(), ppid: 1, ticks, start, rss_pages: 1 },
            class: Class::Other,
        };
        let mut st = CpuState::default();
        let (ready, c) = st.push(1000, &[rec(1, 100, 5), rec(2, 50, 5)]);
        assert!(!ready);
        assert_eq!(c, vec![0.0, 0.0]);
        // 200 jiffies machine-wide; pid 1 used 50, pid 2 reused (new start) with 10, pid 3 new with 20.
        let (ready, c) = st.push(1200, &[rec(1, 150, 5), rec(2, 10, 99), rec(3, 20, 100)]);
        assert!(ready);
        assert_eq!(c, vec![25.0, 5.0, 10.0]);
        // No time passed: not ready.
        let (ready, c) = st.push(1200, &[rec(1, 150, 5)]);
        assert!(!ready);
        assert_eq!(c, vec![0.0]);
        assert_eq!(cpu_percent(500, 100), 100.0);
        assert_eq!(cpu_percent(5, 0), 0.0);
    }

    #[test]
    fn grouping_and_sorting() {
        let id = "c".repeat(64);
        let p = |pid, comm: &str, class: Class, cpu, mem| ProcPoint {
            rec: ProcRec { stat: Stat { pid, comm: comm.into(), ppid: 1, ticks: 0, start: 0, rss_pages: 0 }, class },
            cpu,
            mem,
        };
        let pts = vec![
            p(10, "nginx", Class::Container { id: id.clone(), docker: true }, 1.0, 100),
            p(11, "nginx", Class::Container { id: id.clone(), docker: true }, 2.0, 300),
            p(20, "sshd", Class::Service("ssh.service".into()), 0.5, 50),
            p(30, "bash", Class::User, 0.1, 10),
            p(31, "bash", Class::User, 0.1, 20),
            p(32, "vim", Class::User, 0.0, 500),
            p(40, "kworker/0:1", Class::Kernel, 0.3, 0),
            p(41, "kworker/1:1", Class::Kernel, 0.2, 0),
            p(1, "init", Class::Other, 0.0, 5),
        ];
        let mut names = HashMap::new();
        names.insert(id.clone(), Some("web".to_string()));
        let g = group(&pts, &names);
        let ids: Vec<&str> = g.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, ["user", "docker", "services", "other", "kernel"]);
        let user = &g[0];
        assert_eq!((user.kind.as_str(), user.mem_bytes, user.procs), ("user", 530, 3));
        assert_eq!(user.children[0].label, "vim");
        assert_eq!(user.children[1].id, "user/bash");
        assert_eq!(user.children[1].children[0].pid, Some(31)); // 20 B before 10 B
        let docker = &g[1];
        assert_eq!(docker.children[0].label, "web");
        assert_eq!(docker.children[0].id, format!("docker/{id}"));
        assert_eq!(docker.children[0].kind, "container");
        assert!((docker.cpu_percent - 3.0).abs() < 1e-9);
        assert_eq!(docker.children[0].children[0].kind, "process");
        let kernel = &g[4];
        assert_eq!((kernel.procs, kernel.children.len()), (2, 0));
        assert!((kernel.cpu_percent - 0.5).abs() < 1e-9);
        // Unknown name falls back to the short id; empty groups are omitted.
        let g = group(&pts[..1], &HashMap::new());
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].children[0].label, "c".repeat(12));
        // Serialized shape
        let j = serde_json::to_value(&g[0]).unwrap();
        for k in ["id", "label", "kind", "cpu_percent", "mem_bytes", "procs", "pid", "children"] {
            assert!(j.get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn docker_names() {
        let id = "d".repeat(64);
        let m = parse_docker_names(&format!("{id} web,old/link\nnot-an-id foo\n\n"));
        assert_eq!(m.len(), 1);
        assert_eq!(m[&id], "web");
    }
}
