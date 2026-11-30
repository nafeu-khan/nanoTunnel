//! Local port forwarding (like `ssh -L`): connections to a local port are
//! carried over the server's existing SSH connection to `remote_host:remote_port`
//! as seen *from the server* (e.g. a database listening only on its localhost).

use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};

use crate::{Result, SshSession};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelSpec {
    /// Local address to listen on. Default `127.0.0.1` (this computer only).
    #[serde(default = "default_bind")]
    pub bind_host: String,
    /// 0 = pick a free port.
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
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
    /// Connections the server refused to open (target unreachable, forwarding disabled…).
    pub failed: AtomicU32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatus {
    pub spec: TunnelSpec,
    /// The actual listening address (resolved port when 0 was requested).
    pub local: String,
    pub active: u32,
    pub total: u64,
    pub bytes_out: u64,
    pub bytes_in: u64,
    pub failed: u32,
}

/// A running tunnel. Dropping it stops listening and closes its connections.
pub struct Tunnel {
    spec: TunnelSpec,
    local: SocketAddr,
    stats: Arc<TunnelStats>,
    task: JoinHandle<()>,
}

impl Tunnel {
    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    pub fn status(&self) -> TunnelStatus {
        let s = &self.stats;
        TunnelStatus {
            spec: self.spec.clone(),
            local: self.local.to_string(),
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
    }
}

impl SshSession {
    pub async fn forward_local(&self, spec: TunnelSpec) -> Result<Tunnel> {
        let listener = TcpListener::bind((spec.bind_host.as_str(), spec.local_port)).await?;
        let local = listener.local_addr()?;
        let stats = Arc::new(TunnelStats::default());
        let (session, st, s2) = (self.clone(), stats.clone(), spec.clone());

        let task = tokio::spawn(async move {
            let mut conns = JoinSet::new();
            loop {
                let (sock, peer) = tokio::select! {
                    r = listener.accept() => match r {
                        Ok(v) => v,
                        Err(e) => { tracing::warn!("tunnel accept: {e}"); continue; }
                    },
                    // Reap finished connections so the set doesn't grow forever.
                    Some(_) = conns.join_next(), if !conns.is_empty() => continue,
                };
                if session.is_closed() {
                    break;
                }
                let (session, st, s2) = (session.clone(), st.clone(), s2.clone());
                conns.spawn(async move {
                    let ch = match session
                        .open_direct_tcpip(&s2.remote_host, s2.remote_port, &peer.ip().to_string(), peer.port())
                        .await
                    {
                        Ok(ch) => ch,
                        Err(e) => {
                            st.failed.fetch_add(1, Ordering::Relaxed);
                            tracing::warn!("tunnel to {}:{} refused: {e}", s2.remote_host, s2.remote_port);
                            return;
                        }
                    };
                    st.active.fetch_add(1, Ordering::Relaxed);
                    st.total.fetch_add(1, Ordering::Relaxed);
                    let mut stream = ch.into_stream();
                    // Counted as bytes move, so long-lived and abruptly closed
                    // connections show real numbers too.
                    let mut sock = Counted { inner: sock, stats: st.clone() };
                    let _ = tokio::io::copy_bidirectional(&mut sock, &mut stream).await;
                    st.active.fetch_sub(1, Ordering::Relaxed);
                });
            }
        });
        Ok(Tunnel { spec, local, stats, task })
    }
}

/// The local socket, counting bytes read (→ server) and written (← server).
struct Counted {
    inner: tokio::net::TcpStream,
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
