//! Connects to a server, runs the monitor for N samples and reports how many
//! processes the monitoring itself started on the server.
//!
//!   cargo run -p ssh-core --example probe -- <host> <port> <user> <password> [samples]
//!
//! Measurement: the last field of /proc/loadavg is the most recently allocated
//! PID in the reader's PID namespace. Inside a container that namespace is
//! private, so (last_pid_after - last_pid_before) = processes created during
//! the run. On a shared host other activity also counts, so use a container.

use std::sync::Arc;
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::{spawn_monitor, Auth, ConnectOptions, MonitorConfig, MonitorEvent, PollMode, SshSession};

async fn last_pid(s: &SshSession) -> Option<u64> {
    // Prefer SFTP (starts no process). Without SFTP, use exec and subtract the
    // processes that exec itself creates; a dedicated reader keeps it honest.
    if let Ok(sftp) = s.sftp().await {
        if let Ok(b) = sftp.read("/proc/loadavg").await {
            return String::from_utf8_lossy(&b).split_whitespace().nth(4)?.parse().ok();
        }
    }
    let (_, out) = s.exec_capture("read -r a b c d e < /proc/loadavg; echo $e").await.ok()?;
    String::from_utf8_lossy(&out).trim().parse().ok()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: probe <host> <port> <user> <password> [samples]");
        std::process::exit(2);
    }
    let samples: usize = a.get(5).and_then(|v| v.parse().ok()).unwrap_or(20);
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-probe-known_hosts");
    let session = SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await?;
    println!("connected: {}", session.label());

    // A second, independent connection measures PIDs so the measurement does
    // not depend on which tier the monitor picked.
    let meter = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-probe-known_hosts"), Arc::new(AcceptNew)).await?;
    let before = last_pid(&meter).await;

    let cfg = MonitorConfig {
        foreground: Duration::from_millis(250),
        disk: Duration::from_secs(3600), // keep disks out of the per-sample count
        ..Default::default()
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let mon = spawn_monitor(session.clone(), cfg, PollMode::Foreground, tx);

    let mut got = 0;
    while let Some(ev) = rx.recv().await {
        match ev {
            MonitorEvent::Started { tier } => println!("tier: {tier:?}"),
            MonitorEvent::Metrics { metrics: m } => {
                got += 1;
                if got <= 3 || got == samples {
                    println!(
                        "#{got:<3} cpu={:>6} mem={:>5.1}% load={:.2} cores={} net={:?}",
                        m.cpu_percent.map(|c| format!("{c:.1}%")).unwrap_or("-".into()),
                        m.mem_used_percent,
                        m.load.one,
                        m.per_core_percent.len(),
                        m.net.iter().map(|n| (&n.iface, n.rx_bytes_per_sec as u64)).collect::<Vec<_>>()
                    );
                }
                if got >= samples {
                    break;
                }
            }
            MonitorEvent::Disks { disks } => {
                for d in disks {
                    println!("disk {} {:.1}/{:.1} GiB", d.mount, d.used_bytes as f64 / 1e9 / 1.074, d.total_bytes as f64 / 1e9 / 1.074);
                }
            }
            other => println!("{other:?}"),
        }
    }
    drop(mon);

    let after = last_pid(&meter).await;
    if let (Some(b), Some(a)) = (before, after) {
        // The measuring call itself may start one process (exec fallback only).
        println!("processes started on server during {samples} samples: {}", a.saturating_sub(b));
    }
    session.disconnect().await?;
    meter.disconnect().await?;
    Ok(())
}
