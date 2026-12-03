//! Logs in through the running SSH agent (SSH_AUTH_SOCK) and runs `whoami`.
//!   cargo run -p ssh-core --example agent_probe -- <host> <port> <user>
//! Exit code 0 = logged in; prints the error otherwise.

use std::sync::Arc;

use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

#[tokio::main]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse().unwrap(),
        user: a[3].clone(),
        auth: Auth::Agent,
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    match SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-agent-kh"), Arc::new(AcceptNew)).await {
        Ok(s) => {
            let (_, out) = s.exec_capture("whoami").await.unwrap();
            println!("LOGGED-IN as {}", String::from_utf8_lossy(&out).trim());
        }
        Err(e) => {
            println!("ERROR: {e}");
            std::process::exit(1);
        }
    }
}
