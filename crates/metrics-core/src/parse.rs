use crate::{CpuTimes, LoadAvg, MemInfo, NetCounters, StatInfo};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(pub &'static str);

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "cannot parse {}", self.0)
    }
}
impl std::error::Error for ParseError {}

pub fn parse_uptime(s: &str) -> Result<f64, ParseError> {
    s.split_whitespace()
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or(ParseError("/proc/uptime"))
}

fn parse_cpu_line(rest: &str) -> CpuTimes {
    let mut it = rest.split_whitespace().map(|v| v.parse::<u64>().unwrap_or(0));
    let mut next = || it.next().unwrap_or(0);
    CpuTimes {
        user: next(),
        nice: next(),
        system: next(),
        idle: next(),
        iowait: next(),
        irq: next(),
        softirq: next(),
        steal: next(),
    }
}

pub fn parse_stat(s: &str) -> Result<StatInfo, ParseError> {
    let mut info = StatInfo::default();
    let mut saw_total = false;
    for line in s.lines() {
        let Some((key, rest)) = line.split_once(char::is_whitespace) else { continue };
        match key {
            "cpu" => {
                info.total = parse_cpu_line(rest);
                saw_total = true;
            }
            k if k.starts_with("cpu") => info.per_core.push(parse_cpu_line(rest)),
            "procs_running" => info.procs_running = rest.trim().parse().unwrap_or(0),
            "procs_blocked" => info.procs_blocked = rest.trim().parse().unwrap_or(0),
            _ => {}
        }
    }
    if saw_total {
        Ok(info)
    } else {
        Err(ParseError("/proc/stat"))
    }
}

pub fn parse_meminfo(s: &str) -> Result<MemInfo, ParseError> {
    let mut m = MemInfo::default();
    let (mut free, mut buffers, mut cached, mut have_avail) = (0, 0, 0, false);
    for line in s.lines() {
        let Some((key, rest)) = line.split_once(':') else { continue };
        let v: u64 = rest.split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(0);
        match key {
            "MemTotal" => m.total_kb = v,
            "MemAvailable" => {
                m.available_kb = v;
                have_avail = true;
            }
            "MemFree" => free = v,
            "Buffers" => buffers = v,
            "Cached" => cached = v,
            "SwapTotal" => m.swap_total_kb = v,
            "SwapFree" => m.swap_free_kb = v,
            _ => {}
        }
    }
    if m.total_kb == 0 {
        return Err(ParseError("/proc/meminfo"));
    }
    // Kernels older than 3.14 have no MemAvailable; approximate it.
    if !have_avail {
        m.available_kb = free + buffers + cached;
    }
    Ok(m)
}

pub fn parse_loadavg(s: &str) -> Result<LoadAvg, ParseError> {
    let err = ParseError("/proc/loadavg");
    let mut it = s.split_whitespace();
    let mut f = || it.next().ok_or(err.clone());
    let one = f()?.parse().map_err(|_| err.clone())?;
    let five = f()?.parse().map_err(|_| err.clone())?;
    let fifteen = f()?.parse().map_err(|_| err.clone())?;
    let (running, total) = f()?.split_once('/').ok_or(err.clone())?;
    Ok(LoadAvg {
        one,
        five,
        fifteen,
        running: running.parse().unwrap_or(0),
        total_tasks: total.parse().unwrap_or(0),
    })
}

/// Skips the loopback interface. Handles `eth0:123` (no space after the colon).
pub fn parse_net_dev(s: &str) -> Vec<NetCounters> {
    s.lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once(':')?;
            let iface = name.trim();
            if iface == "lo" || iface.contains('|') {
                return None;
            }
            let f: Vec<u64> = rest.split_whitespace().filter_map(|v| v.parse().ok()).collect();
            (f.len() >= 9).then(|| NetCounters { iface: iface.to_string(), rx_bytes: f[0], tx_bytes: f[8] })
        })
        .collect()
}

/// Filesystem types that represent real storage worth showing on a dashboard.
const REAL_FS: &[&str] = &[
    "ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs", "vfat", "exfat", "ntfs",
    "ntfs3", "fuseblk", "nfs", "nfs4", "cifs", "smb3",
];

/// Mount points of real filesystems from `/proc/mounts`, deduplicated by device
/// (bind mounts and btrfs subvolumes would otherwise be counted twice).
pub fn parse_mounts(s: &str) -> Vec<String> {
    let mut seen_dev = Vec::new();
    let mut out = Vec::new();
    for line in s.lines() {
        let mut f = line.split_whitespace();
        let (Some(dev), Some(mnt), Some(fs)) = (f.next(), f.next(), f.next()) else { continue };
        if !REAL_FS.contains(&fs) || mnt.starts_with("/snap/") || seen_dev.contains(&dev) {
            continue;
        }
        seen_dev.push(dev);
        // /proc/mounts escapes spaces etc. as octal (\040).
        out.push(mnt.replace("\\040", " ").replace("\\011", "\t"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mounts() {
        let m = "sysfs /sys sysfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\n\
/dev/sda1 /var/lib/docker ext4 rw 0 0\n/dev/sdb1 /mnt/my\\040disk xfs rw 0 0\n/dev/loop3 /snap/core/1 squashfs ro 0 0\n";
        assert_eq!(parse_mounts(m), vec!["/".to_string(), "/mnt/my disk".to_string()]);
    }

    const STAT: &str = "cpu  4705 356 584 3699 23 23 0 0 0 0\n\
cpu0 1393280 32966 572056 13343292 6130 0 17875 0 23933 0\n\
cpu1 1 2 3 4 5 6 7 8 0 0\n\
intr 114930548 113199788 3 0 5 263 0 4 [... lots more numbers ...]\n\
ctxt 1990473\nbtime 1062191376\nprocesses 2915\nprocs_running 1\nprocs_blocked 2\n";

    #[test]
    fn stat() {
        let s = parse_stat(STAT).unwrap();
        assert_eq!(s.total.user, 4705);
        assert_eq!(s.total.total(), 4705 + 356 + 584 + 3699 + 23 + 23);
        assert_eq!(s.per_core.len(), 2);
        assert_eq!(s.per_core[1].steal, 8);
        assert_eq!((s.procs_running, s.procs_blocked), (1, 2));
    }

    #[test]
    fn meminfo_with_and_without_available() {
        let m = parse_meminfo("MemTotal: 2000 kB\nMemFree: 100 kB\nMemAvailable: 800 kB\nSwapTotal: 10 kB\nSwapFree: 4 kB\n").unwrap();
        assert_eq!((m.total_kb, m.available_kb, m.swap_free_kb), (2000, 800, 4));
        let old = parse_meminfo("MemTotal: 2000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 300 kB\n").unwrap();
        assert_eq!(old.available_kb, 450);
    }

    #[test]
    fn loadavg_and_uptime() {
        let l = parse_loadavg("0.20 0.18 0.12 1/80 11206\n").unwrap();
        assert_eq!((l.one, l.running, l.total_tasks), (0.20, 1, 80));
        assert_eq!(parse_uptime("350735.47 234388.90\n").unwrap(), 350735.47);
    }

    #[test]
    fn net_dev() {
        let s = "Inter-|   Receive                                                |  Transmit\n \
face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    \
lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0\n  \
eth0:5000 10 0 0 0 0 0 0 7000 20 0 0 0 0 0 0\n";
        let n = parse_net_dev(s);
        assert_eq!(n, vec![NetCounters { iface: "eth0".into(), rx_bytes: 5000, tx_bytes: 7000 }]);
    }
}
