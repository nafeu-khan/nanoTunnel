//! Host-key verification against a real server.
//!   cargo run -p ssh-core --example hostkey_probe -- <host> <port> <user> <password> ["<server's RSA host key .pub line>"]
//!
//! 1. A key learned once is accepted afterwards without asking.
//! 2. If only a key of a type the server does not offer is pinned, the connection
//!    is refused as a key-TYPE change, never shown as a harmless first connection.
//! 3. With the server's RSA key pinned (optional arg), the client asks for RSA
//!    first, so a server that also has ed25519/ecdsa keys is not a false alarm.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use russh::keys::ssh_key::public::{Ed25519PublicKey, KeyData, SkEd25519};
use russh::keys::{known_hosts, PublicKey};
use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, Error, HostKeyInfo, HostKeyPrompt, SshSession};

macro_rules! check {
    ($cond:expr, $($msg:tt)*) => {
        if $cond { println!("  ok   {}", format!($($msg)*)); } else { println!("  FAIL {}", format!($($msg)*)); std::process::exit(1); }
    };
}

/// Fails the test if the user would have been asked.
struct NeverAsked;
impl HostKeyPrompt for NeverAsked {
    fn confirm_unknown(&self, info: HostKeyInfo) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        println!("  FAIL user was asked to trust {}:{} ({})", info.host, info.port, info.algorithm);
        std::process::exit(1);
    }
}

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
    let dir = std::env::temp_dir().join(format!("nanotunnel-hostkey-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;

    // 1. learn, then reconnect silently
    let kh = dir.join("learned");
    SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew)).await?.disconnect().await?;
    let learned = known_hosts::known_host_keys_path(&opts.host, opts.port, &kh)?;
    check!(learned.len() == 1, "learned {} key", learned[0].1.algorithm());
    SshSession::connect(&opts, kh, Arc::new(NeverAsked)).await?.disconnect().await?;
    check!(true, "known key accepted without asking");

    // 2. only a key of another type pinned -> hard error, not a "new host" prompt
    let kh = dir.join("other-type");
    let fake = PublicKey::from(KeyData::from(SkEd25519::new(Ed25519PublicKey([7; 32]), "ssh:")));
    known_hosts::learn_known_hosts_path(&opts.host, opts.port, &fake, &kh)?;
    let r = SshSession::connect(&opts, kh, Arc::new(NeverAsked)).await;
    check!(matches!(r, Err(Error::HostKeyTypeChanged { .. })), "pinned {} vs offered key: {}", fake.algorithm(), r.err().map(|e| e.to_string()).unwrap_or_default());

    // 3. server's RSA key pinned -> RSA is negotiated, no alarm
    if let Some(line) = a.get(5) {
        let kh = dir.join("rsa");
        let rsa = PublicKey::from_openssh(line.trim())?;
        known_hosts::learn_known_hosts_path(&opts.host, opts.port, &rsa, &kh)?;
        let r = SshSession::connect(&opts, kh, Arc::new(NeverAsked)).await;
        check!(r.is_ok(), "RSA-pinned host negotiates RSA first: {:?}", r.as_ref().err().map(|e| e.to_string()));
        r?.disconnect().await?;
    }

    std::fs::remove_dir_all(&dir).ok();
    println!("all host-key checks passed");
    Ok(())
}
