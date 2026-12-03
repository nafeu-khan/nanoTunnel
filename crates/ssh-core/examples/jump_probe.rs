//! Connects to a target *through* a jump host (like `ssh -J`) and runs `hostname` on both.
//!   cargo run -p ssh-core --example jump_probe -- <jump-host> <jump-port> <target-host> <target-port> <user> <password>

use std::sync::Arc;

use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

fn opts(host: &str, port: &str, user: &str, pw: &str) -> ConnectOptions {
    ConnectOptions {
        host: host.into(),
        port: port.parse().unwrap(),
        user: user.into(),
        auth: Auth::Password { password: pw.into() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let kh = std::env::temp_dir().join("nanotunnel-jump-kh");
    let jump = SshSession::connect(&opts(&a[1], &a[2], &a[5], &a[6]), kh.clone(), Arc::new(AcceptNew)).await?;
    let target = SshSession::connect_via(&opts(&a[3], &a[4], &a[5], &a[6]), kh.clone(), Arc::new(AcceptNew), Some(&jump)).await?;
    let name = |s: SshSession| async move { String::from_utf8_lossy(&s.exec_capture("hostname").await.unwrap().1).trim().to_string() };
    let (jn, tn) = (name(jump.clone()).await, name(target.clone()).await);
    println!("  ok   jump   {} -> hostname {jn}", jump.label());
    println!("  ok   target {} -> hostname {tn}", target.label());
    assert_ne!(jn, tn, "target command ran on the jump host");

    // Unreachable target behind the jump host: a clear error, not a hang.
    let err = SshSession::connect_via(&opts("127.0.0.1", "1", &a[5], &a[6]), kh, Arc::new(AcceptNew), Some(&jump)).await.err().unwrap();
    println!("  ok   unreachable target: {err}");
    println!("all jump checks passed");
    Ok(())
}
