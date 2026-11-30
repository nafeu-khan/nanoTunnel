//! Host-key verification against the app's own known_hosts file (OpenSSH format).
//!
//! * Known and matching   → accept silently.
//! * Unknown              → ask the user (trust on first use), then remember it.
//! * Known but different  → hard error. Never auto-accept a changed key.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use russh::keys::{known_hosts, Algorithm, HashAlg, PublicKey};
use serde::Serialize;

use crate::{Error, Result};

#[derive(Debug, Clone, Serialize)]
pub struct HostKeyInfo {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    /// `SHA256:...`, same format as `ssh-keygen -lf`.
    pub fingerprint: String,
}

/// Asks the user whether to trust a host seen for the first time.
pub trait HostKeyPrompt: Send + Sync + 'static {
    fn confirm_unknown(&self, info: HostKeyInfo) -> Pin<Box<dyn Future<Output = bool> + Send + '_>>;
}

/// Accepts every unknown host. Only for tests and headless tools.
pub struct AcceptNew;
impl HostKeyPrompt for AcceptNew {
    fn confirm_unknown(&self, _: HostKeyInfo) -> Pin<Box<dyn Future<Output = bool> + Send + '_>> {
        Box::pin(async { true })
    }
}

pub fn fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

pub(crate) async fn verify(
    host: &str,
    port: u16,
    key: &PublicKey,
    known_hosts_path: &Path,
    prompt: &dyn HostKeyPrompt,
) -> Result<bool> {
    match known_hosts::check_known_hosts_path(host, port, key, known_hosts_path) {
        Ok(true) => Ok(true),
        // russh reports "unknown" when only keys of *another type* are pinned.
        // That is what an attacker offering just RSA for an ed25519-pinned
        // host looks like, so never show it as an innocent first connection.
        Ok(false) => {
            if let Some((line, known)) = known_hosts::known_host_keys_path(host, port, known_hosts_path)?.into_iter().next() {
                return Err(Error::HostKeyTypeChanged {
                    host: host.to_string(),
                    port,
                    line,
                    known: known.algorithm().to_string(),
                    offered: key.algorithm().to_string(),
                    fingerprint: fingerprint(key),
                });
            }
            let info = HostKeyInfo {
                host: host.to_string(),
                port,
                algorithm: key.algorithm().to_string(),
                fingerprint: fingerprint(key),
            };
            if prompt.confirm_unknown(info).await {
                known_hosts::learn_known_hosts_path(host, port, key, known_hosts_path)?;
                Ok(true)
            } else {
                Err(Error::HostKeyRejected(format!("{host}:{port}")))
            }
        }
        Err(russh::keys::Error::KeyChanged { line }) => Err(Error::HostKeyChanged {
            host: host.to_string(),
            port,
            line,
            fingerprint: fingerprint(key),
        }),
        Err(e) => Err(e.into()),
    }
}

/// Algorithm preferences that ask for the key types already pinned for this
/// host first (as OpenSSH does), so a server offering several key types
/// presents the trusted one and a type mismatch only happens when the
/// trusted key is really gone.
pub(crate) fn preferred_for(host: &str, port: u16, known_hosts_path: &Path) -> russh::Preferred {
    let mut pref = russh::Preferred::default();
    let known: Vec<Algorithm> = known_hosts::known_host_keys_path(host, port, known_hosts_path)
        .unwrap_or_default()
        .into_iter()
        .map(|(_, k)| k.algorithm())
        .collect();
    if known.is_empty() {
        return pref;
    }
    let same = |a: &Algorithm, b: &Algorithm| matches!((a, b), (Algorithm::Rsa { .. }, Algorithm::Rsa { .. })) || a == b;
    let (mut first, rest): (Vec<Algorithm>, Vec<Algorithm>) =
        pref.key.iter().cloned().partition(|a| known.iter().any(|k| same(a, k)));
    first.extend(rest);
    pref.key = first.into();
    pref
}

/// Default location: `<app data dir>/known_hosts`. Kept separate from
/// `~/.ssh/known_hosts` so the app never edits the user's OpenSSH files.
pub fn default_known_hosts(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("known_hosts")
}
