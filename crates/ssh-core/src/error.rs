#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("ssh: {0}")]
    Ssh(#[from] russh::Error),
    #[error("key: {0}")]
    Key(#[from] russh::keys::Error),
    #[error("{}", sftp_message(.0))]
    Sftp(#[from] russh_sftp::client::error::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Parse(#[from] metrics_core::ParseError),

    #[error("authentication failed")]
    AuthFailed,
    #[error("ssh agent: {0}")]
    Agent(String),
    #[error("jump host: {0}")]
    Jump(String),
    #[error("{0}")]
    Tunnel(String),
    #[error(
        "HOST KEY CHANGED for {host}:{port} (known_hosts line {line}). \
         New fingerprint {fingerprint}. This may be a man-in-the-middle attack; \
         remove the old entry only if you know why the key changed."
    )]
    HostKeyChanged { host: String, port: u16, line: usize, fingerprint: String },
    #[error("host key for {0} was not trusted")]
    HostKeyRejected(String),
    #[error("connection timed out")]
    Timeout,
    #[error("remote side closed the channel")]
    ChannelClosed,
    #[error("metrics unavailable: {0}")]
    MetricsUnavailable(String),
    #[error("invalid file name: {0:?}")]
    InvalidName(String),
    #[error("{0} already exists")]
    Exists(String),
    #[error("file is too large to edit here ({0} bytes)")]
    TooLarge(u64),
    #[error("file is not UTF-8 text")]
    NotText,
    #[error("{0} is not a regular file")]
    NotRegular(String),
    #[error("{0} was replaced or moved since it was opened; reopen it before saving")]
    Changed(String),
    /// A bulk file action refused a target (e.g. deleting `/` or the home folder).
    #[error("refused: {0}")]
    Refused(String),
    #[error(
        "HOST KEY TYPE CHANGED for {host}:{port}: a {known} key is already trusted (known_hosts line {line}) \
         but the server now offers {offered} {fingerprint}. This may be a man-in-the-middle attack; \
         remove the old entry only if you know why the key changed."
    )]
    HostKeyTypeChanged { host: String, port: u16, line: usize, known: String, offered: String, fingerprint: String },
    /// FTP / FTPS (ftp module): the server's reply or a transport error, readable as is.
    #[error("{0}")]
    Ftp(String),
    /// FTPS certificate that failed validation and is not trusted by the user (yet).
    #[error("the FTPS certificate of {host}:{port} is not trusted ({reason}). SHA-256 fingerprint {fingerprint}")]
    CertUntrusted { host: String, port: u16, fingerprint: String, reason: String, changed: bool },
    /// Files → Extract (archive module): a readable reason, shown as is.
    #[error("{0}")]
    Archive(String),
    /// A transfer stopped by the user ([`crate::files::Cancel`]).
    #[error("cancelled")]
    Cancelled,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// OpenSSH often sends the same text as status and message
/// ("Permission denied: Permission denied"); show it once.
fn sftp_message(e: &russh_sftp::client::error::Error) -> String {
    let s = e.to_string();
    match s.split_once(": ") {
        Some((a, b)) if a == b => a.to_string(),
        _ => s,
    }
}
