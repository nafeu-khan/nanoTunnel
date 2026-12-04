//! Port forwarding over the server's existing SSH connection, three kinds:
//!
//! * **local** (`ssh -L`): connections to a port on this computer are carried
//!   to `remote_host:remote_port` as seen *from the server* (e.g. a database
//!   listening only on the server's localhost).
//! * **remote** (`ssh -R`): the *server* listens on `bind_host:local_port` and
//!   each connection to it is carried back here, to `remote_host:remote_port`
//!   as seen *from this computer*.
//! * **dynamic** (`ssh -D`): a SOCKS5 proxy on this computer; every proxied
//!   connection leaves from the server.
//!
//! The field names are kept from the first (local-only) version so saved
//! tunnels still load: `bind_host`/`local_port` is always the *listening* side,
//! `remote_host`/`remote_port` always the *target*.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::Msg;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::{JoinHandle, JoinSet};

use crate::{Error, Result, SshSession};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelKind {
    /// ssh -L (the only kind older versions saved, hence the default).
    #[default]
    Local,
    /// ssh -R
    Remote,
    /// ssh -D (SOCKS5)
    Dynamic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelSpec {
    #[serde(default)]
    pub kind: TunnelKind,
    /// Address to listen on: on this computer for local/dynamic, on the server
    /// for remote. Default `127.0.0.1` (only this computer / only the server).
    #[serde(default = "default_bind")]
    pub bind_host: String,
    /// Port to listen on (see `bind_host`). 0 = pick a free port.
    pub local_port: u16,
    /// Target host: as seen from the server (local), from this computer
    /// (remote); unused for dynamic.
    #[serde(default)]
    pub remote_host: String,
    #[serde(default)]
    pub remote_port: u16,
    /// Start this saved tunnel right after connecting (and after a reconnect).
    #[serde(default)]
    pub auto_start: bool,
}

fn default_bind() -> String {
    "127.0.0.1".into()
}

#[derive(Debug, Default)]
pub struct TunnelStats {
    pub active: AtomicU32,
    pub total: AtomicU64,
    pub bytes_out: AtomicU64,
    pub bytes_in: AtomicU64,
    /// Connections that could not be opened (server refused the target, target
    /// unreachable from here for remote forwards, bad SOCKS request…).
    pub failed: AtomicU32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub spec: TunnelSpec,
    /// The actual listening address (resolved port when 0 was requested). For
    /// remote forwards this is an address *on the server*.
    pub local: String,
    pub active: u32,
    pub total: u64,
    pub bytes_out: u64,
    pub bytes_in: u64,
    pub failed: u32,
}

/// Remote-forward connections the server opens to us, routed by the port the
/// server listens on. Shared between the session's handler and its tunnels.
pub(crate) type ForwardedConn = (russh::Channel<Msg>, String);
#[derive(Clone, Default)]
pub(crate) struct RemoteForwards(Arc<Mutex<HashMap<u32, mpsc::UnboundedSender<ForwardedConn>>>>);

impl std::ops::Deref for RemoteForwards {
    type Target = Mutex<HashMap<u32, mpsc::UnboundedSender<ForwardedConn>>>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// A running tunnel. Dropping it stops listening and closes its connections.
pub struct Tunnel {
    spec: TunnelSpec,
    local: SocketAddr,
    listen: String,
    stats: Arc<TunnelStats>,
    task: JoinHandle<()>,
    /// Remote forwards: cancel the listener on the server when stopped.
    cancel: Option<(SshSession, String, u32)>,
}

impl Tunnel {
    /// The listening address. For a remote forward this is the address the
    /// *server* listens on (its port is the one the server assigned).
    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    pub fn status(&self) -> TunnelStatus {
        let s = &self.stats;
        TunnelStatus {
            spec: self.spec.clone(),
            local: self.listen.clone(),
            active: s.active.load(Ordering::Relaxed),
            total: s.total.load(Ordering::Relaxed),
            bytes_out: s.bytes_out.load(Ordering::Relaxed),
            bytes_in: s.bytes_in.load(Ordering::Relaxed),
            failed: s.failed.load(Ordering::Relaxed),
        }
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        // Aborting the accept loop drops its JoinSet, which aborts every connection.
        self.task.abort();
        if let Some((session, addr, port)) = self.cancel.take() {
            session.remote_forwards().lock().unwrap().remove(&port);
            if !session.is_closed() {
                if let Ok(rt) = tokio::runtime::Handle::try_current() {
                    rt.spawn(async move {
                        let _ = session.handle().cancel_tcpip_forward(addr, port).await;
                    });
                }
            }
        }
    }
}

/// Accept errors (e.g. too many open files) are usually transient but would
/// make the loop spin at 100% CPU if retried at once: back off, up to 1 s.
struct Backoff(u64);

impl Backoff {
    async fn wait(&mut self) {
        self.0 = (self.0 * 2).clamp(10, 1000);
        tokio::time::sleep(Duration::from_millis(self.0)).await;
    }
    fn reset(&mut self) {
        self.0 = 0;
    }
}

impl SshSession {
    /// Starts a tunnel of any kind.
    pub async fn start_tunnel(&self, spec: TunnelSpec) -> Result<Tunnel> {
        match spec.kind {
            TunnelKind::Local => self.forward_local(spec).await,
            TunnelKind::Remote => self.forward_remote(spec).await,
            TunnelKind::Dynamic => self.forward_dynamic(spec).await,
        }
    }

    pub async fn forward_local(&self, spec: TunnelSpec) -> Result<Tunnel> {
        self.listen_local(spec, |session, st, spec, sock, peer| async move {
            let ch = match session
                .open_direct_tcpip(&spec.remote_host, spec.remote_port, &peer.ip().to_string(), peer.port())
                .await
            {
                Ok(ch) => ch,
                Err(e) => {
                    st.failed.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!("tunnel to {}:{} refused: {e}", spec.remote_host, spec.remote_port);
                    return;
                }
            };
            pipe(sock, ch, &st).await;
        })
        .await
    }

    /// SOCKS5 proxy (CONNECT only, no authentication): each client names its
    /// target (IPv4, IPv6 or a domain name, resolved by the server) and gets
    /// its own `direct-tcpip` channel.
    pub async fn forward_dynamic(&self, spec: TunnelSpec) -> Result<Tunnel> {
        self.listen_local(spec, |session, st, _spec, mut sock, peer| async move {
            let target = match tokio::time::timeout(Duration::from_secs(10), socks5_request(&mut sock)).await {
                Ok(Ok(t)) => t,
                Ok(Err(e)) => {
                    st.failed.fetch_add(1, Ordering::Relaxed);
                    tracing::debug!("socks request from {peer}: {e}");
                    return;
                }
                Err(_) => return, // client never finished the handshake
            };
            let ch = match session.open_direct_tcpip(&target.0, target.1, &peer.ip().to_string(), peer.port()).await {
                Ok(ch) => ch,
                Err(e) => {
                    st.failed.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!("socks to {}:{} refused: {e}", target.0, target.1);
                    // 0x05 = connection refused (the server could not reach it).
                    let _ = sock.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).await;
                    return;
                }
            };
            // Success; the bound address is not meaningful here (zeros, as OpenSSH sends).
            if sock.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.is_err() {
                return;
            }
            pipe(sock, ch, &st).await;
        })
        .await
    }

    /// Asks the server to listen (ssh -R). Connections arrive as
    /// `forwarded-tcpip` channels (see `ClientHandler`) and are connected to
    /// `remote_host:remote_port` from this computer. Servers with
    /// `GatewayPorts no` (the default) bind loopback whatever `bind_host` says.
    pub async fn forward_remote(&self, spec: TunnelSpec) -> Result<Tunnel> {
        if spec.remote_host.is_empty() || spec.remote_port == 0 {
            return Err(Error::Tunnel("remote forward needs a target host and port on this computer".into()));
        }
        let got = self
            .handle()
            .tcpip_forward(spec.bind_host.clone(), spec.local_port as u32)
            .await
            .map_err(|e| match e {
                russh::Error::RequestDenied => Error::Tunnel(format!(
                    "the server refused to listen on {}:{} (port in use, below 1024, or AllowTcpForwarding off)",
                    spec.bind_host, spec.local_port
                )),
                e => e.into(),
            })?;
        // The reply carries the port only when 0 (= "pick one") was requested.
        let port = if spec.local_port == 0 { got } else { spec.local_port as u32 };
        let (tx, mut rx) = mpsc::unbounded_channel::<ForwardedConn>();
        self.remote_forwards().lock().unwrap().insert(port, tx);

        let stats = Arc::new(TunnelStats::default());
        let (st, s2) = (stats.clone(), spec.clone());
        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            loop {
                let (ch, origin) = tokio::select! {
                    m = rx.recv() => match m { Some(v) => v, None => break },
                    Some(_) = conns.join_next(), if !conns.is_empty() => continue,
                };
                let (st, s2) = (st.clone(), s2.clone());
                conns.spawn(async move {
                    let sock = match TcpStream::connect((s2.remote_host.as_str(), s2.remote_port)).await {
                        Ok(s) => s,
                        Err(e) => {
                            st.failed.fetch_add(1, Ordering::Relaxed);
                            tracing::warn!("remote forward from {origin} to {}:{}: {e}", s2.remote_host, s2.remote_port);
                            let _ = ch.close().await;
                            return;
                        }
                    };
                    let _ = sock.set_nodelay(true);
                    pipe(sock, ch, &st).await;
                });
            }
        });
        let local = SocketAddr::new(spec.bind_host.parse().unwrap_or([127, 0, 0, 1].into()), port as u16);
        let listen = format!("{}:{port}", spec.bind_host);
        Ok(Tunnel { cancel: Some((self.clone(), spec.bind_host.clone(), port)), spec, local, listen, stats, task })
    }

    /// Listens on this computer; `handle` serves each accepted connection.
    async fn listen_local<F, Fut>(&self, spec: TunnelSpec, handle: F) -> Result<Tunnel>
    where
        F: Fn(SshSession, Arc<TunnelStats>, TunnelSpec, TcpStream, SocketAddr) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind((spec.bind_host.as_str(), spec.local_port)).await?;
        let local = listener.local_addr()?;
        let stats = Arc::new(TunnelStats::default());
        let (session, st, s2) = (self.clone(), stats.clone(), spec.clone());

        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            let mut backoff = Backoff(0);
            loop {
                let (sock, peer) = tokio::select! {
                    r = listener.accept() => match r {
                        Ok(v) => { backoff.reset(); v }
                        Err(e) => {
                            tracing::warn!("tunnel accept: {e}");
                            backoff.wait().await;
                            continue;
                        }
                    },
                    // Reap finished connections so the set doesn't grow forever.
                    Some(_) = conns.join_next(), if !conns.is_empty() => continue,
                };
                if session.is_closed() {
                    break;
                }
                let _ = sock.set_nodelay(true);
                conns.spawn(handle(session.clone(), st.clone(), s2.clone(), sock, peer));
            }
        });
        Ok(Tunnel { spec, local, listen: local.to_string(), stats, task, cancel: None })
    }
}

/// Copies both ways between a local socket and a channel, counting bytes.
async fn pipe(sock: TcpStream, ch: russh::Channel<Msg>, st: &Arc<TunnelStats>) {
    st.active.fetch_add(1, Ordering::Relaxed);
    st.total.fetch_add(1, Ordering::Relaxed);
    let mut stream = ch.into_stream();
    // Counted as bytes move, so long-lived and abruptly closed
    // connections show real numbers too.
    let mut sock = Counted { inner: sock, stats: st.clone() };
    let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
    st.active.fetch_sub(1, Ordering::Relaxed);
}

/// SOCKS5 greeting + request (RFC 1928). Returns the target, or answers the
/// client with the matching error and fails.
async fn socks5_request(sock: &mut TcpStream) -> std::io::Result<(String, u16)> {
    use std::io::{Error as IoError, ErrorKind};
    let bad = |m: &str| IoError::new(ErrorKind::InvalidData, m.to_string());
    let mut head = [0u8; 2];
    sock.read_exact(&mut head).await?;
    if head[0] != 5 {
        return Err(bad("not SOCKS5"));
    }
    let mut methods = vec![0u8; head[1] as usize];
    sock.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        sock.write_all(&[5, 0xFF]).await?; // no acceptable method: we only do "no auth"
        return Err(bad("client wants authentication"));
    }
    sock.write_all(&[5, 0]).await?;

    let mut req = [0u8; 4];
    sock.read_exact(&mut req).await?;
    let reply = |code: u8| [5, code, 0, 1, 0, 0, 0, 0, 0, 0];
    if req[0] != 5 {
        return Err(bad("bad request version"));
    }
    if req[1] != 1 {
        sock.write_all(&reply(7)).await?; // command not supported (BIND / UDP)
        return Err(bad("only CONNECT is supported"));
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            sock.read_exact(&mut a).await?;
            std::net::Ipv4Addr::from(a).to_string()
        }
        3 => {
            let len = sock.read_u8().await? as usize;
            let mut name = vec![0u8; len];
            sock.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| bad("bad domain name"))?
        }
        4 => {
            let mut a = [0u8; 16];
            sock.read_exact(&mut a).await?;
            std::net::Ipv6Addr::from(a).to_string()
        }
        _ => {
            sock.write_all(&reply(8)).await?; // address type not supported
            return Err(bad("bad address type"));
        }
    };
    let port = sock.read_u16().await?;
    Ok((host, port))
}

/// The local socket, counting bytes read (→ server) and written (← server).
struct Counted {
    inner: TcpStream,
    stats: Arc<TunnelStats>,
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let r = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        let n = (buf.filled().len() - before) as u64;
        self.stats.bytes_out.fetch_add(n, Ordering::Relaxed);
        r
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let r = std::pin::Pin::new(&mut self.inner).poll_write(cx, buf);
        if let std::task::Poll::Ready(Ok(n)) = r {
            self.stats.bytes_in.fetch_add(n as u64, Ordering::Relaxed);
        }
        r
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_saved_specs_still_load() {
        let s: TunnelSpec =
            serde_json::from_str(r#"{"bindHost":"127.0.0.1","localPort":5433,"remoteHost":"127.0.0.1","remotePort":5432}"#).unwrap();
        assert_eq!(s.kind, TunnelKind::Local);
        assert!(!s.auto_start);
        let d: TunnelSpec = serde_json::from_str(r#"{"kind":"dynamic","localPort":1080,"autoStart":true}"#).unwrap();
        assert_eq!(d.kind, TunnelKind::Dynamic);
        assert_eq!(d.bind_host, "127.0.0.1");
        assert!(d.auto_start);
        assert_eq!(serde_json::to_value(TunnelKind::Remote).unwrap(), "remote");
    }

    #[tokio::test]
    async fn socks5_parses_domain_ipv4_ipv6() {
        async fn ask(req: Vec<u8>) -> std::io::Result<(String, u16)> {
            let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = l.local_addr().unwrap();
            let c = tokio::spawn(async move {
                let mut c = TcpStream::connect(addr).await.unwrap();
                c.write_all(&[5, 1, 0]).await.unwrap();
                let mut r = [0u8; 2];
                c.read_exact(&mut r).await.unwrap();
                assert_eq!(r, [5, 0]);
                c.write_all(&req).await.unwrap();
                c
            });
            let (mut s, _) = l.accept().await.unwrap();
            let r = socks5_request(&mut s).await;
            drop(c.await);
            r
        }
        let mut dom = vec![5, 1, 0, 3, 9];
        dom.extend_from_slice(b"localhost");
        dom.extend_from_slice(&80u16.to_be_bytes());
        assert_eq!(ask(dom).await.unwrap(), ("localhost".into(), 80));
        assert_eq!(ask(vec![5, 1, 0, 1, 10, 0, 0, 1, 0x1f, 0x90]).await.unwrap(), ("10.0.0.1".into(), 8080));
        let mut v6 = vec![5, 1, 0, 4];
        v6.extend_from_slice(&std::net::Ipv6Addr::LOCALHOST.octets());
        v6.extend_from_slice(&22u16.to_be_bytes());
        assert_eq!(ask(v6).await.unwrap(), ("::1".into(), 22));
        assert!(ask(vec![5, 2, 0, 1, 1, 2, 3, 4, 0, 1]).await.is_err()); // BIND
    }
}
