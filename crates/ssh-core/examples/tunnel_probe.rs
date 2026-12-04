//! Checks local port forwarding end to end: forwards a local port to the
//! server's own sshd (127.0.0.1:22 as seen from the server) and reads its banner.
//!   cargo run -p ssh-core --example tunnel_probe -- <host> <port> <user> <password>

use std::sync::Arc;

use ssh_core::hostkey::AcceptNew;
use ssh_core::tunnel::TunnelSpec;
use ssh_core::{Auth, ConnectOptions, SshSession};
use tokio::io::{AsyncBufReadExt, BufReader};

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
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-tunnel-kh"), Arc::new(AcceptNew)).await?;
    let t = s
        .forward_local(TunnelSpec { kind: Default::default(), bind_host: "127.0.0.1".into(), local_port: 0, remote_host: "127.0.0.1".into(), remote_port: 22, auto_start: false })
        .await?;
    println!("tunnel {} -> server's 127.0.0.1:22", t.local_addr());

    // Three concurrent connections through the same tunnel.
    let mut tasks = Vec::new();
    for _ in 0..3 {
        let addr = t.local_addr();
        tasks.push(tokio::spawn(async move {
            let sock = tokio::net::TcpStream::connect(addr).await.unwrap();
            let mut line = String::new();
            BufReader::new(sock).read_line(&mut line).await.unwrap();
            line.trim().to_string()
        }));
    }
    for t in tasks {
        let banner = t.await?;
        assert!(banner.starts_with("SSH-2.0-"), "unexpected banner {banner:?}");
        println!("  ok   got banner through tunnel: {banner}");
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let st = t.status();
    println!("  ok   stats: total={} bytes_in={}", st.total, st.bytes_in);
    assert_eq!(st.total, 3);
    assert!(st.bytes_in >= 3 * 20, "bytes not counted live: {}", st.bytes_in);

    // A target the server can't reach: counted as refused, local client is closed.
    let bad = s
        .forward_local(TunnelSpec { kind: Default::default(), bind_host: "127.0.0.1".into(), local_port: 0, remote_host: "127.0.0.1".into(), remote_port: 1, auto_start: false })
        .await?;
    let mut sock = tokio::net::TcpStream::connect(bad.local_addr()).await?;
    let mut buf = [0u8; 8];
    let n = tokio::time::timeout(std::time::Duration::from_secs(5), tokio::io::AsyncReadExt::read(&mut sock, &mut buf)).await??;
    assert_eq!(n, 0);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert_eq!(bad.status().failed, 1);
    println!("  ok   unreachable target: local connection closed, counted as refused");

    let addr = t.local_addr();
    drop(t);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(tokio::net::TcpStream::connect(addr).await.is_err(), "port still open after stop");
    println!("  ok   port closed after the tunnel was stopped");
    println!("all tunnel checks passed");
    Ok(())
}
