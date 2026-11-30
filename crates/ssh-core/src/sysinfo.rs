//! Infra details: OS / hardware inventory, listening sockets, interfaces,
//! processes and systemd services.
//!
//! Server-load budget: the inventory is SFTP reads only (no process on the
//! server, except a single `uname -m` when the architecture cannot be
//! inferred). Interfaces, processes and services are one `exec` each, run
//! only when the user opens the view or presses a button.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr};

use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use serde::Serialize;

use crate::{Error, Result, SshSession};

// ------------------------------------------------------------------ types

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsRelease {
    pub pretty_name: Option<String>,
    pub name: Option<String>,
    pub id: Option<String>,
    pub id_like: Option<String>,
    pub version_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    pub model: Option<String>,
    pub sockets: u32,
    pub cores: u32,
    pub threads: u32,
    pub mhz: Option<f64>,
    /// "VT-x" / "AMD-V" when the CPU offers hardware virtualization.
    pub virt_ext: Option<String>,
    /// The `hypervisor` flag: this kernel runs inside a VM.
    pub hypervisor_flag: bool,
    /// Architecture guessed from the flags/fields (x86_64, aarch64, …).
    pub arch_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Virtualization {
    /// "container", "vm", "none" or "unknown".
    pub kind: String,
    /// e.g. "docker", "lxc", "KVM", "VMware".
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct ListenSocket {
    pub proto: String,
    pub address: String,
    pub port: u16,
    pub uid: u32,
    pub user: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SysInventory {
    pub os: OsRelease,
    pub kernel: Option<String>,
    pub kernel_version: Option<String>,
    pub hostname: Option<String>,
    pub uptime_secs: Option<f64>,
    pub arch: Option<String>,
    pub cpu: Option<CpuInfo>,
    pub mem_total_kb: Option<u64>,
    pub swap_total_kb: Option<u64>,
    pub vendor: Option<String>,
    pub product: Option<String>,
    pub bios_version: Option<String>,
    pub virtualization: Option<Virtualization>,
    pub timezone: Option<String>,
    pub listening: Vec<ListenSocket>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IfAddr {
    /// "inet" or "inet6".
    pub family: String,
    pub address: String,
    pub prefix: Option<u8>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Interface {
    pub name: String,
    pub state: Option<String>,
    pub mac: Option<String>,
    pub mtu: Option<u32>,
    pub addrs: Vec<IfAddr>,
}

/// Raw output of the interface probe; `ip -j` JSON is decoded by the caller
/// (ssh-core has no JSON dependency), the text formats are parsed here.
#[derive(Debug, Clone)]
pub enum InterfacesRaw {
    Json(String),
    Parsed(Vec<Interface>),
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub pid: u32,
    pub ppid: Option<u32>,
    pub user: String,
    pub cpu: Option<f32>,
    pub mem: Option<f32>,
    pub rss_kb: Option<u64>,
    pub vsz_kb: Option<u64>,
    pub elapsed_secs: Option<u64>,
    pub stat: String,
    pub comm: String,
    pub args: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessList {
    /// false on busybox: no CPU%/MEM%/RSS, not sorted by CPU.
    pub full: bool,
    pub processes: Vec<Process>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KillResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceUnit {
    pub unit: String,
    pub load: String,
    pub active: String,
    pub sub: String,
    pub description: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceList {
    pub available: bool,
    /// Why the list is empty / unavailable (e.g. "System has not been booted with systemd").
    pub message: Option<String>,
    pub units: Vec<ServiceUnit>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub code: Option<u32>,
    pub output: String,
}

// ------------------------------------------------------------------ helpers

/// Single-quote a value for a POSIX shell.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Run through `sh -c` so the user's login shell (fish, csh…) doesn't matter.
fn sh(script: &str) -> String {
    format!("sh -c {}", sh_quote(script))
}

fn other(msg: impl Into<String>) -> Error {
    Error::Io(std::io::Error::other(msg.into()))
}

pub fn valid_pid(pid: &str) -> Option<u32> {
    if pid.is_empty() || pid.len() > 10 || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    pid.parse::<u32>().ok().filter(|&p| p > 0)
}

pub fn valid_unit(unit: &str) -> bool {
    !unit.is_empty()
        && unit.len() <= 256
        && !unit.starts_with('-')
        && unit.bytes().all(|b| b.is_ascii_alphanumeric() || b"@._:\\-".contains(&b))
}

async fn rd(sftp: &SftpSession, path: &str) -> Option<String> {
    let b = sftp.read(path).await.ok()?;
    Some(String::from_utf8_lossy(&b).into_owned())
}

async fn rd_trim(sftp: &SftpSession, path: &str) -> Option<String> {
    rd(sftp, path).await.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

async fn exists(sftp: &SftpSession, path: &str) -> bool {
    sftp.metadata(path).await.is_ok()
}

// ------------------------------------------------------------------ parsers

fn unquote(v: &str) -> String {
    let v = v.trim();
    let inner = if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
        &v[1..v.len() - 1]
    } else {
        v
    };
    let mut out = String::with_capacity(inner.len());
    let mut it = inner.chars();
    while let Some(c) = it.next() {
        if c == '\\' {
            if let Some(n) = it.next() {
                out.push(n);
            }
        } else {
            out.push(c);
        }
    }
    out
}

pub fn parse_os_release(s: &str) -> OsRelease {
    let mut o = OsRelease::default();
    for line in s.lines() {
        let line = line.trim();
        if line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = Some(unquote(v)).filter(|v| !v.is_empty());
        match k.trim() {
            "PRETTY_NAME" => o.pretty_name = v,
            "NAME" => o.name = v,
            "ID" => o.id = v.map(|s| s.to_lowercase()),
            "ID_LIKE" => o.id_like = v.map(|s| s.to_lowercase()),
            "VERSION_ID" => o.version_id = v,
            _ => {}
        }
    }
    o
}

pub fn parse_cpuinfo(s: &str) -> CpuInfo {
    let mut threads = 0u32;
    let mut model: Option<String> = None;
    let mut hw: Option<String> = None;
    let mut phys: BTreeSet<String> = BTreeSet::new();
    let mut cores: HashSet<(String, String)> = HashSet::new();
    let mut cpu_cores_field: Option<u32> = None;
    let mut mhz: Option<f64> = None;
    let mut flags: Option<String> = None;
    let mut cur_phys = String::from("0");
    let mut arm_arch: Option<String> = None;
    let mut isa: Option<String> = None;
    let mut power = false;
    for line in s.lines() {
        let Some((k, v)) = line.split_once(':') else { continue };
        let (k, v) = (k.trim(), v.trim());
        match k {
            "processor" => {
                // x86/arm: "processor : 0"; old ARM: "Processor : ARMv7 ..." (capital P, a model).
                if v.parse::<u32>().is_ok() {
                    threads += 1;
                    cur_phys = "0".into();
                }
            }
            "Processor" if v.parse::<u32>().is_err() && hw.is_none() => hw = Some(v.to_string()),
            "model name" | "Model" | "cpu model" if model.is_none() && !v.is_empty() => model = Some(v.to_string()),
            "Hardware" if hw.is_none() => hw = Some(v.to_string()),
            "physical id" => {
                cur_phys = v.to_string();
                phys.insert(v.to_string());
            }
            "core id" => {
                cores.insert((cur_phys.clone(), v.to_string()));
            }
            "cpu cores" => cpu_cores_field = v.parse().ok(),
            "cpu MHz" | "clock" => {
                if let Ok(m) = v.trim_end_matches("MHz").trim().parse::<f64>() {
                    mhz = Some(mhz.map_or(m, |x: f64| x.max(m)));
                }
            }
            "flags" | "Features" if flags.is_none() => flags = Some(v.to_string()),
            "CPU architecture" if arm_arch.is_none() => arm_arch = Some(v.to_string()),
            "isa" if isa.is_none() => isa = Some(v.to_string()),
            "cpu" if v.contains("POWER") => {
                power = true;
                if model.is_none() {
                    model = Some(v.to_string());
                }
            }
            _ => {}
        }
    }
    let sockets = phys.len().max(1) as u32;
    let core_count = if !cores.is_empty() {
        cores.len() as u32
    } else if let Some(c) = cpu_cores_field {
        c * sockets
    } else {
        threads
    };
    let fl: HashSet<&str> = flags.as_deref().unwrap_or("").split_whitespace().collect();
    let virt_ext = if fl.contains("vmx") {
        Some("VT-x".to_string())
    } else if fl.contains("svm") {
        Some("AMD-V".to_string())
    } else {
        None
    };
    let x86 = fl.contains("fpu") && (fl.contains("tsc") || fl.contains("cx8"));
    let arch_hint = if x86 {
        Some(if fl.contains("lm") { "x86_64" } else { "i686" }.to_string())
    } else if let Some(a) = &arm_arch {
        Some(match a.as_str() {
            "8" | "AArch64" => "aarch64".to_string(),
            "7" => "armv7l".to_string(),
            "6" => "armv6l".to_string(),
            other => format!("arm{other}"),
        })
    } else if let Some(i) = &isa {
        if i.starts_with("rv64") {
            Some("riscv64".into())
        } else if i.starts_with("rv32") {
            Some("riscv32".into())
        } else {
            None
        }
    } else if power {
        Some("ppc64le".into())
    } else {
        None
    };
    CpuInfo {
        model: model.or(hw),
        sockets,
        cores: core_count.max(if threads > 0 { 1 } else { 0 }),
        threads,
        mhz,
        virt_ext,
        hypervisor_flag: fl.contains("hypervisor"),
        arch_hint,
    }
}

/// Returns (MemTotal, SwapTotal) in kB.
pub fn parse_meminfo_totals(s: &str) -> (Option<u64>, Option<u64>) {
    let get = |key: &str| {
        s.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            (k.trim() == key).then(|| v.split_whitespace().next()?.parse().ok()).flatten()
        })
    };
    (get("MemTotal"), get("SwapTotal"))
}

/// Architecture from a kernel release such as `6.5.6-300.fc39.x86_64`.
pub fn arch_from_release(rel: &str) -> Option<String> {
    const ARCHES: [&str; 10] = ["x86_64", "aarch64", "arm64", "armv7l", "i686", "i386", "ppc64le", "s390x", "riscv64", "amd64"];
    let lower = rel.to_lowercase();
    ARCHES.iter().find(|a| lower.ends_with(&format!(".{a}")) || lower.ends_with(&format!("-{a}"))).map(|a| {
        match *a {
            "amd64" => "x86_64",
            "arm64" => "aarch64",
            x => x,
        }
        .to_string()
    })
}

/// Timezone name from the `/etc/localtime` symlink target.
pub fn tz_from_link(target: &str) -> Option<String> {
    let i = target.find("zoneinfo/")?;
    let tz = &target[i + "zoneinfo/".len()..];
    let tz = tz.strip_prefix("posix/").or_else(|| tz.strip_prefix("right/")).unwrap_or(tz);
    (!tz.is_empty()).then(|| tz.to_string())
}

/// Container runtime named by `/proc/1/cgroup`.
pub fn container_from_cgroup(s: &str) -> Option<&'static str> {
    // cgroup v2 in a private namespace shows only "0::/", which says nothing.
    let l = s.to_lowercase();
    if l.contains("kubepods") {
        Some("kubernetes")
    } else if l.contains("docker") {
        Some("docker")
    } else if l.contains("libpod") {
        Some("podman")
    } else if l.contains("containerd") {
        Some("containerd")
    } else if l.contains("/lxc") || l.contains("lxc.payload") {
        Some("lxc")
    } else {
        None
    }
}

/// Hypervisor named by DMI vendor/product strings.
pub fn hypervisor_from_dmi(vendor: &str, product: &str) -> Option<&'static str> {
    let s = format!("{vendor} {product}").to_lowercase();
    let table: [(&str, &str); 14] = [
        ("vmware", "VMware"),
        ("virtualbox", "VirtualBox"),
        ("innotek", "VirtualBox"),
        ("qemu", "QEMU"),
        ("kvm", "KVM"),
        ("xen", "Xen"),
        ("amazon ec2", "Amazon EC2"),
        ("google compute engine", "Google Compute Engine"),
        ("digitalocean", "DigitalOcean"),
        ("hetzner", "Hetzner Cloud"),
        ("openstack", "OpenStack"),
        ("parallels", "Parallels"),
        ("bochs", "Bochs"),
        ("bhyve", "bhyve"),
    ];
    if let Some((_, n)) = table.iter().find(|(k, _)| s.contains(k)) {
        return Some(n);
    }
    if s.contains("microsoft") && s.contains("virtual") {
        return Some("Hyper-V");
    }
    None
}

fn decode_v4(hex: &str) -> Option<String> {
    let n = u32::from_str_radix(hex, 16).ok()?;
    // Stored in host byte order (little-endian on every common server CPU).
    Some(Ipv4Addr::from(n.swap_bytes()).to_string())
}

fn decode_v6(hex: &str) -> Option<String> {
    if hex.len() != 32 {
        return None;
    }
    let mut bytes = [0u8; 16];
    for w in 0..4 {
        let word = u32::from_str_radix(&hex[w * 8..w * 8 + 8], 16).ok()?;
        bytes[w * 4..w * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    let a = Ipv6Addr::from(bytes);
    Some(match a.to_ipv4_mapped() {
        Some(v4) => v4.to_string(),
        None => a.to_string(),
    })
}

/// Listening sockets from one `/proc/net/{tcp,tcp6,udp,udp6}` file.
/// TCP: state 0A (LISTEN). UDP: state 07 with no remote peer (bound).
pub fn parse_proc_net(s: &str, proto: &str) -> Vec<ListenSocket> {
    let tcp = proto.starts_with("tcp");
    let v6 = proto.ends_with('6');
    let mut out = Vec::new();
    for line in s.lines().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 8 {
            continue;
        }
        let (local, remote, st) = (f[1], f[2], f[3]);
        let ok = if tcp { st == "0A" } else { st == "07" && remote.ends_with(":0000") };
        if !ok {
            continue;
        }
        let Some((addr, port)) = local.split_once(':') else { continue };
        let Ok(port) = u16::from_str_radix(port, 16) else { continue };
        let addr = if v6 { decode_v6(addr) } else { decode_v4(addr) };
        let Some(address) = addr else { continue };
        let uid = f[7].parse().unwrap_or(0);
        out.push(ListenSocket { proto: proto.to_string(), address, port, uid, user: None });
    }
    out
}

/// `ip -o addr` lines: `2: eth0    inet 172.17.0.2/16 brd ... scope global eth0\       valid_lft ...`
pub fn parse_ip_oneline(s: &str) -> Vec<Interface> {
    let mut list: Vec<Interface> = Vec::new();
    for line in s.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 4 {
            continue;
        }
        let name = f[1].trim_end_matches(':');
        let name = name.split('@').next().unwrap_or(name).to_string();
        let family = f[2];
        if family != "inet" && family != "inet6" {
            continue;
        }
        let (address, prefix) = match f[3].split_once('/') {
            Some((a, p)) => (a.to_string(), p.parse().ok()),
            None => (f[3].to_string(), None),
        };
        let addr = IfAddr { family: family.to_string(), address, prefix };
        match list.iter_mut().find(|i| i.name == name) {
            Some(i) => i.addrs.push(addr),
            None => list.push(Interface { name, addrs: vec![addr], ..Default::default() }),
        }
    }
    list
}

/// `hostname -I`: space-separated addresses, no interface names.
pub fn parse_hostname_i(s: &str) -> Vec<Interface> {
    let addrs: Vec<IfAddr> = s
        .split_whitespace()
        .map(|a| IfAddr { family: if a.contains(':') { "inet6" } else { "inet" }.into(), address: a.to_string(), prefix: None })
        .collect();
    if addrs.is_empty() {
        return vec![];
    }
    vec![Interface { name: "(all)".into(), addrs, ..Default::default() }]
}

/// Busybox VSZ may be "1236", "12m" or "1.2g".
fn parse_size_kb(s: &str) -> Option<u64> {
    let s = s.trim();
    let (num, mul) = match s.chars().last()? {
        'k' | 'K' => (&s[..s.len() - 1], 1.0),
        'm' | 'M' => (&s[..s.len() - 1], 1024.0),
        'g' | 'G' => (&s[..s.len() - 1], 1024.0 * 1024.0),
        _ => (s, 1.0),
    };
    num.parse::<f64>().ok().map(|n| (n * mul) as u64)
}

/// Byte offset of the `n`-th (0-based) whitespace-separated token.
fn token_start(line: &str, n: usize) -> Option<usize> {
    let mut count = 0;
    let mut in_tok = false;
    for (i, c) in line.char_indices() {
        if c.is_whitespace() {
            in_tok = false;
        } else if !in_tok {
            if count == n {
                return Some(i);
            }
            count += 1;
            in_tok = true;
        }
    }
    None
}

/// Splits the trailing "COMM ARGS" part of a ps line. `args_col` is the
/// column of the last header (args, left aligned). If the line is aligned
/// with the header there, that is exact (comm may contain spaces);
/// otherwise fall back to "first token = comm".
fn split_comm_args(line: &str, rest_start: usize, args_col: Option<usize>) -> (String, String) {
    let rest = &line[rest_start..];
    if let Some(c) = args_col {
        if c > rest_start && c < line.len() && line.is_char_boundary(c) {
            let before = line[..c].chars().last();
            let at = line[c..].chars().next();
            if before.is_some_and(char::is_whitespace) && at.is_some_and(|ch| !ch.is_whitespace()) {
                let comm = line[rest_start..c].trim();
                if !comm.is_empty() {
                    return (comm.to_string(), line[c..].trim_end().to_string());
                }
            }
        }
    }
    match rest.trim_start().split_once(char::is_whitespace) {
        Some((c, a)) => (c.to_string(), a.trim().to_string()),
        None => (rest.trim().to_string(), rest.trim().to_string()),
    }
}

/// GNU: `ps -eo pid,ppid,user:32,pcpu,pmem,rss,etimes,stat,comm,args`.
pub fn parse_ps_gnu(s: &str) -> Vec<Process> {
    let mut lines = s.lines();
    let Some(header) = lines.find(|l| l.trim_start().starts_with("PID")) else { return vec![] };
    let args_col = header.rfind("COMMAND").or_else(|| header.rfind("CMD"));
    let mut out = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 9 {
            continue;
        }
        let Ok(pid) = f[0].parse() else { continue };
        let Some(rest_start) = token_start(line, 8) else { continue };
        let (comm, args) = split_comm_args(line, rest_start, args_col);
        out.push(Process {
            pid,
            ppid: f[1].parse().ok(),
            user: f[2].to_string(),
            cpu: f[3].parse().ok(),
            mem: f[4].parse().ok(),
            rss_kb: f[5].parse().ok(),
            vsz_kb: None,
            elapsed_secs: f[6].parse().ok(),
            stat: f[7].to_string(),
            args: if args.is_empty() { comm.clone() } else { args },
            comm,
        });
    }
    out
}

/// Busybox: `ps -o pid,user,vsz,stat,comm,args` (or plain `ps`:
/// `PID USER TIME COMMAND` / `PID USER VSZ STAT COMMAND`).
pub fn parse_ps_busybox(s: &str) -> Vec<Process> {
    let mut lines = s.lines();
    let Some(header) = lines.find(|l| l.trim_start().starts_with("PID")) else { return vec![] };
    let cols: Vec<&str> = header.split_whitespace().collect();
    let idx = |n: &str| cols.iter().position(|c| *c == n);
    let (iu, iv, is) = (idx("USER"), idx("VSZ"), idx("STAT"));
    // Fixed columns are all but the trailing COMMAND/COMMAND pair.
    let n_cmd = cols.iter().filter(|c| **c == "COMMAND" || **c == "CMD" || **c == "COMM" || **c == "ARGS").count();
    let fixed = cols.len().saturating_sub(n_cmd);
    let args_col = if n_cmd >= 2 { header.rfind("COMMAND") } else { None };
    let mut out = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() <= fixed {
            continue;
        }
        let Ok(pid) = f[0].parse() else { continue };
        let Some(rest_start) = token_start(line, fixed) else { continue };
        let (comm, args) = if n_cmd >= 2 {
            split_comm_args(line, rest_start, args_col)
        } else {
            let a = line[rest_start..].trim().to_string();
            let c = a.split_whitespace().next().unwrap_or("").rsplit('/').next().unwrap_or("").to_string();
            (c, a)
        };
        out.push(Process {
            pid,
            user: iu.and_then(|i| f.get(i)).unwrap_or(&"").to_string(),
            vsz_kb: iv.and_then(|i| f.get(i)).and_then(|v| parse_size_kb(v)),
            stat: is.and_then(|i| f.get(i)).unwrap_or(&"").to_string(),
            args: if args.is_empty() { comm.clone() } else { args },
            comm,
            ..Default::default()
        });
    }
    out
}

/// `systemctl list-units --type=service --all --no-pager --no-legend --plain`.
pub fn parse_systemctl_units(s: &str) -> Vec<ServiceUnit> {
    let mut out = Vec::new();
    for line in s.lines() {
        // Older systemd prints a "●" marker for failed/not-found units even with --plain.
        let line = line.trim_start_matches(|c: char| c.is_whitespace() || c == '●' || c == '*' || c == '×');
        let mut it = line.split_whitespace();
        let (Some(unit), Some(load), Some(active), Some(sub)) = (it.next(), it.next(), it.next(), it.next()) else {
            continue;
        };
        if !unit.contains('.') {
            continue;
        }
        let description = it.collect::<Vec<_>>().join(" ");
        out.push(ServiceUnit {
            unit: unit.to_string(),
            load: load.to_string(),
            active: active.to_string(),
            sub: sub.to_string(),
            description,
        });
    }
    out
}

// ------------------------------------------------------------------ session

struct ExecOut {
    code: Option<u32>,
    stdout: String,
    stderr: String,
}

const MAX_OUT: usize = 4 << 20;

impl SshSession {
    /// Like `exec_capture`, but also keeps stderr (for user-facing messages).
    async fn sysinfo_exec(&self, cmd: &str) -> Result<ExecOut> {
        let mut ch = self.open_exec(cmd).await?;
        let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } if out.len() < MAX_OUT => out.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } if err.len() < 64 * 1024 => err.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                _ => {}
            }
        }
        Ok(ExecOut {
            code,
            stdout: String::from_utf8_lossy(&out).into_owned(),
            stderr: String::from_utf8_lossy(&err).trim().to_string(),
        })
    }

    /// OS / hardware / network inventory. SFTP reads only (run concurrently,
    /// each one optional), plus `uname -m` if the architecture is unknown.
    pub async fn sysinfo_inventory(&self) -> Result<SysInventory> {
        let sftp = self.sftp().await?;
        let s = &*sftp;
        let (os, version, hostname, osrelease, uptime, cpuinfo, meminfo) = tokio::join!(
            rd(s, "/etc/os-release"),
            rd_trim(s, "/proc/version"),
            rd_trim(s, "/proc/sys/kernel/hostname"),
            rd_trim(s, "/proc/sys/kernel/osrelease"),
            rd(s, "/proc/uptime"),
            rd(s, "/proc/cpuinfo"),
            rd(s, "/proc/meminfo"),
        );
        let (vendor, product, bios, hyp_type, dockerenv, containerenv, cgroup, sd_container) = tokio::join!(
            rd_trim(s, "/sys/class/dmi/id/sys_vendor"),
            rd_trim(s, "/sys/class/dmi/id/product_name"),
            rd_trim(s, "/sys/class/dmi/id/bios_version"),
            rd_trim(s, "/sys/hypervisor/type"),
            exists(s, "/.dockerenv"),
            exists(s, "/run/.containerenv"),
            rd(s, "/proc/1/cgroup"),
            rd_trim(s, "/run/systemd/container"),
        );
        let (tz_file, tz_link, tcp, tcp6, udp, udp6) = tokio::join!(
            rd_trim(s, "/etc/timezone"),
            s.read_link("/etc/localtime"),
            rd(s, "/proc/net/tcp"),
            rd(s, "/proc/net/tcp6"),
            rd(s, "/proc/net/udp"),
            rd(s, "/proc/net/udp6"),
        );

        let os = match os {
            Some(t) => parse_os_release(&t),
            None => rd(s, "/usr/lib/os-release").await.map(|t| parse_os_release(&t)).unwrap_or_default(),
        };
        let cpu = cpuinfo.as_deref().map(parse_cpuinfo).filter(|c| c.threads > 0 || c.model.is_some());
        let (mem_total_kb, swap_total_kb) = meminfo.as_deref().map(parse_meminfo_totals).unwrap_or((None, None));
        let uptime_secs = uptime.and_then(|u| u.split_whitespace().next()?.parse().ok());

        let mut arch = osrelease.as_deref().and_then(arch_from_release).or_else(|| cpu.as_ref().and_then(|c| c.arch_hint.clone()));
        if arch.is_none() {
            if let Ok(o) = self.sysinfo_exec("uname -m").await {
                arch = Some(o.stdout.trim().to_string()).filter(|a| !a.is_empty());
            }
        }

        // Containers first: they share the host's kernel, cpu flags and DMI.
        let container = if dockerenv {
            Some("docker".to_string())
        } else if containerenv {
            Some("podman".to_string())
        } else if let Some(c) = sd_container.clone() {
            Some(c)
        } else {
            cgroup.as_deref().and_then(container_from_cgroup).map(str::to_string)
        };
        let virtualization = if let Some(c) = container {
            Some(Virtualization { kind: "container".into(), name: Some(c) })
        } else if let Some(h) = hypervisor_from_dmi(vendor.as_deref().unwrap_or(""), product.as_deref().unwrap_or("")) {
            Some(Virtualization { kind: "vm".into(), name: Some(h.into()) })
        } else if let Some(t) = hyp_type {
            Some(Virtualization { kind: "vm".into(), name: Some(if t == "xen" { "Xen".into() } else { t }) })
        } else if cpu.as_ref().is_some_and(|c| c.hypervisor_flag) {
            Some(Virtualization { kind: "vm".into(), name: None })
        } else if cpu.is_some() {
            Some(Virtualization { kind: "none".into(), name: None })
        } else {
            None
        };

        let timezone = tz_file.or_else(|| tz_link.ok().and_then(|l| tz_from_link(&l.to_string())));

        let mut listening = Vec::new();
        for (txt, p) in [(tcp, "tcp"), (tcp6, "tcp6"), (udp, "udp"), (udp6, "udp6")] {
            if let Some(t) = txt {
                listening.extend(parse_proc_net(&t, p));
            }
        }
        let names = self.user_names().await;
        let mut seen = HashSet::new();
        listening.retain(|l| seen.insert((l.proto.clone(), l.address.clone(), l.port)));
        for l in &mut listening {
            l.user = names.get(&l.uid).cloned();
        }
        listening.sort_by(|a, b| (a.port, &a.proto, &a.address).cmp(&(b.port, &b.proto, &b.address)));

        Ok(SysInventory {
            os,
            kernel: osrelease,
            kernel_version: version,
            hostname,
            uptime_secs,
            arch,
            cpu,
            mem_total_kb,
            swap_total_kb,
            vendor,
            product,
            bios_version: bios,
            virtualization,
            timezone,
            listening,
        })
    }

    /// One exec: `ip -j addr`, else `ip -o addr`, else `hostname -I`.
    pub async fn sysinfo_interfaces(&self) -> Result<InterfacesRaw> {
        let script = "ip -j addr 2>/dev/null && exit 0; echo '#oneline'; ip -o addr 2>/dev/null && exit 0; echo '#hostname'; hostname -I 2>/dev/null";
        let o = self.sysinfo_exec(&sh(script)).await?;
        let out = o.stdout;
        if let Some(rest) = out.split_once("#hostname\n").map(|(_, r)| r) {
            return Ok(InterfacesRaw::Parsed(parse_hostname_i(rest)));
        }
        if let Some(rest) = out.strip_prefix("#oneline\n") {
            return Ok(InterfacesRaw::Parsed(parse_ip_oneline(rest)));
        }
        if out.trim_start().starts_with('[') {
            return Ok(InterfacesRaw::Json(out));
        }
        Err(other("no network tool found (ip / hostname)"))
    }

    /// One exec: top 100 processes by CPU (GNU ps), busybox fallback.
    pub async fn sysinfo_processes(&self) -> Result<ProcessList> {
        let script = "out=$(ps -eo pid,ppid,user:32,pcpu,pmem,rss,etimes,stat,comm,args --sort=-pcpu 2>/dev/null) \
            && { printf '%s\\n' \"$out\" | head -n 101; exit 0; }; \
            echo '#busybox'; ps -o pid,user,vsz,stat,comm,args 2>/dev/null || ps";
        let o = self.sysinfo_exec(&sh(script)).await?;
        if let Some((_, rest)) = o.stdout.split_once("#busybox\n") {
            let mut p = parse_ps_busybox(rest);
            p.truncate(100);
            if p.is_empty() {
                return Err(other(if o.stderr.is_empty() { "ps is not available".into() } else { o.stderr }));
            }
            return Ok(ProcessList { full: false, processes: p });
        }
        let mut p = parse_ps_gnu(&o.stdout);
        // Hide our own probe (the sh wrapper, ps and head).
        p.retain(|x| !x.args.contains("pid,ppid,user:32,pcpu") && !(x.comm == "head" && x.args == "head -n 101"));
        p.truncate(100);
        Ok(ProcessList { full: true, processes: p })
    }

    /// `kill -TERM|-KILL <pid>`. Returns the shell's message on failure.
    pub async fn sysinfo_kill(&self, pid: &str, force: bool) -> Result<KillResult> {
        let pid = valid_pid(pid).ok_or_else(|| other(format!("invalid pid {pid:?}")))?;
        let sig = if force { "KILL" } else { "TERM" };
        let o = self.sysinfo_exec(&sh(&format!("kill -{sig} {pid}"))).await?;
        if o.code == Some(0) {
            return Ok(KillResult { ok: true, message: format!("sent SIG{sig} to {pid}") });
        }
        let msg = if o.stderr.is_empty() { format!("kill exited with {:?}", o.code) } else { o.stderr };
        Ok(KillResult { ok: false, message: msg })
    }

    /// systemd services (read-only).
    pub async fn sysinfo_services(&self) -> Result<ServiceList> {
        let script = "command -v systemctl >/dev/null 2>&1 || { echo '#nosystemctl'; exit 0; }; \
            systemctl list-units --type=service --all --no-pager --no-legend --plain";
        let o = self.sysinfo_exec(&sh(script)).await?;
        if o.stdout.starts_with("#nosystemctl") {
            return Ok(ServiceList { available: false, message: Some("systemctl is not installed on this server".into()), units: vec![] });
        }
        let units = parse_systemctl_units(&o.stdout);
        if units.is_empty() && o.code != Some(0) {
            let msg = if o.stderr.is_empty() { "systemctl failed".to_string() } else { o.stderr };
            return Ok(ServiceList { available: false, message: Some(msg), units });
        }
        Ok(ServiceList { available: true, message: None, units })
    }

    /// `systemctl status <unit> --no-pager -n 30` (output even for inactive units).
    pub async fn sysinfo_service_status(&self, unit: &str) -> Result<ServiceStatus> {
        if !valid_unit(unit) {
            return Err(other(format!("invalid unit name {unit:?}")));
        }
        let cmd = format!("SYSTEMD_COLORS=0 systemctl status {} --no-pager -l -n 30 2>&1", sh_quote(unit));
        let o = self.sysinfo_exec(&sh(&cmd)).await?;
        Ok(ServiceStatus { code: o.code, output: o.stdout })
    }
}

/// Helper for callers that decoded `ip -j addr`: drop empty names, keep order.
pub fn merge_interfaces(list: Vec<Interface>) -> Vec<Interface> {
    let mut map: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<Interface> = Vec::new();
    for i in list {
        if i.name.is_empty() {
            continue;
        }
        match map.get(&i.name) {
            Some(&k) => out[k].addrs.extend(i.addrs),
            None => {
                map.insert(i.name.clone(), out.len());
                out.push(i);
            }
        }
    }
    out
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn os_release() {
        let s = "NAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nID=ubuntu\nID_LIKE=debian\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n# comment\nHOME_URL='https://x'\n";
        let o = parse_os_release(s);
        assert_eq!(o.pretty_name.as_deref(), Some("Ubuntu 24.04.1 LTS"));
        assert_eq!(o.id.as_deref(), Some("ubuntu"));
        assert_eq!(o.id_like.as_deref(), Some("debian"));
        assert_eq!(o.version_id.as_deref(), Some("24.04"));
        let r = parse_os_release("ID=\"rocky\"\nPRETTY_NAME=\"Rocky \\\"Blue\\\" Onyx\"\n");
        assert_eq!(r.id.as_deref(), Some("rocky"));
        assert_eq!(r.pretty_name.as_deref(), Some("Rocky \"Blue\" Onyx"));
        assert_eq!(parse_os_release(""), OsRelease::default());
    }

    const X86: &str = "processor\t: 0\nvendor_id\t: GenuineIntel\nmodel name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\ncpu MHz\t\t: 2394.454\nphysical id\t: 0\ncore id\t\t: 0\ncpu cores\t: 2\nflags\t\t: fpu vme tsc cx8 lm vmx hypervisor\n\n\
processor\t: 1\nmodel name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\ncpu MHz\t\t: 2400.000\nphysical id\t: 0\ncore id\t\t: 0\ncpu cores\t: 2\nflags\t\t: fpu vme tsc cx8 lm vmx hypervisor\n\n\
processor\t: 2\nmodel name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\nphysical id\t: 1\ncore id\t\t: 0\ncpu cores\t: 2\nflags\t\t: fpu tsc lm\n\n\
processor\t: 3\nmodel name\t: Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz\nphysical id\t: 1\ncore id\t\t: 1\ncpu cores\t: 2\nflags\t\t: fpu tsc lm\n";

    #[test]
    fn cpuinfo_x86() {
        let c = parse_cpuinfo(X86);
        assert_eq!(c.model.as_deref(), Some("Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz"));
        assert_eq!((c.sockets, c.cores, c.threads), (2, 3, 4));
        assert_eq!(c.mhz, Some(2400.0));
        assert_eq!(c.virt_ext.as_deref(), Some("VT-x"));
        assert!(c.hypervisor_flag);
        assert_eq!(c.arch_hint.as_deref(), Some("x86_64"));
    }

    #[test]
    fn cpuinfo_arm() {
        let s = "processor\t: 0\nBogoMIPS\t: 108.00\nFeatures\t: fp asimd evtstrm crc32 cpuid\nCPU implementer\t: 0x41\nCPU architecture: 8\n\n\
processor\t: 1\nBogoMIPS\t: 108.00\nFeatures\t: fp asimd\nCPU architecture: 8\n\nHardware\t: BCM2835\nModel\t\t: Raspberry Pi 4 Model B Rev 1.4\n";
        let c = parse_cpuinfo(s);
        assert_eq!(c.model.as_deref(), Some("Raspberry Pi 4 Model B Rev 1.4"));
        assert_eq!((c.sockets, c.cores, c.threads), (1, 2, 2));
        assert_eq!(c.arch_hint.as_deref(), Some("aarch64"));
        assert!(!c.hypervisor_flag);
        assert_eq!(c.virt_ext, None);
    }

    #[test]
    fn meminfo_and_misc() {
        let (m, s) = parse_meminfo_totals("MemTotal:       16314664 kB\nMemFree: 1 kB\nSwapTotal:       2097148 kB\n");
        assert_eq!((m, s), (Some(16314664), Some(2097148)));
        assert_eq!(arch_from_release("6.5.6-300.fc39.x86_64").as_deref(), Some("x86_64"));
        assert_eq!(arch_from_release("6.1.0-18-arm64").as_deref(), Some("aarch64"));
        assert_eq!(arch_from_release("6.8.0-151-generic"), None);
        assert_eq!(tz_from_link("../usr/share/zoneinfo/Europe/Berlin").as_deref(), Some("Europe/Berlin"));
        assert_eq!(tz_from_link("/usr/share/zoneinfo/posix/Asia/Dhaka").as_deref(), Some("Asia/Dhaka"));
        assert_eq!(tz_from_link("/etc/foo"), None);
        assert_eq!(container_from_cgroup("12:pids:/docker/abc123\n"), Some("docker"));
        assert_eq!(container_from_cgroup("0::/\n"), None);
        assert_eq!(hypervisor_from_dmi("QEMU", "Standard PC (Q35 + ICH9, 2009)"), Some("QEMU"));
        assert_eq!(hypervisor_from_dmi("Microsoft Corporation", "Virtual Machine"), Some("Hyper-V"));
        assert_eq!(hypervisor_from_dmi("Dell Inc.", "PowerEdge R640"), None);
    }

    #[test]
    fn proc_net_tcp() {
        let s = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0\n\
   1: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000   999        0 23456 1 0000000000000000 100 0 0 10 0\n\
   2: 0200A8C0:0016 0100A8C0:D431 01 00000000:00000000 02:000A7B4A 00000000     0        0 34567 4 0000000000000000 20 4 29 10 -1\n";
        let l = parse_proc_net(s, "tcp");
        assert_eq!(l.len(), 2);
        assert_eq!((l[0].address.as_str(), l[0].port, l[0].uid), ("0.0.0.0", 22, 0));
        assert_eq!((l[1].address.as_str(), l[1].port, l[1].uid), ("127.0.0.1", 5432, 999));
    }

    #[test]
    fn proc_net_tcp6_and_udp() {
        let s = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n\
   1: 00000000000000000000000001000000:0CEA 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000   112        0 2 1 0 100 0 0 10 0\n\
   2: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3 1 0 100 0 0 10 0\n\
   3: 000080FE00000000FF2A0302C1A5FEFE:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4 1 0 100 0 0 10 0\n";
        let l = parse_proc_net(s, "tcp6");
        let got: Vec<(String, u16)> = l.iter().map(|x| (x.address.clone(), x.port)).collect();
        assert_eq!(
            got,
            vec![
                ("::".into(), 22),
                ("::1".into(), 3306),
                ("127.0.0.1".into(), 8080),
                ("fe80::203:2aff:fefe:a5c1".into(), 80)
            ]
        );
        let u = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n\
  1: 3500007F:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000   101        0 1 2 0 0\n\
  2: 0F02000A:A1B2 08080808:0035 01 00000000:00000000 00:00000000 00000000  1000        0 2 2 0 0\n";
        let l = parse_proc_net(u, "udp");
        assert_eq!(l.len(), 1);
        assert_eq!((l[0].address.as_str(), l[0].port), ("127.0.0.53", 53));
    }

    #[test]
    fn ip_oneline_and_hostname() {
        let s = "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever\n\
1: lo    inet6 ::1/128 scope host \\       valid_lft forever preferred_lft forever\n\
5: eth0@if6    inet 172.17.0.2/16 brd 172.17.255.255 scope global eth0\\       valid_lft forever preferred_lft forever\n";
        let l = parse_ip_oneline(s);
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].name, "lo");
        assert_eq!(l[0].addrs.len(), 2);
        assert_eq!(l[1].name, "eth0");
        assert_eq!(l[1].addrs[0], IfAddr { family: "inet".into(), address: "172.17.0.2".into(), prefix: Some(16) });
        let h = parse_hostname_i("10.0.0.5 fd00::1 \n");
        assert_eq!(h[0].addrs.len(), 2);
        assert_eq!(h[0].addrs[1].family, "inet6");
        assert!(parse_hostname_i("  \n").is_empty());
    }

    #[test]
    fn ps_gnu() {
        let s = [
            "    PID    PPID USER                              %CPU %MEM   RSS ELAPSED STAT COMMAND         COMMAND",
            "   1234       1 postgres                          12.5  3.1 51200    3600 Ss   postgres        /usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main",
            "      1       0 root                               0.0  0.1 12000  864000 Ss   systemd         /sbin/init splash",
            "     42       2 root                               0.0  0.0     0  864000 I<   kworker/0:1H-kb [kworker/0:1H-kblockd]",
            "    777       1 bob                                1.0  0.5  9000      10 Sl   tmux: server    tmux new -s main",
        ]
        .join("\n");
        let p = parse_ps_gnu(&s);
        assert_eq!(p.len(), 4);
        assert_eq!(p[0].pid, 1234);
        assert_eq!(p[0].user, "postgres");
        assert_eq!(p[0].cpu, Some(12.5));
        assert_eq!(p[0].rss_kb, Some(51200));
        assert_eq!(p[0].elapsed_secs, Some(3600));
        assert_eq!(p[0].comm, "postgres");
        assert_eq!(p[0].args, "/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main");
        assert_eq!(p[2].args, "[kworker/0:1H-kblockd]");
        assert_eq!(p[3].comm, "tmux: server");
        assert_eq!(p[3].args, "tmux new -s main");
        assert_eq!(p[3].stat, "Sl");
        // Misaligned line (overflowing column) falls back to token splitting.
        let m = parse_ps_gnu("  PID PPID USER %CPU %MEM RSS ELAPSED STAT COMMAND COMMAND\n12345678 1 u 1 1 1 1 S foo foo --bar\n");
        assert_eq!((m[0].comm.as_str(), m[0].args.as_str()), ("foo", "foo --bar"));
    }

    #[test]
    fn ps_busybox() {
        let s = "PID   USER     VSZ  STAT COMMAND          COMMAND\n    1 root      1636 S    init             /sbin/init\n   77 nobody    12m  S    httpd            httpd -f -p 80\n";
        let p = parse_ps_busybox(s);
        assert_eq!(p.len(), 2);
        assert_eq!((p[0].pid, p[0].user.as_str(), p[0].vsz_kb), (1, "root", Some(1636)));
        assert_eq!((p[1].comm.as_str(), p[1].args.as_str(), p[1].vsz_kb), ("httpd", "httpd -f -p 80", Some(12288)));
        let plain = parse_ps_busybox("PID   USER     TIME  COMMAND\n    1 root      0:01 /sbin/init splash\n");
        assert_eq!((plain[0].comm.as_str(), plain[0].args.as_str()), ("init", "/sbin/init splash"));
    }

    #[test]
    fn systemctl_units() {
        let s = "cron.service loaded active running Regular background program processing daemon\n\
● nginx.service loaded failed failed A high performance web server\n\
ntp.service not-found inactive dead ntp.service\n\
\n";
        let u = parse_systemctl_units(s);
        assert_eq!(u.len(), 3);
        assert_eq!(u[0].description, "Regular background program processing daemon");
        assert_eq!((u[1].unit.as_str(), u[1].active.as_str(), u[1].sub.as_str()), ("nginx.service", "failed", "failed"));
        assert_eq!(u[2].load, "not-found");
    }

    #[test]
    fn validation() {
        assert_eq!(valid_pid("1234"), Some(1234));
        for bad in ["", "0", "-1", "12 3", "1;rm", "99999999999"] {
            assert_eq!(valid_pid(bad), None, "{bad}");
        }
        assert!(valid_unit("getty@tty1.service"));
        assert!(valid_unit("systemd-fsck@dev-disk-by\\x2duuid.service"));
        assert!(!valid_unit("a b"));
        assert!(!valid_unit("x;reboot"));
        assert!(!valid_unit("--help"));
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
    }
}
