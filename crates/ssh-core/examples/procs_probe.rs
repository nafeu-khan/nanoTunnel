//! "Usage by program" backend against a real server: 3 samples 2 s apart.
//!
//!   cargo run -p ssh-core --example procs_probe -- <host> <port> <user> <password> [--burn]
//!
//! Checks: cpu_ready is false on the first sample and true afterwards; the
//! watch starts no process per sample (process count and last allocated PID,
//! both measured over a second connection, stay the same across samples).

use std::sync::Arc;
use std::time::{Duration, Instant};

use ssh_core::hostkey::AcceptNew;
use ssh_core::procs::{ProcWatch, UsageNode};
use ssh_core::{Auth, ConnectOptions, SshSession};

/// Number of processes on the server, from `ps` over a separate connection.
/// The `sh` + `ps` of this exec are themselves excluded.
async fn proc_count(meter: &SshSession) -> usize {
    let (_, out) = meter.exec_capture("ps -e -o pid=,comm=").await.expect("ps");
    let text = String::from_utf8_lossy(&out);
    text.lines().filter(|l| !l.trim().is_empty() && !l.trim_end().ends_with(" ps")).count()
}

/// Last allocated PID (5th field of /proc/loadavg) over SFTP: starts no process.
async fn last_pid(meter: &SshSession) -> Option<u64> {
    let b = meter.sftp().await.ok()?.read("/proc/loadavg").await.ok()?;
    String::from_utf8_lossy(&b).split_whitespace().nth(4)?.parse().ok()
}

fn mib(b: u64) -> f64 {
    b as f64 / 1048576.0
}

fn print(n: &UsageNode, depth: usize, max_kids: usize) {
    println!(
        "{:indent$}{:<28} {:<10} cpu {:>5.1}%  mem {:>8.1} MiB  procs {:>4}{}",
        "",
        n.label,
        n.kind,
        n.cpu_percent,
        mib(n.mem_bytes),
        n.procs,
        n.pid.map(|p| format!("  pid {p}")).unwrap_or_default(),
        indent = depth * 2
    );
    for c in n.children.iter().take(max_kids) {
        print(c, depth + 1, if depth == 0 { 3 } else { 2 });
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: procs_probe <host> <port> <user> <password>");
        std::process::exit(2);
    }
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-probe-known_hosts");
    let session = SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew)).await?;
    let meter = SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await?;
    println!("connected: {}", session.label());

    // `--burn`: run a 1-core busy loop (self-terminating after 9 s) during the samples.
    if a.iter().any(|x| x == "--burn") {
        let m = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-probe-known_hosts"), Arc::new(AcceptNew)).await?;
        tokio::spawn(async move { m.exec_capture("timeout 9 sh -c \"while :; do :; done\"").await });
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    let t = Instant::now();
    let mut watch = ProcWatch::start(&session).await?;
    println!("started in {:?} (page size {})", t.elapsed(), watch.page_size());

    let mut counts = Vec::new();
    let mut pids = Vec::new();
    for i in 1..=3 {
        if i > 1 {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let t = Instant::now();
        let u = watch.sample().await?;
        let took = t.elapsed();
        // Measure after the sample: the watch's bash is running from here on.
        pids.push(last_pid(&meter).await);
        counts.push(proc_count(&meter).await);
        println!(
            "\n#{i} sample took {took:?}  cpu_ready={}  total_procs={}  server procs={}  last_pid={:?}",
            u.cpu_ready,
            u.total_procs,
            counts.last().unwrap(),
            pids.last().unwrap()
        );
        for g in &u.groups {
            print(g, 0, 3);
        }
        assert_eq!(u.cpu_ready, i > 1, "cpu_ready on sample {i}");
        assert!(u.total_procs > 0);
        let sum: u32 = u.groups.iter().map(|g| g.procs).sum();
        assert_eq!(sum, u.total_procs, "every process is in exactly one group");
    }

    assert!(counts.windows(2).all(|w| w[0] == w[1]), "process count changed across samples: {counts:?}");
    println!("\nprocess count constant across samples: {counts:?}");
    // Between samples 2 and 3 only the `ps` exec of the meter (sh + ps, or just ps) may allocate PIDs.
    if let (Some(Some(b)), Some(Some(c))) = (pids.get(1), pids.get(2)) {
        let started = c - b;
        println!("PIDs allocated between samples 2 and 3: {started} (meter's ps exec itself: up to 2)");
        assert!(started <= 2, "the watch started processes per sample");
    }

    watch.close().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = proc_count(&meter).await;
    println!("closed; server procs after close: {after} (watch bash gone: {})", after + 1 == counts[0]);
    assert_eq!(after + 1, counts[0], "the watch's bash did not exit on close");

    session.disconnect().await?;
    meter.disconnect().await?;
    println!("OK");
    Ok(())
}
