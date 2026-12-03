//! Docker feature check against a real server. Read-only: it never changes containers.
//!   cargo run -p ssh-core --example docker_probe -- <host> <port> <user> <password>

use std::sync::Arc;
use std::time::Duration;

use ssh_core::docker::DockerStatus;
use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-docker-kh"), Arc::new(AcceptNew)).await?;

    let st = s.docker_status().await?;
    println!("status: {st:?}");
    println!("bad id rejected: {}", s.docker_inspect("x; rm -rf /").await.is_err());

    if let DockerStatus::Ready { .. } = st {
        let cs = s.docker_containers().await?;
        println!("{} containers", cs.len());
        for c in cs.iter().take(10) {
            println!("  {:<12.12} {:<24} {:<10} project={:?}", c.id, c.name, c.state, c.project);
        }
        println!("stats: {:?}", s.docker_stats().await?.len());
        println!("images: {}", s.docker_images().await?.len());
        println!("df: {:?}", s.docker_df().await?);
        println!("volumes: {} networks: {}", s.docker_volumes().await?.len(), s.docker_networks().await?.len());
        if let Some(c) = cs.iter().find(|c| c.state == "running") {
            let d = s.docker_inspect(&c.id).await?;
            println!("inspect {}: {} ports, {} mounts, {} env", d.name, d.ports.len(), d.mounts.len(), d.env.len());
            let logs = s.docker_logs(&c.id, 5).await?;
            println!("last log lines:\n{logs}");
        }
    }

    // Follow: with no docker the wrapper must end by itself; with docker it must stop on request.
    let id = a.get(5).cloned().unwrap_or_else(|| "nonexistent".into());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let t = tokio::time::Instant::now();
    let s2 = s.clone();
    let task = tokio::spawn(async move {
        s2.docker_follow_logs(&id, rx, |l| {
            println!("  follow: {l:?}");
            true
        })
        .await
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("follow ended by itself within 2 s: {}", task.is_finished());
    let _ = tx.send(());
    let r = tokio::time::timeout(Duration::from_secs(5), task).await;
    println!("follow finished: {:?} after {:?}", r.map(|x| x.map(|y| y.is_ok())), t.elapsed());
    // Give the server a moment, then make sure nothing is left running.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (_, out) = s.exec_capture("ps -eo args | grep -c '[d]ocker logs -f' || true").await?;
    println!("leftover 'docker logs -f' processes: {}", String::from_utf8_lossy(&out).trim());
    Ok(())
}
