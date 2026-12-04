//! Drop detection + reconnect with the app's backoff, against a server you restart by hand:
//!   cargo run -p ssh-core --example reconnect_probe -- <host> <port> <user> <password>
//! then, while it waits:  docker restart nanotunnel-sshd-a
//! It prints how long the drop took to notice and which attempt got back in.

use std::sync::Arc;
use std::time::{Duration, Instant};

use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

/// Same schedule as src/reconnect.ts (seconds; the last value repeats).
const DELAYS: [u64; 5] = [2, 5, 10, 30, 60];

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
    let kh = std::env::temp_dir().join("nanotunnel-reconnect-kh");
    let s = SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew)).await?;
    println!("connected to {}; restart the server now", s.label());
    s.closed().await;
    let dropped = Instant::now();
    println!("  ok   drop noticed");
    for attempt in 1.. {
        tokio::time::sleep(Duration::from_secs(DELAYS[(attempt - 1).min(DELAYS.len() - 1)])).await;
        match SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew)).await {
            Ok(s) => {
                let (_, out) = s.exec_capture("echo back").await?;
                assert_eq!(String::from_utf8_lossy(&out).trim(), "back");
                println!("  ok   reconnected on attempt {attempt}, {:.1}s after the drop", dropped.elapsed().as_secs_f32());
                return Ok(());
            }
            Err(e) => println!("  ..   attempt {attempt} failed: {e}"),
        }
        if attempt >= 13 {
            break;
        }
    }
    Err("gave up".into())
}
