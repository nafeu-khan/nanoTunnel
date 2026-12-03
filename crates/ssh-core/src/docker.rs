//! Docker management, agentless: every operation is one `docker` CLI command
//! run on demand over the existing SSH connection (never on a timer). Output
//! is parsed here into typed structs; parsers are pure functions with tests.
//!
//! Requires `serde_json` in ssh-core's dependencies.

use std::collections::BTreeMap;
use std::path::Path;

use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::sync::oneshot;

use crate::SshSession;

/// Docker errors carry user-facing text; SSH-level errors pass through.
#[derive(Debug, thiserror::Error)]
pub enum DockerError {
    #[error(transparent)]
    Ssh(#[from] crate::Error),
    #[error("{0}")]
    Command(String),
    #[error("invalid {0}: {1:?}")]
    Invalid(&'static str, String),
    #[error("could not parse docker output: {0}")]
    Parse(String),
    #[error("local file: {0}")]
    Local(#[from] std::io::Error),
}

pub type DResult<T> = std::result::Result<T, DockerError>;

pub const PERMISSION_HINT: &str = "Permission denied on the Docker socket. Add your user to the docker group \
     (sudo usermod -aG docker $USER), then disconnect and reconnect.";

/// Hard cap on captured output so a runaway command can't eat memory.
const MAX_CAPTURE: usize = 32 << 20;

// ------------------------------------------------------------------ quoting / validation

/// Single-quote for a POSIX shell: `'` becomes `'\''`.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Container id or name: `[A-Za-z0-9][A-Za-z0-9_.-]*`, at most 128 chars.
pub fn valid_container(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 128
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

/// Image reference (id, `repo/name:tag`, `name@sha256:...`).
pub fn valid_image_ref(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 256
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-' | b'/' | b':' | b'@'))
}

/// Compose project name.
pub fn valid_project(s: &str) -> bool {
    valid_container(s)
}

fn check_container(id: &str) -> DResult<()> {
    if valid_container(id) {
        Ok(())
    } else {
        Err(DockerError::Invalid("container id", id.to_string()))
    }
}

fn check_path(p: &str) -> DResult<()> {
    if p.is_empty() || p.len() > 4096 || p.contains(['\0', '\n', '\r']) {
        Err(DockerError::Invalid("path", p.to_string()))
    } else {
        Ok(())
    }
}

// ------------------------------------------------------------------ types

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DockerStatus {
    NotInstalled,
    PermissionDenied { message: String, client_version: Option<String> },
    DaemonDown { message: String, client_version: Option<String> },
    Ready { client_version: String, server_version: String, api_version: String, os: String, arch: String },
    Error { message: String },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    pub id: String,
    pub name: String,
    pub image: String,
    pub command: String,
    /// running, exited, paused, created, restarting, removing, dead
    pub state: String,
    pub status: String,
    pub ports: String,
    pub created_at: String,
    pub running_for: String,
    pub networks: String,
    pub labels: BTreeMap<String, String>,
    pub project: Option<String>,
    pub service: Option<String>,
    pub working_dir: Option<String>,
    pub config_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerStats {
    pub id: String,
    pub name: String,
    pub cpu_pct: Option<f64>,
    pub mem_pct: Option<f64>,
    pub mem_used: Option<u64>,
    pub mem_limit: Option<u64>,
    pub net_rx: Option<u64>,
    pub net_tx: Option<u64>,
    pub block_read: Option<u64>,
    pub block_write: Option<u64>,
    pub pids: Option<u64>,
    /// Docker's own texts, shown when a number didn't parse.
    pub mem_usage: String,
    pub net_io: String,
    pub block_io: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Image {
    pub id: String,
    pub repository: String,
    pub tag: String,
    pub digest: String,
    pub created_at: String,
    pub created_since: String,
    pub size: String,
    pub size_bytes: Option<u64>,
    pub containers: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DfRow {
    /// Images, Containers, Local Volumes, Build Cache
    pub kind: String,
    pub total: u64,
    pub active: u64,
    pub size: String,
    pub size_bytes: Option<u64>,
    pub reclaimable: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub mountpoint: String,
    pub labels: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
    pub ipv6: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PortBinding {
    /// e.g. `80/tcp`
    pub container: String,
    pub host_ip: Option<String>,
    pub host_port: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MountInfo {
    pub kind: String,
    pub name: Option<String>,
    pub source: String,
    pub destination: String,
    pub mode: String,
    pub rw: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetAttach {
    pub name: String,
    pub ip: String,
    pub gateway: String,
    pub mac: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvVar {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerDetail {
    pub id: String,
    pub name: String,
    pub image: String,
    pub created: String,
    pub status: String,
    pub started_at: String,
    pub finished_at: String,
    pub exit_code: i64,
    pub health: Option<String>,
    pub restart_policy: String,
    pub restart_max: i64,
    pub restart_count: i64,
    pub command: String,
    pub working_dir: String,
    pub user: String,
    pub hostname: String,
    pub env: Vec<EnvVar>,
    pub labels: BTreeMap<String, String>,
    pub ports: Vec<PortBinding>,
    pub mounts: Vec<MountInfo>,
    pub networks: Vec<NetAttach>,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ContainerAction {
    Start,
    Stop,
    Restart,
    Pause,
    Unpause,
    Remove,
}

impl ContainerAction {
    fn verb(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Pause => "pause",
            Self::Unpause => "unpause",
            // No -f: docker refuses to remove a running container.
            Self::Remove => "rm",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ComposeAction {
    Up,
    Down,
    Restart,
    Pull,
}

impl ComposeAction {
    fn args(self) -> &'static str {
        match self {
            Self::Up => "up -d",
            Self::Down => "down",
            Self::Restart => "restart",
            Self::Pull => "pull",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutput {
    pub ok: bool,
    pub code: Option<u32>,
    pub command: String,
    pub output: String,
}

// ------------------------------------------------------------------ parsing helpers

fn vs(v: &Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(s)) => s.clone(),
        None | Some(Value::Null) => String::new(),
        Some(o) => o.to_string(),
    }
}

fn vi(v: &Value, k: &str) -> i64 {
    match v.get(k) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

fn vb(v: &Value, k: &str) -> bool {
    match v.get(k) {
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn str_map(v: Option<&Value>) -> BTreeMap<String, String> {
    match v {
        Some(Value::Object(m)) => m
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())))
            .collect(),
        _ => BTreeMap::new(),
    }
}

fn json_lines(text: &str) -> DResult<Vec<Value>> {
    text.lines()
        .map(str::trim)
        .filter(|l| l.starts_with('{'))
        .map(|l| serde_json::from_str(l).map_err(|e| DockerError::Parse(format!("{e} in {:.120}", l))))
        .collect()
}

fn looks_like_label_key(k: &str) -> bool {
    !k.is_empty() && k.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-' | b'/'))
}

/// `docker ps` prints labels as `k=v,k2=v2`. Values may contain commas
/// (compose `config_files`), so a piece without a key-looking `k=` prefix is
/// glued back onto the previous value.
pub fn parse_labels(s: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let mut last: Option<String> = None;
    if s.trim().is_empty() {
        return out;
    }
    for part in s.split(',') {
        match part.split_once('=') {
            Some((k, v)) if looks_like_label_key(k) => {
                out.insert(k.to_string(), v.to_string());
                last = Some(k.to_string());
            }
            _ => {
                if let Some(v) = last.as_ref().and_then(|k| out.get_mut(k)) {
                    v.push(',');
                    v.push_str(part);
                }
            }
        }
    }
    out
}

/// Size text from docker (go-units): `0B`, `1.5kB`, `12.3MiB`, `7.6GiB`, `1e+03B`.
pub fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() || s == "--" || s.eq_ignore_ascii_case("n/a") {
        return None;
    }
    let split = s.find(|c: char| c.is_ascii_alphabetic() && c != 'e' && c != 'E').unwrap_or(s.len());
    let (num, unit) = s.split_at(split);
    // "1e+03B": the 'e' belongs to the number only if followed by a sign or digit.
    let num: f64 = num.trim().parse().ok()?;
    let mult: f64 = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "k" | "kb" => 1e3,
        "m" | "mb" => 1e6,
        "g" | "gb" => 1e9,
        "t" | "tb" => 1e12,
        "p" | "pb" => 1e15,
        "kib" => 1024.0,
        "mib" => 1048576.0,
        "gib" => 1073741824.0,
        "tib" => 1099511627776.0,
        "pib" => 1125899906842624.0,
        _ => return None,
    };
    if !num.is_finite() || num < 0.0 {
        return None;
    }
    Some((num * mult).round() as u64)
}

/// `"1.5MiB / 7.6GiB"` → both sides.
pub fn parse_pair(s: &str) -> (Option<u64>, Option<u64>) {
    match s.split_once('/') {
        Some((a, b)) => (parse_size(a), parse_size(b)),
        None => (parse_size(s), None),
    }
}

/// `"12.34%"` → 12.34; `"--"` → None.
pub fn parse_pct(s: &str) -> Option<f64> {
    s.trim().trim_end_matches('%').trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

/// First token of e.g. `"1.2GB (50%)"`.
fn size_prefix(s: &str) -> Option<u64> {
    parse_size(s.split_whitespace().next().unwrap_or(""))
}

// ------------------------------------------------------------------ parsers

pub fn parse_status(code: Option<u32>, stdout: &str, stderr: &str) -> DockerStatus {
    let err_l = stderr.to_lowercase();
    let v: Option<Value> = stdout.lines().find(|l| l.trim_start().starts_with('{')).and_then(|l| serde_json::from_str(l).ok());
    let client_version = v
        .as_ref()
        .and_then(|v| v.get("Client"))
        .map(|c| vs(c, "Version"))
        .filter(|s| !s.is_empty());
    if v.is_none()
        && (code == Some(127) || err_l.contains("command not found") || err_l.contains("docker: not found"))
    {
        return DockerStatus::NotInstalled;
    }
    if err_l.contains("permission denied") {
        return DockerStatus::PermissionDenied { message: stderr.trim().to_string(), client_version };
    }
    let server = v.as_ref().and_then(|v| v.get("Server")).filter(|s| !s.is_null());
    match (server, &client_version) {
        (Some(s), _) => DockerStatus::Ready {
            client_version: client_version.clone().unwrap_or_default(),
            server_version: vs(s, "Version"),
            api_version: vs(s, "ApiVersion"),
            os: vs(s, "Os"),
            arch: vs(s, "Arch"),
        },
        (None, Some(_)) => DockerStatus::DaemonDown {
            message: if stderr.trim().is_empty() { "The Docker daemon is not reachable.".into() } else { stderr.trim().to_string() },
            client_version,
        },
        (None, None) if err_l.contains("cannot connect to the docker daemon") || err_l.contains("daemon running") => {
            DockerStatus::DaemonDown { message: stderr.trim().to_string(), client_version: None }
        }
        (None, None) => DockerStatus::Error {
            message: if stderr.trim().is_empty() { stdout.trim().to_string() } else { stderr.trim().to_string() },
        },
    }
}

pub fn parse_containers(text: &str) -> DResult<Vec<Container>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| {
            // `Labels` is normally the comma-joined string; tolerate an object too.
            let labels = match v.get("Labels") {
                Some(Value::Object(_)) => str_map(v.get("Labels")),
                _ => parse_labels(&vs(v, "Labels")),
            };
            let get = |k: &str| labels.get(k).filter(|s| !s.is_empty()).cloned();
            let status = vs(v, "Status");
            let mut state = vs(v, "State").to_lowercase();
            if state.is_empty() {
                // Very old docker: derive from the status text.
                let s = status.to_lowercase();
                state = if s.contains("(paused)") {
                    "paused"
                } else if s.starts_with("up") {
                    "running"
                } else if s.starts_with("restarting") {
                    "restarting"
                } else if s.starts_with("created") {
                    "created"
                } else {
                    "exited"
                }
                .into();
            }
            Container {
                id: vs(v, "ID"),
                name: vs(v, "Names").split(',').next().unwrap_or("").to_string(),
                image: vs(v, "Image"),
                command: vs(v, "Command").trim_matches('"').to_string(),
                state,
                status,
                ports: vs(v, "Ports"),
                created_at: vs(v, "CreatedAt"),
                running_for: vs(v, "RunningFor"),
                networks: vs(v, "Networks"),
                project: get("com.docker.compose.project"),
                service: get("com.docker.compose.service"),
                working_dir: get("com.docker.compose.project.working_dir"),
                config_files: get("com.docker.compose.project.config_files")
                    .map(|s| s.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
                    .unwrap_or_default(),
                labels,
            }
        })
        .collect())
}

pub fn parse_stats(text: &str) -> DResult<Vec<ContainerStats>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| {
            let mem_usage = vs(v, "MemUsage");
            let net_io = vs(v, "NetIO");
            let block_io = vs(v, "BlockIO");
            let (mem_used, mem_limit) = parse_pair(&mem_usage);
            let (net_rx, net_tx) = parse_pair(&net_io);
            let (block_read, block_write) = parse_pair(&block_io);
            let id = match vs(v, "ID") {
                s if s.is_empty() => vs(v, "Container"),
                s => s,
            };
            ContainerStats {
                id,
                name: vs(v, "Name"),
                cpu_pct: parse_pct(&vs(v, "CPUPerc")),
                mem_pct: parse_pct(&vs(v, "MemPerc")),
                mem_used,
                mem_limit,
                net_rx,
                net_tx,
                block_read,
                block_write,
                pids: vs(v, "PIDs").trim().parse().ok(),
                mem_usage,
                net_io,
                block_io,
            }
        })
        .collect())
}

pub fn parse_images(text: &str) -> DResult<Vec<Image>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| {
            let size = vs(v, "Size");
            Image {
                id: vs(v, "ID"),
                repository: vs(v, "Repository"),
                tag: vs(v, "Tag"),
                digest: vs(v, "Digest"),
                created_at: vs(v, "CreatedAt"),
                created_since: vs(v, "CreatedSince"),
                size_bytes: parse_size(&size),
                size,
                containers: vs(v, "Containers"),
            }
        })
        .collect())
}

pub fn parse_df(text: &str) -> DResult<Vec<DfRow>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| {
            let size = vs(v, "Size");
            DfRow {
                kind: vs(v, "Type"),
                total: vi(v, "TotalCount").max(0) as u64,
                active: vi(v, "Active").max(0) as u64,
                size_bytes: size_prefix(&size),
                size,
                reclaimable: vs(v, "Reclaimable"),
            }
        })
        .collect())
}

pub fn parse_volumes(text: &str) -> DResult<Vec<Volume>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| Volume {
            name: vs(v, "Name"),
            driver: vs(v, "Driver"),
            scope: vs(v, "Scope"),
            mountpoint: vs(v, "Mountpoint"),
            labels: parse_labels(&vs(v, "Labels")),
        })
        .collect())
}

pub fn parse_networks(text: &str) -> DResult<Vec<Network>> {
    Ok(json_lines(text)?
        .iter()
        .map(|v| Network {
            id: vs(v, "ID"),
            name: vs(v, "Name"),
            driver: vs(v, "Driver"),
            scope: vs(v, "Scope"),
            internal: vb(v, "Internal"),
            ipv6: vb(v, "IPv6"),
            created_at: vs(v, "CreatedAt"),
        })
        .collect())
}

fn join_cmd(v: Option<&Value>) -> String {
    match v {
        Some(Value::Array(a)) => a.iter().map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())).collect::<Vec<_>>().join(" "),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

/// `docker inspect <id>` (a JSON array with one object).
pub fn parse_inspect(text: &str) -> DResult<ContainerDetail> {
    let all: Value = serde_json::from_str(text.trim()).map_err(|e| DockerError::Parse(e.to_string()))?;
    let v = match &all {
        Value::Array(a) => a.first().ok_or_else(|| DockerError::Parse("empty inspect result".into()))?,
        o @ Value::Object(_) => o,
        _ => return Err(DockerError::Parse("unexpected inspect result".into())),
    };
    let null = Value::Null;
    let state = v.get("State").unwrap_or(&null);
    let config = v.get("Config").unwrap_or(&null);
    let host = v.get("HostConfig").unwrap_or(&null);
    let restart = host.get("RestartPolicy").unwrap_or(&null);
    let netset = v.get("NetworkSettings").unwrap_or(&null);

    let env = match config.get("Env") {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(Value::as_str)
            .map(|e| match e.split_once('=') {
                Some((k, val)) => EnvVar { key: k.into(), value: val.into() },
                None => EnvVar { key: e.into(), value: String::new() },
            })
            .collect(),
        _ => vec![],
    };

    let mut ports = Vec::new();
    if let Some(Value::Object(m)) = netset.get("Ports") {
        for (cport, binds) in m {
            match binds {
                Value::Array(bs) if !bs.is_empty() => {
                    for b in bs {
                        ports.push(PortBinding {
                            container: cport.clone(),
                            host_ip: Some(vs(b, "HostIp")).filter(|s| !s.is_empty()),
                            host_port: Some(vs(b, "HostPort")).filter(|s| !s.is_empty()),
                        });
                    }
                }
                _ => ports.push(PortBinding { container: cport.clone(), host_ip: None, host_port: None }),
            }
        }
    }

    let mounts = match v.get("Mounts") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|m| MountInfo {
                kind: vs(m, "Type"),
                name: Some(vs(m, "Name")).filter(|s| !s.is_empty()),
                source: vs(m, "Source"),
                destination: vs(m, "Destination"),
                mode: vs(m, "Mode"),
                rw: vb(m, "RW"),
            })
            .collect(),
        _ => vec![],
    };

    let networks = match netset.get("Networks") {
        Some(Value::Object(m)) => m
            .iter()
            .map(|(name, n)| NetAttach {
                name: name.clone(),
                ip: vs(n, "IPAddress"),
                gateway: vs(n, "Gateway"),
                mac: vs(n, "MacAddress"),
                aliases: match n.get("Aliases") {
                    Some(Value::Array(a)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect(),
                    _ => vec![],
                },
            })
            .collect(),
        _ => vec![],
    };

    let entry = join_cmd(config.get("Entrypoint"));
    let cmd = join_cmd(config.get("Cmd"));
    Ok(ContainerDetail {
        id: vs(v, "Id"),
        name: vs(v, "Name").trim_start_matches('/').to_string(),
        image: vs(config, "Image"),
        created: vs(v, "Created"),
        status: vs(state, "Status"),
        started_at: vs(state, "StartedAt"),
        finished_at: vs(state, "FinishedAt"),
        exit_code: vi(state, "ExitCode"),
        health: state.get("Health").map(|h| vs(h, "Status")).filter(|s| !s.is_empty()),
        restart_policy: vs(restart, "Name"),
        restart_max: vi(restart, "MaximumRetryCount"),
        restart_count: vi(v, "RestartCount"),
        command: [entry, cmd].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" "),
        working_dir: vs(config, "WorkingDir"),
        user: vs(config, "User"),
        hostname: vs(config, "Hostname"),
        env,
        labels: str_map(config.get("Labels")),
        ports,
        mounts,
        networks,
    })
}

/// Turn a failed command's output into a message the user can act on.
pub fn friendly_error(code: Option<u32>, stdout: &str, stderr: &str) -> String {
    let t = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
    let l = t.to_lowercase();
    if l.contains("permission denied") && (l.contains("docker.sock") || l.contains("docker daemon")) {
        PERMISSION_HINT.to_string()
    } else if code == Some(127) && !l.contains("compose") {
        "Docker is not installed on this server (docker: command not found).".to_string()
    } else if l.contains("cannot connect to the docker daemon") || l.contains("is the docker daemon running") {
        "The Docker daemon is not running on this server.".to_string()
    } else if t.is_empty() {
        format!("docker exited with status {}", code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))
    } else {
        let mut s: String = t.chars().take(4000).collect();
        if s.len() < t.len() {
            s.push('…');
        }
        s
    }
}

/// Split complete lines out of `buf` (lossy UTF-8, `\r` stripped); keeps the tail.
fn take_lines(buf: &mut Vec<u8>) -> Vec<String> {
    let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else { return vec![] };
    let rest = buf.split_off(last_nl + 1);
    let done = std::mem::replace(buf, rest);
    done[..done.len() - 1]
        .split(|&b| b == b'\n')
        .map(|l| String::from_utf8_lossy(l.strip_suffix(b"\r").unwrap_or(l)).into_owned())
        .collect()
}

// ------------------------------------------------------------------ remote calls

struct Output {
    code: Option<u32>,
    out: Vec<u8>,
    err: Vec<u8>,
}

impl Output {
    fn ok(&self) -> bool {
        self.code == Some(0) || (self.code.is_none() && self.err.is_empty())
    }
    fn stdout(&self) -> String {
        String::from_utf8_lossy(&self.out).into_owned()
    }
    fn stderr(&self) -> String {
        String::from_utf8_lossy(&self.err).into_owned()
    }
}

async fn run(s: &SshSession, cmd: &str) -> DResult<Output> {
    let mut ch = s.open_exec(cmd).await?;
    let mut o = Output { code: None, out: Vec::new(), err: Vec::new() };
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } if o.out.len() < MAX_CAPTURE => o.out.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } if o.err.len() < MAX_CAPTURE => o.err.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => o.code = Some(exit_status),
            _ => {}
        }
    }
    Ok(o)
}

/// Run and return stdout, or a friendly error.
async fn run_ok(s: &SshSession, cmd: &str) -> DResult<String> {
    let o = run(s, cmd).await?;
    if o.ok() {
        Ok(o.stdout())
    } else {
        Err(DockerError::Command(friendly_error(o.code, &o.stdout(), &o.stderr())))
    }
}

/// Run with stderr merged into stdout, never failing on a non-zero exit (the
/// UI shows the output either way).
async fn run_output(s: &SshSession, cmd: &str, shown: String) -> DResult<CommandOutput> {
    let o = run(s, cmd).await?;
    let mut output = o.stdout();
    let err = o.stderr();
    if !err.is_empty() {
        output.push_str(&err);
    }
    Ok(CommandOutput { ok: o.ok(), code: o.code, command: shown, output })
}

/// `sh -c '<script>'`, so the script works whatever the user's login shell is.
fn sh_c(script: &str) -> String {
    format!("sh -c {}", sh_quote(script))
}

pub fn compose_script(project: &str, dir: Option<&str>, files: &[String], action: ComposeAction) -> DResult<(String, String)> {
    if !valid_project(project) {
        return Err(DockerError::Invalid("compose project", project.to_string()));
    }
    let mut args = format!("-p {}", sh_quote(project));
    if let Some(d) = dir.filter(|d| !d.is_empty()) {
        check_path(d)?;
        args += &format!(" --project-directory {}", sh_quote(d));
    }
    for f in files {
        check_path(f)?;
        args += &format!(" -f {}", sh_quote(f));
    }
    let shown = format!("docker compose {args} {}", action.args());
    let script = format!(
        "if docker compose version >/dev/null 2>&1; then dc='docker compose'; \
         elif command -v docker-compose >/dev/null 2>&1; then dc=docker-compose; \
         else echo 'Docker Compose is not installed (neither \"docker compose\" nor docker-compose was found).' >&2; exit 127; fi; \
         $dc {args} {} 2>&1",
        action.args()
    );
    Ok((sh_c(&script), shown))
}

impl SshSession {
    /// `docker version`: is Docker installed, usable by this user, and running?
    pub async fn docker_status(&self) -> DResult<DockerStatus> {
        let o = run(self, "docker version --format '{{json .}}'").await?;
        Ok(parse_status(o.code, &o.stdout(), &o.stderr()))
    }

    pub async fn docker_containers(&self) -> DResult<Vec<Container>> {
        parse_containers(&run_ok(self, "docker ps -a --no-trunc --format '{{json .}}'").await?)
    }

    pub async fn docker_stats(&self) -> DResult<Vec<ContainerStats>> {
        parse_stats(&run_ok(self, "docker stats --no-stream --no-trunc --format '{{json .}}'").await?)
    }

    pub async fn docker_action(&self, id: &str, action: ContainerAction) -> DResult<()> {
        check_container(id)?;
        run_ok(self, &format!("docker {} {}", action.verb(), sh_quote(id))).await.map(|_| ())
    }

    pub async fn docker_inspect(&self, id: &str) -> DResult<ContainerDetail> {
        check_container(id)?;
        parse_inspect(&run_ok(self, &format!("docker inspect --type container {}", sh_quote(id))).await?)
    }

    /// Last `tail` lines (stdout and stderr interleaved), with timestamps.
    pub async fn docker_logs(&self, id: &str, tail: u32) -> DResult<String> {
        check_container(id)?;
        let tail = tail.clamp(1, 10_000);
        let o = run(self, &format!("docker logs --timestamps --tail {tail} {} 2>&1", sh_quote(id))).await?;
        let text = o.stdout();
        if o.ok() {
            Ok(text)
        } else {
            Err(DockerError::Command(friendly_error(o.code, &text, "")))
        }
    }

    /// Follow new log lines until `stop` fires (or its sender is dropped) or
    /// `on_lines` returns false. One remote process tree for the duration;
    /// the wrapper kills `docker logs` as soon as the channel's stdin closes,
    /// and closes the channel if the container goes away.
    pub async fn docker_follow_logs<F>(&self, id: &str, mut stop: oneshot::Receiver<()>, mut on_lines: F) -> DResult<()>
    where
        F: FnMut(Vec<String>) -> bool + Send,
    {
        check_container(id)?;
        let script = format!("{{ docker logs -f --tail 0 --timestamps {} 2>&1; kill 0; }} & read _; kill 0", sh_quote(id));
        let mut ch = self.open_exec(&sh_c(&script)).await?;
        let mut buf = Vec::new();
        loop {
            tokio::select! {
                _ = &mut stop => break,
                msg = ch.wait() => match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        buf.extend_from_slice(&data);
                        let lines = take_lines(&mut buf);
                        if buf.len() > 1 << 20 {
                            // A single enormous line: flush it anyway.
                            buf.push(b'\n');
                        }
                        if !lines.is_empty() && !on_lines(lines) {
                            break;
                        }
                    }
                    Some(_) => {}
                    None => {
                        if !buf.is_empty() {
                            buf.push(b'\n');
                            on_lines(take_lines(&mut buf));
                        }
                        return Ok(());
                    }
                },
            }
        }
        let _ = ch.eof().await;
        let _ = ch.close().await;
        Ok(())
    }

    /// Stream the container's whole log to a local file (written to
    /// `<name>.nanotunnel-part`, renamed when complete). Returns bytes written.
    pub async fn docker_logs_download(&self, id: &str, local: &Path) -> DResult<u64> {
        check_container(id)?;
        let name = local.file_name().ok_or_else(|| DockerError::Invalid("local path", local.display().to_string()))?;
        let part = local.with_file_name(format!("{}.nanotunnel-part", name.to_string_lossy()));
        let mut ch = self.open_exec(&format!("docker logs --timestamps {} 2>&1", sh_quote(id))).await?;
        let mut file = tokio::fs::File::create(&part).await?;
        let (mut total, mut code, mut head) = (0u64, None, Vec::new());
        let res: DResult<()> = async {
            while let Some(msg) = ch.wait().await {
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        if head.len() < 4096 {
                            head.extend_from_slice(&data[..data.len().min(4096 - head.len())]);
                        }
                        file.write_all(&data).await?;
                        total += data.len() as u64;
                    }
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    _ => {}
                }
            }
            file.flush().await?;
            Ok(())
        }
        .await;
        drop(file);
        if let Err(e) = res {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(e);
        }
        if code.is_some_and(|c| c != 0) {
            let _ = tokio::fs::remove_file(&part).await;
            return Err(DockerError::Command(friendly_error(code, &String::from_utf8_lossy(&head), "")));
        }
        tokio::fs::rename(&part, local).await?;
        Ok(total)
    }

    pub async fn docker_images(&self) -> DResult<Vec<Image>> {
        parse_images(&run_ok(self, "docker images --format '{{json .}}'").await?)
    }

    /// `docker rmi` without -f: refuses images used by a container.
    pub async fn docker_image_remove(&self, image: &str) -> DResult<()> {
        if !valid_image_ref(image) {
            return Err(DockerError::Invalid("image", image.to_string()));
        }
        run_ok(self, &format!("docker rmi {}", sh_quote(image))).await.map(|_| ())
    }

    /// Dangling images only. Volumes are never pruned.
    pub async fn docker_image_prune(&self) -> DResult<CommandOutput> {
        run_output(self, "docker image prune -f", "docker image prune -f".into()).await
    }

    pub async fn docker_df(&self) -> DResult<Vec<DfRow>> {
        parse_df(&run_ok(self, "docker system df --format '{{json .}}'").await?)
    }

    pub async fn docker_volumes(&self) -> DResult<Vec<Volume>> {
        parse_volumes(&run_ok(self, "docker volume ls --format '{{json .}}'").await?)
    }

    pub async fn docker_networks(&self) -> DResult<Vec<Network>> {
        parse_networks(&run_ok(self, "docker network ls --no-trunc --format '{{json .}}'").await?)
    }

    pub async fn docker_compose(
        &self,
        project: &str,
        dir: Option<&str>,
        files: &[String],
        action: ComposeAction,
    ) -> DResult<CommandOutput> {
        let (cmd, shown) = compose_script(project, dir, files, action)?;
        run_output(self, &cmd, shown).await
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoting() {
        assert_eq!(sh_quote("abc"), "'abc'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn validation() {
        assert!(valid_container("3f4e8b1c2d"));
        assert!(valid_container("my_app-web.1"));
        assert!(!valid_container(""));
        assert!(!valid_container("-rf"));
        assert!(!valid_container("a b"));
        assert!(!valid_container("a;rm"));
        assert!(!valid_container("a$(x)"));
        assert!(!valid_container(&"a".repeat(129)));
        assert!(valid_image_ref("ghcr.io/org/app:1.2"));
        assert!(valid_image_ref("nginx@sha256:abcdef"));
        assert!(valid_image_ref("sha256:0123abcd"));
        assert!(!valid_image_ref("--force"));
        assert!(!valid_image_ref("a b"));
        assert!(!valid_image_ref("x'y"));
    }

    #[test]
    fn labels_with_commas() {
        let l = parse_labels(
            "com.docker.compose.project=shop,com.docker.compose.project.config_files=/srv/shop/docker-compose.yml,/srv/shop/override.yml,com.docker.compose.service=web,empty=",
        );
        assert_eq!(l["com.docker.compose.project"], "shop");
        assert_eq!(l["com.docker.compose.project.config_files"], "/srv/shop/docker-compose.yml,/srv/shop/override.yml");
        assert_eq!(l["com.docker.compose.service"], "web");
        assert_eq!(l["empty"], "");
        assert!(parse_labels("").is_empty());
        // value with '=' inside
        assert_eq!(parse_labels("a=b=c")["a"], "b=c");
    }

    #[test]
    fn sizes() {
        assert_eq!(parse_size("0B"), Some(0));
        assert_eq!(parse_size("1.5kB"), Some(1500));
        assert_eq!(parse_size("1.5KiB"), Some(1536));
        assert_eq!(parse_size("12.3MB"), Some(12_300_000));
        assert_eq!(parse_size("2GiB"), Some(2 << 30));
        assert_eq!(parse_size(" 7.6GiB "), Some(8_160_437_862));
        assert_eq!(parse_size("1e+03B"), Some(1000));
        assert_eq!(parse_size("--"), None);
        assert_eq!(parse_size("N/A"), None);
        assert_eq!(parse_size("12XB"), None);
        assert_eq!(parse_pair("1.5MiB / 7.6GiB"), (Some(1_572_864), Some(8_160_437_862)));
        assert_eq!(parse_pair("-- / --"), (None, None));
        assert_eq!(parse_pct("12.34%"), Some(12.34));
        assert_eq!(parse_pct("--"), None);
        assert_eq!(size_prefix("1.2GB (50%)"), Some(1_200_000_000));
    }

    #[test]
    fn status_states() {
        assert_eq!(parse_status(Some(127), "", "sh: 1: docker: not found\n"), DockerStatus::NotInstalled);
        assert_eq!(parse_status(Some(127), "", "bash: docker: command not found"), DockerStatus::NotInstalled);
        let client = r#"{"Client":{"Version":"24.0.7","ApiVersion":"1.43"},"Server":null}"#;
        match parse_status(
            Some(1),
            client,
            "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
        ) {
            DockerStatus::PermissionDenied { client_version, .. } => assert_eq!(client_version.as_deref(), Some("24.0.7")),
            s => panic!("{s:?}"),
        }
        match parse_status(Some(1), client, "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?") {
            DockerStatus::DaemonDown { client_version, .. } => assert_eq!(client_version.as_deref(), Some("24.0.7")),
            s => panic!("{s:?}"),
        }
        let ok = r#"{"Client":{"Version":"27.1.1"},"Server":{"Version":"27.1.1","ApiVersion":"1.46","Os":"linux","Arch":"amd64","Components":[]}}"#;
        assert_eq!(
            parse_status(Some(0), ok, ""),
            DockerStatus::Ready {
                client_version: "27.1.1".into(),
                server_version: "27.1.1".into(),
                api_version: "1.46".into(),
                os: "linux".into(),
                arch: "amd64".into()
            }
        );
        assert!(matches!(parse_status(Some(1), "", "weird failure"), DockerStatus::Error { .. }));
    }

    #[test]
    fn containers() {
        let text = concat!(
            r#"{"Command":"\"docker-entrypoint.sh postgres\"","CreatedAt":"2024-05-01 10:00:00 +0000 UTC","ID":"aaa111","Image":"postgres:16","Labels":"com.docker.compose.project=shop,com.docker.compose.project.working_dir=/srv/shop,com.docker.compose.project.config_files=/srv/shop/compose.yml,com.docker.compose.service=db","LocalVolumes":"1","Mounts":"shop_pg","Names":"shop-db-1","Networks":"shop_default","Ports":"5432/tcp","RunningFor":"2 days ago","Size":"0B","State":"running","Status":"Up 2 days (healthy)"}"#,
            "\n",
            "WARNING: some junk line\n",
            r#"{"ID":"bbb222","Image":"alpine","Labels":"","Names":"lonely,alias","State":"","Status":"Exited (0) 3 hours ago","Ports":"","Size":12}"#,
            "\n\n",
            r#"{"ID":"ccc333","Image":"redis","Names":"r","State":"","Status":"Up 1 minute (Paused)"}"#,
            "\n"
        );
        let c = parse_containers(text).unwrap();
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].project.as_deref(), Some("shop"));
        assert_eq!(c[0].service.as_deref(), Some("db"));
        assert_eq!(c[0].working_dir.as_deref(), Some("/srv/shop"));
        assert_eq!(c[0].config_files, vec!["/srv/shop/compose.yml".to_string()]);
        assert_eq!(c[0].command, "docker-entrypoint.sh postgres");
        assert_eq!(c[0].state, "running");
        assert_eq!(c[1].name, "lonely");
        assert_eq!(c[1].state, "exited");
        assert!(c[1].project.is_none());
        assert_eq!(c[2].state, "paused");
        assert!(parse_containers("{broken").is_err());
        assert!(parse_containers("").unwrap().is_empty());
    }

    #[test]
    fn stats() {
        let text = concat!(
            r#"{"BlockIO":"12.3MB / 4.1kB","CPUPerc":"153.25%","Container":"aaa111","ID":"aaa111","MemPerc":"3.42%","MemUsage":"265.4MiB / 7.6GiB","Name":"shop-db-1","NetIO":"1.2kB / 0B","PIDs":"14"}"#,
            "\n",
            r#"{"BlockIO":"--","CPUPerc":"--","Container":"bbb222","ID":"","MemPerc":"--","MemUsage":"-- / --","Name":"--","NetIO":"--","PIDs":"--"}"#,
            "\n"
        );
        let s = parse_stats(text).unwrap();
        assert_eq!(s[0].cpu_pct, Some(153.25));
        assert_eq!(s[0].mem_used, Some(278_292_070));
        assert_eq!(s[0].net_rx, Some(1200));
        assert_eq!(s[0].net_tx, Some(0));
        assert_eq!(s[0].block_write, Some(4100));
        assert_eq!(s[0].pids, Some(14));
        assert_eq!(s[1].id, "bbb222");
        assert_eq!(s[1].cpu_pct, None);
        assert_eq!(s[1].mem_limit, None);
        assert_eq!(s[1].pids, None);
    }

    #[test]
    fn images_df_volumes_networks() {
        let i = parse_images(r#"{"Containers":"N/A","CreatedAt":"2024-01-01 00:00:00 +0000 UTC","CreatedSince":"5 months ago","Digest":"<none>","ID":"sha256:abc","Repository":"<none>","SharedSize":"N/A","Size":"187MB","Tag":"<none>","UniqueSize":"N/A","VirtualSize":"187.1MB"}"#).unwrap();
        assert_eq!(i[0].repository, "<none>");
        assert_eq!(i[0].size_bytes, Some(187_000_000));
        let d = parse_df(concat!(
            r#"{"Active":"2","Reclaimable":"1.2GB (50%)","Size":"2.4GB","TotalCount":"7","Type":"Images"}"#,
            "\n",
            r#"{"Active":0,"Reclaimable":"0B","Size":"0B","TotalCount":0,"Type":"Build Cache"}"#
        ))
        .unwrap();
        assert_eq!(d[0].total, 7);
        assert_eq!(d[0].active, 2);
        assert_eq!(d[0].size_bytes, Some(2_400_000_000));
        assert_eq!(d[1].kind, "Build Cache");
        let v = parse_volumes(r#"{"Driver":"local","Labels":"com.docker.compose.project=shop","Links":"N/A","Mountpoint":"/var/lib/docker/volumes/shop_pg/_data","Name":"shop_pg","Scope":"local","Size":"N/A"}"#).unwrap();
        assert_eq!(v[0].labels["com.docker.compose.project"], "shop");
        let n = parse_networks(r#"{"CreatedAt":"2024","Driver":"bridge","ID":"abcdef","IPv6":"false","Internal":"true","Labels":"","Name":"bridge","Scope":"local"}"#).unwrap();
        assert!(n[0].internal);
        assert!(!n[0].ipv6);
    }

    #[test]
    fn inspect() {
        let text = r#"[{
          "Id": "aaa111", "Name": "/shop-db-1", "Created": "2024-05-01T10:00:00Z", "RestartCount": 2,
          "State": {"Status": "running", "Running": true, "ExitCode": 0, "StartedAt": "2024-05-01T10:00:01Z", "FinishedAt": "0001-01-01T00:00:00Z", "Health": {"Status": "healthy"}},
          "Config": {"Image": "postgres:16", "Env": ["POSTGRES_PASSWORD=s3cr=t", "PATH=/usr/bin", "EMPTY"], "Labels": {"a": "1"}, "Cmd": ["postgres"], "Entrypoint": ["docker-entrypoint.sh"], "WorkingDir": "", "User": "", "Hostname": "aaa111"},
          "HostConfig": {"RestartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0}},
          "Mounts": [{"Type": "volume", "Name": "shop_pg", "Source": "/var/lib/docker/volumes/shop_pg/_data", "Destination": "/var/lib/postgresql/data", "Mode": "z", "RW": true}],
          "NetworkSettings": {"Ports": {"5432/tcp": [{"HostIp": "0.0.0.0", "HostPort": "5432"}, {"HostIp": "::", "HostPort": "5432"}], "9999/udp": null},
            "Networks": {"shop_default": {"IPAddress": "172.18.0.2", "Gateway": "172.18.0.1", "MacAddress": "02:42", "Aliases": ["db"]}}}
        }]"#;
        let d = parse_inspect(text).unwrap();
        assert_eq!(d.name, "shop-db-1");
        assert_eq!(d.health.as_deref(), Some("healthy"));
        assert_eq!(d.restart_policy, "unless-stopped");
        assert_eq!(d.restart_count, 2);
        assert_eq!(d.env[0], EnvVar { key: "POSTGRES_PASSWORD".into(), value: "s3cr=t".into() });
        assert_eq!(d.env[2].value, "");
        assert_eq!(d.command, "docker-entrypoint.sh postgres");
        assert_eq!(d.ports.len(), 3);
        assert!(d.ports.iter().any(|p| p.container == "9999/udp" && p.host_port.is_none()));
        assert_eq!(d.mounts[0].name.as_deref(), Some("shop_pg"));
        assert_eq!(d.networks[0].aliases, vec!["db".to_string()]);
        assert!(parse_inspect("[]").is_err());
        // Minimal object with nulls everywhere still parses.
        let m = parse_inspect(r#"[{"Id":"x","State":null,"Config":{"Env":null,"Labels":null},"NetworkSettings":{"Ports":{}}}]"#).unwrap();
        assert!(m.env.is_empty() && m.ports.is_empty());
    }

    #[test]
    fn lines_split() {
        let mut b = b"one\r\ntwo\npart".to_vec();
        assert_eq!(take_lines(&mut b), vec!["one", "two"]);
        assert_eq!(b, b"part");
        assert!(take_lines(&mut b).is_empty());
        b.extend_from_slice(b"ial\n");
        assert_eq!(take_lines(&mut b), vec!["partial"]);
        assert!(b.is_empty());
    }

    #[test]
    fn compose_cmd() {
        let (cmd, shown) =
            compose_script("shop", Some("/srv/my shop"), &["/srv/my shop/compose.yml".into()], ComposeAction::Up).unwrap();
        assert!(cmd.starts_with("sh -c '"));
        assert!(cmd.contains("docker-compose"));
        assert_eq!(shown, "docker compose -p 'shop' --project-directory '/srv/my shop' -f '/srv/my shop/compose.yml' up -d");
        assert!(compose_script("bad name", None, &[], ComposeAction::Down).is_err());
        assert!(compose_script("ok", Some("/a\nb"), &[], ComposeAction::Down).is_err());
        let (_, s) = compose_script("ok", None, &[], ComposeAction::Pull).unwrap();
        assert_eq!(s, "docker compose -p 'ok' pull");
    }

    #[test]
    fn friendly() {
        assert_eq!(
            friendly_error(Some(1), "", "Got permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock"),
            PERMISSION_HINT
        );
        assert!(friendly_error(Some(1), "", "Error: No such container: x").contains("No such container"));
        assert!(friendly_error(Some(3), "", "").contains('3'));
    }
}
