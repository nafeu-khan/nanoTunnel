//! One SSH connection per server. Everything else (terminals, SFTP, metrics,
//! log streams) is a *channel* multiplexed over it, so the server pays for one
//! TCP connection and one key exchange no matter how many tabs are open.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use russh::client::{self, Handle};
use russh::keys::{PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde::Deserialize;
use tokio::sync::OnceCell;

use crate::hostkey::{self, HostKeyPrompt};
use crate::terminal::Terminal;
use crate::{Error, Result};

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Auth {
    Password { password: String },
    /// Path to an OpenSSH/PEM private key file.
    KeyFile { path: PathBuf, passphrase: Option<String> },
    /// Private key contents (e.g. loaded from the OS keychain).
    KeyPem { pem: String, passphrase: Option<String> },
    /// Keys held by a running SSH agent (ssh-agent, gpg-agent, 1Password,
    /// Windows OpenSSH agent or Pageant). The private key never enters this app.
    Agent,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ConnectOptions {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout_secs: u64,
    /// SSH-level keepalive. Kept long on purpose: each one wakes sshd.
    #[serde(default = "default_keepalive")]
    pub keepalive_secs: u64,
}

fn default_port() -> u16 {
    22
}
fn default_connect_timeout() -> u64 {
    15
}
fn default_keepalive() -> u64 {
    45
}

pub(crate) struct ClientHandler {
    host: String,
    port: u16,
    known_hosts: PathBuf,
    prompt: Arc<dyn HostKeyPrompt>,
}

impl client::Handler for ClientHandler {
    type Error = Error;

    async fn check_server_key(&mut self, server_key: &PublicKeyOrCertificate) -> Result<bool> {
        let key = match server_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            // Host certificates: pin the certified key itself (CA trust is future work).
            PublicKeyOrCertificate::Certificate(cert) => PublicKey::new(cert.public_key().clone(), ""),
        };
        hostkey::verify(&self.host, self.port, &key, &self.known_hosts, &*self.prompt).await
    }
}

/// A live, authenticated connection to one server. Cheap to clone.
#[derive(Clone)]
pub struct SshSession {
    inner: Arc<Inner>,
}

struct Inner {
    handle: Handle<ClientHandler>,
    sftp: OnceCell<Arc<SftpSession>>,
    /// uid → user name, from the server's /etc/passwd (read once, over SFTP).
    users: OnceCell<std::collections::HashMap<u32, String>>,
    label: String,
    /// The jump host this connection runs through, kept alive as long as we are.
    _via: Option<SshSession>,
}

impl SshSession {
    pub async fn connect(
        opts: &ConnectOptions,
        known_hosts: PathBuf,
        prompt: Arc<dyn HostKeyPrompt>,
    ) -> Result<Self> {
        Self::connect_via(opts, known_hosts, prompt, None).await
    }

    /// Like [`connect`](Self::connect), but when `via` is given the TCP
    /// connection is opened *from that server* (like `ssh -J`): only the jump
    /// host needs to be reachable from here. The target's host key is still
    /// verified end to end; the jump host only relays encrypted bytes.
    pub async fn connect_via(
        opts: &ConnectOptions,
        known_hosts: PathBuf,
        prompt: Arc<dyn HostKeyPrompt>,
        via: Option<&SshSession>,
    ) -> Result<Self> {
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(opts.keepalive_secs)),
            keepalive_max: 3,
            nodelay: true, // terminal keystrokes should not wait for Nagle
            preferred: hostkey::preferred_for(&opts.host, opts.port, &known_hosts),
            ..Default::default()
        });
        let handler = ClientHandler { host: opts.host.clone(), port: opts.port, known_hosts, prompt };

        let timeout = Duration::from_secs(opts.connect_timeout_secs);
        let mut handle = match via {
            None => {
                let fut = client::connect(config, (opts.host.as_str(), opts.port), handler);
                tokio::time::timeout(timeout, fut).await.map_err(|_| Error::Timeout)??
            }
            Some(jump) => {
                let fut = async {
                    let ch = jump.open_direct_tcpip(&opts.host, opts.port, "127.0.0.1", 0).await.map_err(|e| {
                        Error::Jump(format!("{} could not reach {}:{}: {e}", jump.label(), opts.host, opts.port))
                    })?;
                    client::connect_stream(config, ch.into_stream(), handler).await
                };
                tokio::time::timeout(timeout, fut).await.map_err(|_| Error::Timeout)??
            }
        };

        let ok = match &opts.auth {
            Auth::Password { password } => {
                handle.authenticate_password(&opts.user, password).await?.success()
            }
            Auth::KeyFile { path, passphrase } => {
                let key = russh::keys::load_secret_key(expand_tilde(path), passphrase.as_deref())?;
                auth_key(&mut handle, &opts.user, key).await?
            }
            Auth::KeyPem { pem, passphrase } => {
                let key = russh::keys::decode_secret_key(pem, passphrase.as_deref())?;
                auth_key(&mut handle, &opts.user, key).await?
            }
            Auth::Agent => auth_agent(&mut handle, &opts.user).await?,
        };
        if !ok {
            return Err(Error::AuthFailed);
        }

        Ok(Self {
            inner: Arc::new(Inner {
                handle,
                sftp: OnceCell::new(),
                users: OnceCell::new(),
                label: match via {
                    None => format!("{}@{}:{}", opts.user, opts.host, opts.port),
                    Some(j) => format!("{}@{}:{} via {}", opts.user, opts.host, opts.port, j.label()),
                },
                _via: via.cloned(),
            }),
        })
    }

    pub fn label(&self) -> &str {
        &self.inner.label
    }

    pub fn is_closed(&self) -> bool {
        self.inner.handle.is_closed()
    }

    /// The single shared SFTP channel (one long-lived `sftp-server` process on
    /// the remote). Used by the file manager *and* the metrics poller.
    pub async fn sftp(&self) -> Result<Arc<SftpSession>> {
        self.inner
            .sftp
            .get_or_try_init(|| async {
                let ch = self.inner.handle.channel_open_session().await?;
                ch.request_subsystem(true, "sftp").await?;
                let sftp = SftpSession::new(ch.into_stream()).await?;
                Ok::<_, Error>(Arc::new(sftp))
            })
            .await
            .cloned()
    }

    /// Maps numeric owners to names. SFTP v3 only sends uids; an unreadable
    /// passwd file (or LDAP users) simply leaves the number.
    pub(crate) async fn user_names(&self) -> &std::collections::HashMap<u32, String> {
        self.inner
            .users
            .get_or_init(|| async {
                let Ok(sftp) = self.sftp().await else { return Default::default() };
                match sftp.read("/etc/passwd").await {
                    Ok(b) => crate::files::parse_passwd(&String::from_utf8_lossy(&b)),
                    Err(_) => Default::default(),
                }
            })
            .await
    }

    /// Interactive shell with a PTY.
    pub async fn open_terminal(&self, cols: u32, rows: u32) -> Result<Terminal> {
        self.open_terminal_cmd(cols, rows, None).await
    }

    /// A PTY running `command` (e.g. a tmux attach script) instead of the
    /// login shell; `None` is the plain interactive shell.
    pub async fn open_terminal_cmd(&self, cols: u32, rows: u32, command: Option<&str>) -> Result<Terminal> {
        let ch = self.inner.handle.channel_open_session().await?;
        ch.request_pty(true, "xterm-256color", cols, rows, 0, 0, &[]).await?;
        match command {
            None => ch.request_shell(true).await?,
            Some(cmd) => ch.exec(true, cmd).await?,
        }
        Ok(Terminal::new(ch))
    }

    pub(crate) async fn open_exec(&self, command: &str) -> Result<russh::Channel<client::Msg>> {
        let ch = self.inner.handle.channel_open_session().await?;
        ch.exec(true, command).await?;
        Ok(ch)
    }

    pub(crate) async fn open_direct_tcpip(
        &self,
        host: &str,
        port: u16,
        from_ip: &str,
        from_port: u16,
    ) -> Result<russh::Channel<client::Msg>> {
        Ok(self.inner.handle.channel_open_direct_tcpip(host, port as u32, from_ip, from_port as u32).await?)
    }

    /// Run a command to completion and capture stdout. For on-demand actions
    /// only (never on a timer: each call starts a process on the server).
    pub async fn exec_capture(&self, command: &str) -> Result<(Option<u32>, Vec<u8>)> {
        let mut ch = self.open_exec(command).await?;
        let (mut out, mut code) = (Vec::new(), None);
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                _ => {}
            }
        }
        Ok((code, out))
    }

    pub async fn disconnect(&self) -> Result<()> {
        self.inner.handle.disconnect(Disconnect::ByApplication, "", "en").await?;
        Ok(())
    }
}

async fn auth_key(handle: &mut Handle<ClientHandler>, user: &str, key: russh::keys::PrivateKey) -> Result<bool> {
    let hash = handle.best_supported_rsa_hash().await?.flatten();
    Ok(handle
        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
        .await?
        .success())
}

/// Servers usually allow ~6 attempts (MaxAuthTries) for *all* methods, so an
/// agent full of keys must not use them all up.
const MAX_AGENT_KEYS: usize = 5;

type Agent = russh::keys::agent::client::AgentClient<Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin>>;

#[cfg(unix)]
async fn connect_agent() -> Result<Agent> {
    use russh::keys::agent::client::AgentClient;
    match AgentClient::connect_env().await {
        Ok(a) => Ok(a.dynamic()),
        Err(russh::keys::Error::EnvVar(_)) => Err(Error::Agent("no SSH agent running (SSH_AUTH_SOCK is not set)".into())),
        Err(e) => Err(Error::Agent(format!("cannot reach the SSH agent: {e}"))),
    }
}

#[cfg(windows)]
async fn connect_agent() -> Result<Agent> {
    use russh::keys::agent::client::AgentClient;
    // The Windows OpenSSH agent service first, then PuTTY's Pageant.
    if let Ok(a) = AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await {
        return Ok(a.dynamic());
    }
    match AgentClient::connect_pageant().await {
        Ok(a) => Ok(a.dynamic()),
        Err(_) => Err(Error::Agent("no SSH agent running (start the OpenSSH Authentication Agent service or Pageant)".into())),
    }
}

#[cfg(not(any(unix, windows)))]
async fn connect_agent() -> Result<Agent> {
    Err(Error::Agent("SSH agents are not supported on this platform".into()))
}

async fn auth_agent(handle: &mut Handle<ClientHandler>, user: &str) -> Result<bool> {
    use russh::keys::agent::AgentIdentity;
    let mut agent = connect_agent().await?;
    let ids = agent.request_identities().await?;
    if ids.is_empty() {
        return Err(Error::Agent("the SSH agent has no keys loaded (add one with ssh-add)".into()));
    }
    let hash = handle.best_supported_rsa_hash().await?.flatten();
    for id in ids.iter().take(MAX_AGENT_KEYS) {
        let r = match id {
            AgentIdentity::PublicKey { key, .. } => handle.authenticate_publickey_with(user, key.clone(), hash, &mut agent).await,
            AgentIdentity::Certificate { certificate, .. } => {
                handle.authenticate_certificate_with(user, certificate.clone(), hash, &mut agent).await
            }
        };
        match r {
            Ok(r) if r.success() => return Ok(true),
            Ok(_) => {}
            // e.g. the agent asked the user to confirm and they declined: try the next key.
            Err(e) => tracing::debug!("agent key rejected: {e}"),
        }
    }
    Ok(false)
}

/// `~/.ssh/id_ed25519` → `/home/me/.ssh/id_ed25519` (HOME, or USERPROFILE on Windows).
fn expand_tilde(p: &std::path::Path) -> PathBuf {
    if let Ok(rest) = p.strip_prefix("~") {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(rest);
        }
    }
    p.to_path_buf()
}
