//! Raw `/proc` snapshot parsing and client-side rate computation.
//!
//! Design rule: the remote server never computes anything. It only serves the
//! contents of in-memory kernel files (`/proc/*`), which costs almost nothing.
//! Percentages and rates are derived here from the difference between two
//! snapshots, using the server's own `/proc/uptime` as the clock so network
//! jitter does not distort the rates.

mod parse;

pub use parse::{parse_loadavg, parse_meminfo, parse_mounts, parse_net_dev, parse_stat, parse_uptime, ParseError};
use serde::Serialize;

/// Files read on every tick. Order matters only for the exec fallback, which
/// streams them in this order.
pub const TICK_FILES: [&str; 5] = [
    "/proc/uptime",
    "/proc/stat",
    "/proc/meminfo",
    "/proc/loadavg",
    "/proc/net/dev",
];

/// Cumulative CPU jiffies from one `cpu` line of `/proc/stat`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CpuTimes {
    pub user: u64,
    pub nice: u64,
    pub system: u64,
    pub idle: u64,
    pub iowait: u64,
    pub irq: u64,
    pub softirq: u64,
    pub steal: u64,
}

impl CpuTimes {
    /// Total jiffies. `guest`/`guest_nice` are already included in `user`/`nice`.
    pub fn total(&self) -> u64 {
        self.user + self.nice + self.system + self.idle + self.iowait + self.irq + self.softirq + self.steal
    }
    pub fn idle_all(&self) -> u64 {
        self.idle + self.iowait
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct StatInfo {
    pub total: CpuTimes,
    pub per_core: Vec<CpuTimes>,
    pub procs_running: u32,
    pub procs_blocked: u32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct MemInfo {
    pub total_kb: u64,
    pub available_kb: u64,
    pub swap_total_kb: u64,
    pub swap_free_kb: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct LoadAvg {
    pub one: f64,
    pub five: f64,
    pub fifteen: f64,
    pub running: u32,
    pub total_tasks: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NetCounters {
    pub iface: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

/// One raw sample of everything in [`TICK_FILES`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    pub uptime_secs: f64,
    pub stat: StatInfo,
    pub mem: MemInfo,
    pub load: LoadAvg,
    pub net: Vec<NetCounters>,
}

impl Snapshot {
    /// Parse the contents of [`TICK_FILES`], in that order.
    pub fn parse(files: &[String; 5]) -> Result<Self, ParseError> {
        Ok(Snapshot {
            uptime_secs: parse_uptime(&files[0])?,
            stat: parse_stat(&files[1])?,
            mem: parse_meminfo(&files[2])?,
            load: parse_loadavg(&files[3])?,
            net: parse_net_dev(&files[4]),
        })
    }
}

/// Disk usage from `statvfs` (SFTP extension) or `df -PB1`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiskUsage {
    pub mount: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub avail_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NetRate {
    pub iface: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
}

/// What the UI receives. Everything here was computed on the client.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Metrics {
    pub uptime_secs: f64,
    /// `None` on the first sample (rates need two snapshots).
    pub cpu_percent: Option<f64>,
    pub per_core_percent: Vec<f64>,
    pub mem: MemInfo,
    pub mem_used_percent: f64,
    pub load: LoadAvg,
    pub net: Vec<NetRate>,
    pub procs_blocked: u32,
}

/// Keeps the previous snapshot and turns successive snapshots into [`Metrics`].
#[derive(Debug, Default)]
pub struct Sampler {
    prev: Option<Snapshot>,
}

fn busy_percent(prev: &CpuTimes, cur: &CpuTimes) -> Option<f64> {
    let dt = cur.total().checked_sub(prev.total())?;
    if dt == 0 {
        return None;
    }
    let didle = cur.idle_all().saturating_sub(prev.idle_all());
    Some(((dt.saturating_sub(didle)) as f64 / dt as f64 * 100.0).clamp(0.0, 100.0))
}

impl Sampler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Forget the previous sample, e.g. after a reconnect or a server reboot.
    pub fn reset(&mut self) {
        self.prev = None;
    }

    pub fn push(&mut self, cur: Snapshot) -> Metrics {
        // A server reboot shows up as uptime going backwards: drop the old baseline.
        if self.prev.as_ref().is_some_and(|p| cur.uptime_secs < p.uptime_secs) {
            self.prev = None;
        }

        let (cpu_percent, per_core_percent, net) = match &self.prev {
            Some(prev) => {
                let cpu = busy_percent(&prev.stat.total, &cur.stat.total);
                let cores = prev
                    .stat
                    .per_core
                    .iter()
                    .zip(&cur.stat.per_core)
                    .map(|(p, c)| busy_percent(p, c).unwrap_or(0.0))
                    .collect();
                let dt = cur.uptime_secs - prev.uptime_secs;
                let net = if dt > 0.0 {
                    cur.net
                        .iter()
                        .filter_map(|c| {
                            let p = prev.net.iter().find(|p| p.iface == c.iface)?;
                            Some(NetRate {
                                iface: c.iface.clone(),
                                // Counters can reset (interface re-created); treat that as 0.
                                rx_bytes_per_sec: c.rx_bytes.saturating_sub(p.rx_bytes) as f64 / dt,
                                tx_bytes_per_sec: c.tx_bytes.saturating_sub(p.tx_bytes) as f64 / dt,
                            })
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                (cpu, cores, net)
            }
            None => (None, Vec::new(), Vec::new()),
        };

        let mem = cur.mem;
        let mem_used_percent = if mem.total_kb > 0 {
            (mem.total_kb.saturating_sub(mem.available_kb)) as f64 / mem.total_kb as f64 * 100.0
        } else {
            0.0
        };

        let out = Metrics {
            uptime_secs: cur.uptime_secs,
            cpu_percent,
            per_core_percent,
            mem,
            mem_used_percent,
            load: cur.load,
            net,
            procs_blocked: cur.stat.procs_blocked,
        };
        self.prev = Some(cur);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(uptime: f64, user: u64, idle: u64, rx: u64) -> Snapshot {
        Snapshot {
            uptime_secs: uptime,
            stat: StatInfo {
                total: CpuTimes { user, idle, ..Default::default() },
                per_core: vec![CpuTimes { user, idle, ..Default::default() }],
                ..Default::default()
            },
            mem: MemInfo { total_kb: 1000, available_kb: 250, ..Default::default() },
            net: vec![NetCounters { iface: "eth0".into(), rx_bytes: rx, tx_bytes: 0 }],
            ..Default::default()
        }
    }

    #[test]
    fn first_sample_has_no_rates() {
        let m = Sampler::new().push(snap(10.0, 100, 900, 0));
        assert_eq!(m.cpu_percent, None);
        assert!(m.net.is_empty());
        assert_eq!(m.mem_used_percent, 75.0);
    }

    #[test]
    fn cpu_and_net_rates_use_deltas() {
        let mut s = Sampler::new();
        s.push(snap(10.0, 100, 900, 1_000));
        let m = s.push(snap(12.0, 125, 975, 5_000));
        assert_eq!(m.cpu_percent, Some(25.0));
        assert_eq!(m.per_core_percent, vec![25.0]);
        assert_eq!(m.net[0].rx_bytes_per_sec, 2_000.0);
    }

    #[test]
    fn reboot_resets_baseline() {
        let mut s = Sampler::new();
        s.push(snap(1000.0, 100_000, 900_000, 9_999_999));
        let m = s.push(snap(5.0, 10, 90, 10));
        assert_eq!(m.cpu_percent, None);
    }
}
