//! Remote (-R) and SOCKS (-D) forwarding and drop detection against a real sshd.
//! Skipped unless NT_TEST_SSH=host:port is set (user dev, password dev; see dev/sshd/run.sh):
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222" dev/run.sh cargo test -p ssh-core --test connectivity

use std::sync::Arc;
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::tunnel::{TunnelKind, TunnelSpec};
use ssh_core::{Auth, ConnectOptions, SshSession};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn connect() -> Option<SshSession> {
    let target = std::env::var("NT_TEST_SSH").ok()?;
    let (host, port) = target.rsplit_once(':').expect("NT_TEST_SSH=host:port");
    let opts = ConnectOptions {
        host: host.into(),
        port: port.parse().unwrap(),
        user: "dev".into(),
        auth: Auth::Password { password: "dev".into() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-connectivity-kh");
    Some(SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await.expect("connect"))
}

fn spec(kind: TunnelKind, port: u16, host: &str, rport: u16) -> TunnelSpec {
    TunnelSpec { kind, bind_host: "127.0.0.1".into(), local_port: port, remote_host: host.into(), remote_port: rport, auto_start: false }
}

/// A one-shot HTTP server on this side.
async fn http_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let ok = buf[..n].starts_with(b"GET /hello ");
                let body = if ok { "hello through the tunnel" } else { "bad request" };
                let _ = s
                    .write_all(format!("HTTP/1.0 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes())
                    .await;
            });
        }
    });
    port
}

/// SOCKS5 CONNECT by domain name; returns the reply code.
async fn socks_connect(proxy: std::net::SocketAddr, host: &str, port: u16) -> (TcpStream, u8) {
    let mut s = TcpStream::connect(proxy).await.unwrap();
    s.write_all(&[5, 1, 0]).await.unwrap();
    let mut r = [0u8; 2];
    s.read_exact(&mut r).await.unwrap();
    assert_eq!(r, [5, 0]);
    let mut req = vec![5, 1, 0, 3, host.len() as u8];
    req.extend_from_slice(host.as_bytes());
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.unwrap();
    (s, rep[1])
}

#[tokio::test]
async fn remote_and_socks_forwarding() {
    let Some(s) = connect().await else { return eprintln!("NT_TEST_SSH not set: skipped") };
    let http = http_server().await;

    // -R: the server listens on its loopback (port picked by the server) → our HTTP server.
    let r = s.start_tunnel(spec(TunnelKind::Remote, 0, "127.0.0.1", http)).await.expect("remote forward");
    let server_port = r.local_addr().port();
    assert_ne!(server_port, 0);

    // -D: SOCKS proxy here; ask it (by domain name, resolved on the server) for the
    // server's forwarded port, so the request goes out over -D and back in over -R.
    let d = s.start_tunnel(spec(TunnelKind::Dynamic, 0, "", 0)).await.expect("socks");
    let (mut c, code) = socks_connect(d.local_addr(), "localhost", server_port).await;
    assert_eq!(code, 0, "socks connect failed");
    c.write_all(b"GET /hello HTTP/1.0\r\nHost: x\r\n\r\n").await.unwrap();
    let mut resp = String::new();
    tokio::time::timeout(Duration::from_secs(10), c.read_to_string(&mut resp)).await.unwrap().unwrap();
    assert!(resp.starts_with("HTTP/1.0 200") && resp.ends_with("hello through the tunnel"), "{resp:?}");

    // SOCKS by IPv4 to the server's own sshd: banner comes back.
    let (mut c, code) = socks_connect(d.local_addr(), "127.0.0.1", 22).await;
    assert_eq!(code, 0);
    let mut banner = [0u8; 8];
    c.read_exact(&mut banner).await.unwrap();
    assert_eq!(&banner, b"SSH-2.0-");

    // A port nothing listens on: SOCKS replies "connection refused" (5), counted as failed.
    let (_c, code) = socks_connect(d.local_addr(), "127.0.0.1", 1).await;
    assert_eq!(code, 5);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(d.status().failed, 1);
    assert!(r.status().total >= 1 && d.status().total >= 2);

    // Stopping the remote forward makes the server stop listening.
    drop(r);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_c, code) = socks_connect(d.local_addr(), "127.0.0.1", server_port).await;
    assert_eq!(code, 5, "server still listening after the remote forward was stopped");
}

#[tokio::test]
async fn closed_resolves_on_drop_and_disconnect() {
    let Some(s) = connect().await else { return };
    // Kill this connection's own sshd process on the server: like a network drop.
    let s2 = s.clone();
    tokio::spawn(async move { s2.exec_capture("kill -9 $PPID").await });
    tokio::time::timeout(Duration::from_secs(10), s.closed()).await.expect("drop not noticed");
    assert!(s.is_closed());

    let s = connect().await.unwrap(); // the server is fine: a reconnect works
    let other = connect().await.unwrap();
    assert!(!s.same(&other) && s.same(&s.clone()));
    s.disconnect().await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), s.closed()).await.expect("disconnect not noticed");
    assert!(!other.is_closed());
}
