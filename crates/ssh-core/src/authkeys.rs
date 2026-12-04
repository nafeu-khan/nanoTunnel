//! SSH key manager, server side: list, add (ssh-copy-id style) and remove
//! entries of `~/.ssh/authorized_keys`, plus ed25519 key generation.
//!
//! Rules this module keeps:
//! * it only touches `~/.ssh/authorized_keys` (and creates `~/.ssh` 0700 /
//!   the file 0600 when they are missing);
//! * adding only **appends** one line, and only when the key is not there yet;
//!   other lines are never rewritten;
//! * removing rewrites the file with exactly one line left out, after checking
//!   that line still says what the user saw; every other byte stays the same;
//! * everything runs on a user action only (one SFTP read, or one exec on
//!   servers without the SFTP subsystem). Nothing is polled.

use russh::keys::ssh_key::{Algorithm, HashAlg, LineEnding, PrivateKey, PublicKey};
use russh::ChannelMsg;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::Serialize;
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

use crate::sysinfo::sh_quote;
use crate::{Error, Result, SshSession};

/// Relative to the login directory (SFTP paths are relative to it).
pub const AUTH_KEYS: &str = ".ssh/authorized_keys";
const SSH_DIR: &str = ".ssh";
/// Refuse to handle absurd files (a normal one is a few KB).
const MAX_BYTES: usize = 1024 * 1024;

/// One line of authorized_keys, as shown in "Keys on this server".
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedKey {
    /// 0-based line number in the file (comments and blank lines count).
    pub line: usize,
    /// The exact line text, handed back on remove to prove it is still the same.
    pub raw: String,
    /// e.g. `ssh-ed25519`; `None` if the line could not be parsed.
    pub key_type: Option<String>,
    pub comment: String,
    /// `SHA256:…`, like `ssh-keygen -lf`.
    pub fingerprint: Option<String>,
    /// Leading options such as `from="…",command="…"`.
    pub options: Option<String>,
    /// This session logged in with this key.
    pub current: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerKeys {
    pub entries: Vec<AuthorizedKey>,
    /// The file does not exist yet.
    pub missing: bool,
    /// Fingerprint of the key this session authenticated with (`None`: password login).
    pub session_key: Option<String>,
}

// ------------------------------------------------------------------ pure helpers

pub fn fingerprint(pk: &PublicKey) -> String {
    pk.fingerprint(HashAlg::Sha256).to_string()
}

/// `options` (with quoted spaces) and the rest of an authorized_keys line.
fn split_options(line: &str) -> Option<(&str, &str)> {
    let mut quoted = false;
    for (i, c) in line.char_indices() {
        match c {
            '"' => quoted = !quoted,
            ' ' | '\t' if !quoted => return Some((&line[..i], line[i..].trim_start())),
            _ => {}
        }
    }
    None
}

/// Parses `[options] type base64 [comment]`. `None` for comments, blank and broken lines.
pub fn parse_key_line(line: &str) -> Option<(Option<String>, PublicKey)> {
    let t = line.trim();
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    if let Ok(pk) = PublicKey::from_openssh(t) {
        return Some((None, pk));
    }
    let (opts, rest) = split_options(t)?;
    PublicKey::from_openssh(rest).ok().map(|pk| (Some(opts.to_string()), pk))
}

/// Lines of authorized_keys with their key details (comment/blank lines left out).
pub fn parse_authorized_keys(text: &str, session_key: Option<&PublicKey>) -> Vec<AuthorizedKey> {
    text.split('\n')
        .enumerate()
        .filter_map(|(i, raw)| {
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            let t = raw.trim();
            if t.is_empty() || t.starts_with('#') {
                return None;
            }
            Some(match parse_key_line(t) {
                Some((options, pk)) => AuthorizedKey {
                    line: i,
                    raw: raw.to_string(),
                    key_type: Some(pk.algorithm().as_str().to_string()),
                    comment: pk.comment().to_string(),
                    fingerprint: Some(fingerprint(&pk)),
                    options,
                    current: session_key.is_some_and(|k| k.key_data() == pk.key_data()),
                },
                None => AuthorizedKey {
                    line: i,
                    raw: raw.to_string(),
                    key_type: None,
                    comment: String::new(),
                    fingerprint: None,
                    options: None,
                    current: false,
                },
            })
        })
        .collect()
}

/// The key is already authorized (same key data, whatever its options or comment).
pub fn contains_key(text: &str, pk: &PublicKey) -> bool {
    text.lines().filter_map(parse_key_line).any(|(_, k)| k.key_data() == pk.key_data())
}

/// `text` with line `line` left out, if that line is still exactly `expected`.
/// All other bytes (line endings, a missing final newline) stay as they were.
pub fn without_line(text: &str, line: usize, expected: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut found = false;
    for (i, piece) in text.split_inclusive('\n').enumerate() {
        if i == line {
            let body = piece.strip_suffix('\n').unwrap_or(piece);
            let body = body.strip_suffix('\r').unwrap_or(body);
            if body != expected {
                return None;
            }
            found = true;
        } else {
            out.push_str(piece);
        }
    }
    found.then_some(out)
}

/// Checks a public key line pasted or read from a .pub file; returns it normalised
/// (`type base64 comment`, one line).
pub fn normalize_public_key(line: &str) -> Result<(PublicKey, String)> {
    let t = line.trim();
    if t.contains('\n') {
        return Err(other("a public key is a single line"));
    }
    let pk = PublicKey::from_openssh(t).map_err(|e| other(format!("not an OpenSSH public key: {e}")))?;
    let out = pk.to_openssh().map_err(|e| other(e.to_string()))?;
    Ok((pk, out))
}

/// What the key list shows for a public key line.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicKeyInfo {
    pub key_type: String,
    pub comment: String,
    pub fingerprint: String,
    /// Normalised `type base64 comment` line.
    pub public_key: String,
}

pub fn describe_public_key(line: &str) -> Result<PublicKeyInfo> {
    let (pk, public_key) = normalize_public_key(line)?;
    Ok(PublicKeyInfo {
        key_type: pk.algorithm().as_str().to_string(),
        comment: pk.comment().to_string(),
        fingerprint: fingerprint(&pk),
        public_key,
    })
}

/// `Some(true)` if an OpenSSH private key file is passphrase-protected; `None` if it can't be parsed
/// (e.g. an old PEM key).
pub fn private_key_encrypted(text: &str) -> Option<bool> {
    PrivateKey::from_openssh(text).ok().map(|k| k.is_encrypted())
}

/// A fresh ed25519 key pair in OpenSSH format: (private key file text, public key line).
/// With a passphrase the private key is encrypted the way `ssh-keygen` does
/// (bcrypt-pbkdf + aes256-ctr).
pub fn generate_ed25519(comment: &str, passphrase: Option<&str>) -> Result<(String, String)> {
    let mut rng = rand::rng();
    let mut key = PrivateKey::random(&mut rng, Algorithm::Ed25519).map_err(|e| other(e.to_string()))?;
    key.set_comment(comment);
    let public = key.public_key().to_openssh().map_err(|e| other(e.to_string()))?;
    let key = match passphrase.filter(|p| !p.is_empty()) {
        Some(p) => key.encrypt(&mut rng, p).map_err(|e| other(e.to_string()))?,
        None => key,
    };
    let private = key.to_openssh(LineEnding::LF).map_err(|e| other(e.to_string()))?;
    Ok((private.to_string(), public))
}

// ------------------------------------------------------------------ server side

fn other(msg: impl Into<String>) -> Error {
    Error::Io(std::io::Error::other(msg.into()))
}

fn is_no_such_file(e: &russh_sftp::client::error::Error) -> bool {
    matches!(e, russh_sftp::client::error::Error::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

fn perms(mode: u32) -> FileAttributes {
    let mut a = FileAttributes::empty();
    a.permissions = Some(mode);
    a
}

async fn run(s: &SshSession, cmd: &str, stdin: Option<&[u8]>) -> Result<(Option<u32>, String, String)> {
    let mut ch = s.open_exec(cmd).await?;
    if let Some(input) = stdin {
        ch.data(input).await?;
        ch.eof().await?;
    }
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => out.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            _ => {}
        }
    }
    Ok((code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
}

fn sh(script: &str) -> String {
    format!("sh -c {}", sh_quote(script))
}

fn exec_failed(what: &str, code: Option<u32>, out: &str, err: &str) -> Error {
    let detail = if err.trim().is_empty() { out.trim() } else { err.trim() };
    other(format!("{what} failed (exit {}): {detail}", code.map_or("?".into(), |c| c.to_string())))
}

/// The current file (`None` if missing): over SFTP, or `cat` where there is no SFTP.
async fn read_file(s: &SshSession) -> Result<Option<String>> {
    let bytes = match s.sftp().await {
        Ok(sftp) => match sftp.read(AUTH_KEYS).await {
            Ok(b) => b,
            Err(e) if is_no_such_file(&e) => return Ok(None),
            Err(e) => return Err(e.into()),
        },
        Err(_) => {
            let script = "f=\"$HOME/.ssh/authorized_keys\"; [ -e \"$f\" ] || { echo NT-MISSING; exit 0; }; cat -- \"$f\"";
            let (code, out, err) = run(s, &sh(script), None).await?;
            if code != Some(0) {
                return Err(exec_failed("reading ~/.ssh/authorized_keys", code, &out, &err));
            }
            if out == "NT-MISSING\n" {
                return Ok(None);
            }
            out.into_bytes()
        }
    };
    if bytes.len() > MAX_BYTES {
        return Err(other("~/.ssh/authorized_keys is larger than 1 MB; edit it by hand"));
    }
    String::from_utf8(bytes).map(Some).map_err(|_| other("~/.ssh/authorized_keys is not UTF-8 text"))
}

/// "Keys on this server".
pub async fn list(s: &SshSession) -> Result<ServerKeys> {
    let text = read_file(s).await?;
    let current = s.auth_public_key();
    Ok(ServerKeys {
        entries: text.as_deref().map(|t| parse_authorized_keys(t, current)).unwrap_or_default(),
        missing: text.is_none(),
        session_key: current.map(fingerprint),
    })
}

/// Adds a public key like `ssh-copy-id`. Returns `false` if it was already there.
pub async fn install(s: &SshSession, public_key: &str) -> Result<bool> {
    let (pk, line) = normalize_public_key(public_key)?;
    match s.sftp().await {
        Ok(sftp) => {
            match sftp.metadata(SSH_DIR).await {
                Ok(md) if md.is_dir() => {}
                Ok(_) => return Err(other("~/.ssh exists but is not a directory")),
                Err(e) if is_no_such_file(&e) => {
                    sftp.create_dir(SSH_DIR).await?;
                    sftp.set_metadata(SSH_DIR, perms(0o700)).await?;
                }
                Err(e) => return Err(e.into()),
            }
            match sftp.metadata(AUTH_KEYS).await {
                Err(e) if is_no_such_file(&e) => {
                    // O_EXCL: never follows a symlink planted under the name.
                    let mut f = sftp
                        .open_with_flags_and_attributes(
                            AUTH_KEYS,
                            OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                            perms(0o600),
                        )
                        .await?;
                    f.set_metadata(perms(0o600)).await?;
                    f.write_all(format!("{line}\n").as_bytes()).await?;
                    f.shutdown().await?;
                    Ok(true)
                }
                Err(e) => Err(e.into()),
                Ok(md) if !md.is_regular() => Err(other("~/.ssh/authorized_keys is not a regular file")),
                Ok(_) => {
                    let text = read_file(s).await?.unwrap_or_default();
                    if contains_key(&text, &pk) {
                        return Ok(false);
                    }
                    let sep = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
                    // APPEND (O_APPEND on the server) plus a seek to the end: only adds bytes.
                    let mut f = sftp.open_with_flags(AUTH_KEYS, OpenFlags::WRITE | OpenFlags::APPEND).await?;
                    f.seek(std::io::SeekFrom::End(0)).await?;
                    f.write_all(format!("{sep}{line}\n").as_bytes()).await?;
                    f.shutdown().await?;
                    Ok(true)
                }
            }
        }
        Err(_) => {
            // No SFTP subsystem: the same steps in one small sh script. The key's
            // base64 part is the duplicate check (it is unique per key).
            let blob = line.split_whitespace().nth(1).unwrap_or_default();
            let script = "umask 077\n\
                d=\"$HOME/.ssh\"; f=\"$d/authorized_keys\"\n\
                if [ ! -d \"$d\" ]; then mkdir \"$d\" && chmod 700 \"$d\" || exit 1; fi\n\
                if [ ! -e \"$f\" ]; then : > \"$f\" && chmod 600 \"$f\" || exit 1; fi\n\
                [ -f \"$f\" ] || { echo \"$f is not a regular file\" >&2; exit 1; }\n\
                if grep -qF -- \"$2\" \"$f\"; then echo present; exit 0; fi\n\
                if [ -s \"$f\" ] && [ -n \"$(tail -c 1 \"$f\")\" ]; then printf '\\n' >> \"$f\" || exit 1; fi\n\
                printf '%s\\n' \"$1\" >> \"$f\" && echo added\n";
            let cmd = format!("{} sh {} {}", sh(script), sh_quote(&line), sh_quote(blob));
            let (code, out, err) = run(s, &cmd, None).await?;
            match (code, out.trim()) {
                (Some(0), "added") => Ok(true),
                (Some(0), "present") => Ok(false),
                _ => Err(exec_failed("adding the key", code, &out, &err)),
            }
        }
    }
}

/// Removes line `line` if it still reads `expected`. Refuses the key this
/// session logged in with (removing it could lock the user out).
pub async fn remove(s: &SshSession, line: usize, expected: &str) -> Result<()> {
    if let (Some((_, pk)), Some(cur)) = (parse_key_line(expected), s.auth_public_key()) {
        if pk.key_data() == cur.key_data() {
            return Err(other("this is the key the current session logged in with; removing it could lock you out"));
        }
    }
    let text = read_file(s).await?.ok_or_else(|| other("~/.ssh/authorized_keys does not exist"))?;
    let new = without_line(&text, line, expected)
        .ok_or_else(|| other("~/.ssh/authorized_keys changed since it was listed; reload and try again"))?;
    match s.sftp().await {
        // Temp file + rename, keeps the mode; follows a symlinked file to edit the real one.
        Ok(_) => s.save_text(AUTH_KEYS, &new, None).await,
        Err(_) => {
            let script = "f=\"$HOME/.ssh/authorized_keys\"\n\
                [ -L \"$f\" ] && { echo \"$f is a symlink; edit it by hand\" >&2; exit 3; }\n\
                umask 077; t=\"$f.nanotunnel-$$.tmp\"\n\
                cat > \"$t\" && chmod 600 \"$t\" && mv -f \"$t\" \"$f\" || { rm -f \"$t\"; exit 1; }\n";
            let (code, out, err) = run(s, &sh(script), Some(new.as_bytes())).await?;
            if code != Some(0) {
                return Err(exec_failed("removing the key", code, &out, &err));
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ED: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";

    #[test]
    fn parses_lines_with_options_and_comments() {
        let text = format!(
            "# managed\n\n{ED} me@laptop\nfrom=\"10.0.0.1\",command=\"echo hi there\" {ED} with opts\ngarbage line\r\n"
        );
        let v = parse_authorized_keys(&text, None);
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].line, 2);
        assert_eq!(v[0].key_type.as_deref(), Some("ssh-ed25519"));
        assert_eq!(v[0].comment, "me@laptop");
        assert!(v[0].fingerprint.as_deref().unwrap().starts_with("SHA256:"));
        assert_eq!(v[1].options.as_deref(), Some("from=\"10.0.0.1\",command=\"echo hi there\""));
        assert_eq!(v[1].comment, "with opts");
        assert_eq!(v[2].key_type, None);
        assert_eq!(v[2].raw, "garbage line");
    }

    #[test]
    fn marks_the_session_key() {
        let pk = PublicKey::from_openssh(ED).unwrap();
        let v = parse_authorized_keys(&format!("{ED} other-comment\n"), Some(&pk));
        assert!(v[0].current);
    }

    #[test]
    fn detects_existing_key_regardless_of_comment() {
        let pk = PublicKey::from_openssh(&format!("{ED} new")).unwrap();
        assert!(contains_key(&format!("no-pty {ED} old\n"), &pk));
        assert!(!contains_key("", &pk));
    }

    #[test]
    fn removes_exactly_one_line() {
        let text = "a\r\nb\nc";
        assert_eq!(without_line(text, 1, "b").as_deref(), Some("a\r\nc"));
        assert_eq!(without_line(text, 0, "a").as_deref(), Some("b\nc"));
        assert_eq!(without_line(text, 2, "c").as_deref(), Some("a\r\nb\n"));
        assert_eq!(without_line(text, 1, "x"), None); // changed meanwhile
        assert_eq!(without_line(text, 9, "c"), None);
    }

    #[test]
    fn generates_keys_that_load_back() {
        let (private, public) = generate_ed25519("test@nt", None).unwrap();
        assert!(public.starts_with("ssh-ed25519 ") && public.ends_with(" test@nt"));
        let k = russh::keys::decode_secret_key(&private, None).unwrap();
        assert_eq!(k.public_key().to_openssh().unwrap(), public);

        let (private, public) = generate_ed25519("enc", Some("s3cret")).unwrap();
        assert!(russh::keys::decode_secret_key(&private, None).is_err());
        let k = russh::keys::decode_secret_key(&private, Some("s3cret")).unwrap();
        assert_eq!(k.public_key().key_data(), PublicKey::from_openssh(&public).unwrap().key_data());
    }

    #[test]
    fn normalizes_public_keys() {
        let (_, line) = normalize_public_key(&format!("  {ED} a b  \n")).unwrap();
        assert_eq!(line, format!("{ED} a b"));
        assert!(normalize_public_key("ssh-ed25519 notbase64").is_err());
    }
}
