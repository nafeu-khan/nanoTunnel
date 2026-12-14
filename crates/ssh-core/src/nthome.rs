//! "nanoTunnel home": everything nanoTunnel places on a server lives under
//! `~/.nanotunnel`, so one click removes it all again. Nothing is installed
//! system-wide, nothing needs root or a package manager, and the user's own
//! dotfiles (~/.zshrc, ~/.bashrc, ~/.profile) are never modified.
//!
//! ```text
//! ~/.nanotunnel/                 (0700)
//!   manifest.json                {"version", "components": {...}, "installed": <unix>}
//!   bin/nt-keeper  bin/oh-my-posh            (0755)
//!   shell/start.sh               launcher: styled zsh/bash or the plain login shell
//!   shell/config                 STYLE=styled|default PREFER=zsh|bash THEME=… INCLUDE_USER_RC=1|0
//!   shell/zsh/.zshenv .zprofile .zshrc .zlogin   (used via ZDOTDIR)
//!   shell/bash/bashrc            (used via bash --rcfile)
//!   themes/*.omp.json            bundled oh-my-posh themes
//!   oh-my-zsh/                   pinned oh-my-zsh, unpacked on the server
//!   oh-my-zsh/custom/plugins/    pinned zsh-autosuggestions, zsh-syntax-highlighting
//!   cache/                       oh-my-posh (OMP_CACHE_DIR) + oh-my-zsh caches, zcompdump
//!   run/ log/                    nt-keeper sockets and log
//!   alerts/ cron-backups/        "On server" alerts and crontab backups (alerts.rs, cron.rs)
//!   licenses/                    oh-my-posh and oh-my-zsh licences
//! ```
//!
//! The big pieces (oh-my-posh ~14 MB, the oh-my-zsh tarball ~3.6 MB, the zsh
//! plugin tarballs ~0.2 MB) are not part of the app: the *client* downloads
//! them once into its own cache dir, checks a pinned SHA-256, and uploads them
//! over the existing SFTP channel (oh-my-posh gzipped on the way, ~3x smaller).
//! nt-keeper is embedded.
//!
//! Server cost: status = one exec; install = one exec to look, SFTP uploads,
//! one exec to unpack (+ status); configure = SFTP only; remove = two execs.
//! Nothing runs on a timer.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::sysinfo::sh_quote;
use crate::{Error, Result, SshSession};

/// Layout version of `~/.nanotunnel` written into the manifest.
pub const HOME_VERSION: &str = "1";
/// Directory name under the login user's home.
pub const DIR: &str = ".nanotunnel";

pub const UNSUPPORTED_MSG: &str = "persistent sessions/styled shell need a Linux server (x86_64, aarch64, armv7)";
pub const KEEPER_MISSING_MSG: &str = "nt-keeper not built (run dev/build-keeper.sh)";

// ------------------------------------------------------------------ assets

/// A file the client downloads on demand. `sha256` and `size` are pinned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asset {
    /// File name in the client cache.
    pub name: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

pub const POSH_VERSION: &str = "v33.4.1";
pub const OMZ_COMMIT: &str = "8ba0ed4edeee39d4a00796279362a131056ad809";

pub const POSH_AMD64: Asset = Asset {
    name: "oh-my-posh-v33.4.1-linux-amd64",
    url: "https://github.com/JanDeDobbeleer/oh-my-posh/releases/download/v33.4.1/posh-linux-amd64",
    sha256: "48f0f61b1f106ec296f024ebaae675c4cd6f2a185a4132f9adfcd4db7f3a3a9d",
    size: 14_651_552,
};
pub const POSH_ARM64: Asset = Asset {
    name: "oh-my-posh-v33.4.1-linux-arm64",
    url: "https://github.com/JanDeDobbeleer/oh-my-posh/releases/download/v33.4.1/posh-linux-arm64",
    sha256: "32001936db4f51d7ee4d5312823d1fb72eda8ec1fe6ce2efcaba884ec33d6129",
    size: 13_697_184,
};
pub const POSH_ARM: Asset = Asset {
    name: "oh-my-posh-v33.4.1-linux-arm",
    url: "https://github.com/JanDeDobbeleer/oh-my-posh/releases/download/v33.4.1/posh-linux-arm",
    sha256: "0c19ba6a779bf847a1d064074e117027e8149539245465d28753934f73c5e01c",
    size: 14_287_008,
};
pub const OMZ: Asset = Asset {
    name: "oh-my-zsh-8ba0ed4edeee39d4a00796279362a131056ad809.tar.gz",
    url: "https://codeload.github.com/ohmyzsh/ohmyzsh/tar.gz/8ba0ed4edeee39d4a00796279362a131056ad809",
    sha256: "fb55a930cbd8df33fcd20c1cef99e74b832143081680706233c1a2036ee141b3",
    size: 3_584_128,
};

/// A zsh plugin unpacked into `~/.nanotunnel/oh-my-zsh/custom/plugins/<name>/`
/// (GitHub archive of a release tag, pinned by commit + SHA-256). `.zshrc`
/// sources `<name>.zsh` unless the user's own rc already loaded the plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZshPlugin {
    /// Directory and manifest component name; the entry file is `<name>.zsh`.
    pub name: &'static str,
    /// Release tag (manifest version).
    pub version: &'static str,
    /// Commit of that tag; the archive's top directory is `<name>-<commit>`.
    pub commit: &'static str,
    pub asset: Asset,
    pub license: &'static str,
    /// SPDX id for licenses/README.
    pub spdx: &'static str,
}

/// Grey suggestions from history while typing (→ or End accepts), and command
/// colouring. Highlighting is loaded last (see zshrc). ~186 KB download together.
pub const ZSH_PLUGINS: [ZshPlugin; 2] = [
    ZshPlugin {
        name: "zsh-autosuggestions",
        version: "v0.7.1",
        commit: "e52ee8ca55bcc56a17c828767a3f98f22a68d4eb",
        asset: Asset {
            name: "zsh-autosuggestions-e52ee8ca55bcc56a17c828767a3f98f22a68d4eb.tar.gz",
            url: "https://codeload.github.com/zsh-users/zsh-autosuggestions/tar.gz/e52ee8ca55bcc56a17c828767a3f98f22a68d4eb",
            sha256: "166fad9326c99904fd3b16b5d770efb4f5df39a674599e72bba8fc41636ab065",
            size: 29_986,
        },
        license: include_str!("../assets/nthome/licenses/zsh-autosuggestions.LICENSE"),
        spdx: "MIT",
    },
    ZshPlugin {
        name: "zsh-syntax-highlighting",
        version: "0.8.0",
        commit: "db085e4661f6aafd24e5acb5b2e17e4dd5dddf3e",
        asset: Asset {
            name: "zsh-syntax-highlighting-db085e4661f6aafd24e5acb5b2e17e4dd5dddf3e.tar.gz",
            url: "https://codeload.github.com/zsh-users/zsh-syntax-highlighting/tar.gz/db085e4661f6aafd24e5acb5b2e17e4dd5dddf3e",
            sha256: "874999413d147b7ad6776077e1b756d31d68284f9ef2ef240b33a4c842f0e1d8",
            size: 156_434,
        },
        license: include_str!("../assets/nthome/licenses/zsh-syntax-highlighting.LICENSE"),
        spdx: "BSD-3-Clause",
    },
];

/// Bundled oh-my-posh themes (from the same oh-my-posh release). First = default.
const THEMES: [(&str, &str); 5] = [
    ("night-owl", include_str!("../assets/nthome/themes/night-owl.omp.json")),
    ("atomic", include_str!("../assets/nthome/themes/atomic.omp.json")),
    ("jandedobbeleer", include_str!("../assets/nthome/themes/jandedobbeleer.omp.json")),
    ("paradox", include_str!("../assets/nthome/themes/paradox.omp.json")),
    ("powerlevel10k_rainbow", include_str!("../assets/nthome/themes/powerlevel10k_rainbow.omp.json")),
];
pub const DEFAULT_THEME: &str = "night-owl";

const START_SH: &str = include_str!("../assets/nthome/shell/start.sh");
const ZSHENV: &str = include_str!("../assets/nthome/shell/zsh/zshenv");
const ZPROFILE: &str = include_str!("../assets/nthome/shell/zsh/zprofile");
const ZSHRC: &str = include_str!("../assets/nthome/shell/zsh/zshrc");
const ZLOGIN: &str = include_str!("../assets/nthome/shell/zsh/zlogin");
const BASHRC: &str = include_str!("../assets/nthome/shell/bash/bashrc");
const POSH_LICENSE: &str = include_str!("../assets/nthome/licenses/oh-my-posh.LICENSE");
const OMZ_LICENSE: &str = include_str!("../assets/nthome/licenses/oh-my-zsh.LICENSE");

static KEEPER_X86_64: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nt-keeper-x86_64"));
static KEEPER_AARCH64: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nt-keeper-aarch64"));
static KEEPER_ARMV7: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/nt-keeper-armv7"));

/// Names of the bundled themes (default first).
pub fn themes() -> Vec<String> {
    THEMES.iter().map(|(n, _)| n.to_string()).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Arch {
    X86_64,
    Aarch64,
    Armv7,
}

impl Arch {
    pub fn name(self) -> &'static str {
        match self {
            Arch::X86_64 => "x86_64",
            Arch::Aarch64 => "aarch64",
            Arch::Armv7 => "armv7",
        }
    }

    /// `uname -m` → arch. armv8l is a 32-bit userland on a 64-bit CPU (armv7 binaries run).
    pub fn from_uname_m(m: &str) -> Option<Arch> {
        match m {
            "x86_64" | "amd64" => Some(Arch::X86_64),
            "aarch64" | "arm64" => Some(Arch::Aarch64),
            "armv7l" | "armv7" | "armv7hl" | "armv8l" => Some(Arch::Armv7),
            _ => None,
        }
    }

    /// The embedded nt-keeper (empty when it was not built).
    pub fn keeper(self) -> &'static [u8] {
        match self {
            Arch::X86_64 => KEEPER_X86_64,
            Arch::Aarch64 => KEEPER_AARCH64,
            Arch::Armv7 => KEEPER_ARMV7,
        }
    }

    pub fn posh(self) -> &'static Asset {
        match self {
            Arch::X86_64 => &POSH_AMD64,
            Arch::Aarch64 => &POSH_ARM64,
            Arch::Armv7 => &POSH_ARM,
        }
    }
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Version string of the embedded keeper for `arch` (None when not built).
pub fn keeper_version(arch: Arch) -> Option<String> {
    let b = arch.keeper();
    (!b.is_empty()).then(|| sha256_hex(b)[..16].to_string())
}

fn other(msg: impl Into<String>) -> Error {
    Error::Io(std::io::Error::other(msg.into()))
}

// ------------------------------------------------------------------ client-side download

fn http_client() -> Result<reqwest::Client> {
    // Bundled Mozilla roots (webpki): works the same on every OS, Android included.
    let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|c| reqwest::Certificate::from_der(c.as_ref()).ok());
    reqwest::Client::builder()
        .tls_certs_only(roots)
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .user_agent("nanoTunnel")
        .build()
        .map_err(|e| other(format!("HTTP client: {e}")))
}

/// SHA-256 + size of a local file (blocking thread; files are ~15 MB).
async fn file_matches(path: &Path, a: &Asset) -> bool {
    let path = path.to_path_buf();
    let (size, sha) = (a.size, a.sha256);
    tokio::task::spawn_blocking(move || {
        let Ok(data) = std::fs::read(&path) else { return false };
        data.len() as u64 == size && sha256_hex(&data) == sha
    })
    .await
    .unwrap_or(false)
}

/// Returns the verified local copy of `a`, downloading it into `cache_dir`
/// first if needed. `progress(done, total)` while downloading.
pub async fn fetch(cache_dir: &Path, a: &Asset, mut progress: impl FnMut(u64, u64) + Send) -> Result<PathBuf> {
    let path = cache_dir.join(a.name);
    if file_matches(&path, a).await {
        progress(a.size, a.size);
        return Ok(path);
    }
    tokio::fs::create_dir_all(cache_dir).await?;
    let part = cache_dir.join(format!("{}.part", a.name));
    let offline = |e: reqwest::Error| {
        other(format!(
            "could not download {} (is this computer online?): {}",
            a.url,
            error_chain(&e)
        ))
    };
    let res = async {
        let mut resp = http_client()?.get(a.url).send().await.map_err(offline)?;
        if !resp.status().is_success() {
            return Err(other(format!("could not download {}: HTTP {}", a.url, resp.status())));
        }
        let mut f = tokio::fs::File::create(&part).await?;
        let mut h = Sha256::new();
        let mut done = 0u64;
        while let Some(chunk) = resp.chunk().await.map_err(offline)? {
            done += chunk.len() as u64;
            if done > a.size {
                return Err(other(format!("download of {} is larger than expected", a.url)));
            }
            h.update(&chunk);
            f.write_all(&chunk).await?;
            progress(done, a.size);
        }
        f.flush().await?;
        drop(f);
        let got = hex(&h.finalize());
        if done != a.size || got != a.sha256 {
            return Err(other(format!(
                "download of {} failed verification (SHA-256 {got}, {done} bytes; expected {}, {} bytes)",
                a.url, a.sha256, a.size
            )));
        }
        tokio::fs::rename(&part, &path).await?;
        Ok(path.clone())
    }
    .await;
    if res.is_err() {
        tokio::fs::remove_file(&part).await.ok();
    }
    res
}

fn error_chain(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut src = e.source();
    while let Some(c) = src {
        let t = c.to_string();
        if !s.contains(&t) {
            s.push_str(": ");
            s.push_str(&t);
        }
        src = c.source();
    }
    s
}

// ------------------------------------------------------------------ types

/// Styled-shell settings, stored on the server in `~/.nanotunnel/shell/config`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct ShellConfig {
    /// "styled" | "default"
    pub style: String,
    /// "zsh" | "bash"
    pub prefer: String,
    /// One of [`themes`].
    pub theme: String,
    /// Read the user's own startup files (~/.zshrc / ~/.bashrc …) before ours.
    pub include_user_rc: bool,
}

impl Default for ShellConfig {
    fn default() -> Self {
        Self { style: "styled".into(), prefer: "zsh".into(), theme: DEFAULT_THEME.into(), include_user_rc: true }
    }
}

impl ShellConfig {
    pub fn validate(&self) -> Result<(), String> {
        if !matches!(self.style.as_str(), "styled" | "default") {
            return Err("style must be \"styled\" or \"default\"".into());
        }
        if !matches!(self.prefer.as_str(), "zsh" | "bash") {
            return Err("shell must be \"zsh\" or \"bash\"".into());
        }
        if !THEMES.iter().any(|(n, _)| *n == self.theme) {
            return Err(format!("unknown theme {:?}", self.theme));
        }
        Ok(())
    }

    pub fn render(&self) -> String {
        format!(
            "# nanoTunnel styled shell settings, written by the nanoTunnel app.\n\
             STYLE={}\nPREFER={}\nTHEME={}\nINCLUDE_USER_RC={}\n",
            self.style,
            self.prefer,
            self.theme,
            u8::from(self.include_user_rc)
        )
    }

    /// Lenient: unknown keys/values fall back to the defaults (like start.sh).
    pub fn parse(text: &str) -> ShellConfig {
        let mut c = ShellConfig::default();
        for line in text.lines() {
            let Some((k, v)) = line.trim().split_once('=') else { continue };
            match k {
                "STYLE" if matches!(v, "styled" | "default") => c.style = v.into(),
                "PREFER" if matches!(v, "zsh" | "bash") => c.prefer = v.into(),
                "THEME" if !v.is_empty() => c.theme = v.into(),
                "INCLUDE_USER_RC" => c.include_user_rc = v != "0",
                _ => {}
            }
        }
        c
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct NtHomeStatus {
    /// manifest.json present (something was installed by nanoTunnel home).
    pub installed: bool,
    /// Layout version from the manifest.
    pub version: Option<String>,
    /// Every installed component matches what this app would install.
    pub up_to_date: bool,
    /// `uname -s`, e.g. "Linux".
    pub os: String,
    /// "x86_64" | "aarch64" | "armv7", None when not supported.
    pub arch: Option<String>,
    pub supported: bool,
    /// bin/nt-keeper present.
    pub keeper: bool,
    /// Styled shell complete: oh-my-posh, oh-my-zsh and start.sh present.
    pub shell: bool,
    pub size_kb: u64,
    /// Running nt-keeper sessions.
    pub sessions: u32,
    pub config: Option<ShellConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct InstallProgress {
    pub step: String,
    pub done: u64,
    pub total: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub version: String,
    #[serde(default)]
    pub components: BTreeMap<String, Component>,
    #[serde(default)]
    pub installed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Component {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
}

const C_KEEPER: &str = "keeper";
const C_POSH: &str = "oh-my-posh";
const C_OMZ: &str = "oh-my-zsh";
const C_SHELL: &str = "shell";

// ------------------------------------------------------------------ shell files

/// One small file written by SFTP: path relative to ~/.nanotunnel, content, mode.
struct SmallFile {
    path: String,
    content: String,
    mode: u32,
}

/// The theme with oh-my-posh's upgrade check/notice explicitly off.
fn theme_json(raw: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(serde_json::Value::Object(mut m)) => {
            m.insert(
                "upgrade".into(),
                serde_json::json!({"source": "cdn", "interval": "168h", "auto": false, "notice": false}),
            );
            serde_json::to_string_pretty(&serde_json::Value::Object(m)).unwrap_or_else(|_| raw.to_string())
        }
        _ => raw.to_string(),
    }
}

fn shell_files() -> Vec<SmallFile> {
    let f = |path: &str, content: &str, mode| SmallFile { path: path.into(), content: with_newline(content), mode };
    let mut readme = format!(
        "Third-party software installed here by nanoTunnel:\n\
         - oh-my-posh {POSH_VERSION} (bin/oh-my-posh, themes/): MIT, see oh-my-posh.LICENSE\n\
         - oh-my-zsh {OMZ_COMMIT} (oh-my-zsh/): MIT, see oh-my-zsh.LICENSE\n"
    );
    for p in &ZSH_PLUGINS {
        readme.push_str(&format!(
            "- {n} {v} (oh-my-zsh/custom/plugins/{n}/): {l}, see {n}.LICENSE\n",
            n = p.name,
            v = p.version,
            l = p.spdx
        ));
    }
    let mut v = vec![
        f("shell/start.sh", START_SH, 0o755),
        f("shell/zsh/.zshenv", ZSHENV, 0o644),
        f("shell/zsh/.zprofile", ZPROFILE, 0o644),
        f("shell/zsh/.zshrc", ZSHRC, 0o644),
        f("shell/zsh/.zlogin", ZLOGIN, 0o644),
        f("shell/bash/bashrc", BASHRC, 0o644),
        f("licenses/oh-my-posh.LICENSE", POSH_LICENSE, 0o644),
        f("licenses/oh-my-zsh.LICENSE", OMZ_LICENSE, 0o644),
        f("licenses/README", &readme, 0o644),
    ];
    for p in &ZSH_PLUGINS {
        v.push(f(&format!("licenses/{}.LICENSE", p.name), p.license, 0o644));
    }
    for (name, raw) in THEMES {
        v.push(f(&format!("themes/{name}.omp.json"), &theme_json(raw), 0o644));
    }
    v
}

/// Unix line endings plus a final newline. The assets are embedded with
/// include_str!, which keeps the bytes of the checkout: a Windows checkout
/// (git core.autocrlf) gives CRLF, and `sh` then reads `in\r` and fails with
/// "Syntax error: word unexpected (expecting "in")". Never ship a \r.
fn with_newline(s: &str) -> String {
    let s = s.replace("\r\n", "\n");
    if s.ends_with('\n') { s } else { format!("{s}\n") }
}

/// Version of the small shell files (changes whenever any of them does).
pub fn shell_files_version() -> String {
    let mut h = Sha256::new();
    for f in shell_files() {
        h.update(f.path.as_bytes());
        h.update([0]);
        h.update(f.content.as_bytes());
        h.update([0]);
    }
    hex(&h.finalize())[..16].to_string()
}

// ------------------------------------------------------------------ status

const STATUS_SCRIPT: &str = r#"d="$HOME/.nanotunnel"
echo "UNAME=$(uname -sm 2>/dev/null)"
if [ -d "$d" ] && [ ! -L "$d" ]; then
  echo DIR=1
  [ -x "$d/bin/nt-keeper" ] && echo KEEPER=1
  [ -x "$d/bin/oh-my-posh" ] && echo POSH=1
  [ -f "$d/oh-my-zsh/oh-my-zsh.sh" ] && echo OMZ=1
  for p in zsh-autosuggestions zsh-syntax-highlighting; do [ -f "$d/oh-my-zsh/custom/plugins/$p/$p.zsh" ] && echo "ZPLUG=$p"; done
  # A launcher that does not parse (e.g. CRLF from an old Windows build) counts as missing, so Update/Repair rewrites it.
  [ -f "$d/shell/start.sh" ] && sh -n "$d/shell/start.sh" 2>/dev/null && echo START=1
  echo "SIZE=$(du -sk "$d" 2>/dev/null | cut -f1)"
  if [ -r "$d/shell/config" ]; then while IFS= read -r l || [ -n "$l" ]; do echo "CFG $l"; done < "$d/shell/config"; fi
  if [ -r "$d/manifest.json" ]; then printf 'MANIFEST '; tr -d '\n' < "$d/manifest.json"; echo; fi
  if [ -x "$d/bin/nt-keeper" ]; then printf 'KLIST '; "$d/bin/nt-keeper" list 2>/dev/null | tr -d '\n'; echo; fi
fi
true
"#;

/// Parsed output of [`STATUS_SCRIPT`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RawStatus {
    pub os: String,
    pub machine: String,
    pub dir: bool,
    pub keeper: bool,
    pub posh: bool,
    pub omz: bool,
    /// [`ZSH_PLUGINS`] names whose entry file is present.
    pub zplugins: Vec<String>,
    pub start: bool,
    pub size_kb: u64,
    pub config: Option<String>,
    pub manifest: Option<Manifest>,
    pub sessions: Vec<crate::persist::PersistSession>,
}

pub fn parse_status(out: &str) -> RawStatus {
    let mut r = RawStatus::default();
    let mut cfg = String::new();
    let mut has_cfg = false;
    for line in out.lines() {
        if let Some(v) = line.strip_prefix("UNAME=") {
            let mut it = v.split_whitespace();
            r.os = it.next().unwrap_or("").to_string();
            r.machine = it.next().unwrap_or("").to_string();
        } else if let Some(v) = line.strip_prefix("SIZE=") {
            r.size_kb = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = line.strip_prefix("CFG ") {
            has_cfg = true;
            cfg.push_str(v);
            cfg.push('\n');
        } else if let Some(v) = line.strip_prefix("MANIFEST ") {
            r.manifest = serde_json::from_str(v).ok();
        } else if let Some(v) = line.strip_prefix("ZPLUG=") {
            r.zplugins.push(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("KLIST ") {
            r.sessions = crate::persist::parse_keeper_list(v);
        } else {
            match line.trim() {
                "DIR=1" => r.dir = true,
                "KEEPER=1" => r.keeper = true,
                "POSH=1" => r.posh = true,
                "OMZ=1" => r.omz = true,
                "START=1" => r.start = true,
                _ => {}
            }
        }
    }
    r.config = has_cfg.then_some(cfg);
    r
}

fn comp_is(m: Option<&Manifest>, key: &str, version: &str, arch: Option<&str>) -> bool {
    m.and_then(|m| m.components.get(key))
        .is_some_and(|c| c.version == version && c.arch.as_deref() == arch)
}

impl RawStatus {
    pub fn arch(&self) -> Option<Arch> {
        if self.os != "Linux" {
            return None;
        }
        Arch::from_uname_m(&self.machine)
    }

    pub fn shell(&self) -> bool {
        self.posh && self.omz && self.start
    }

    /// Which parts this app would (re)install for `arch`.
    fn needs(&self, arch: Arch) -> Needs {
        let m = self.manifest.as_ref();
        let a = Some(arch.name());
        let omz = !(self.omz && comp_is(m, C_OMZ, OMZ_COMMIT, None));
        Needs {
            keeper: match keeper_version(arch) {
                Some(v) => !(self.keeper && comp_is(m, C_KEEPER, &v, a)),
                None => false, // nothing newer to offer
            },
            posh: !(self.posh && comp_is(m, C_POSH, POSH_VERSION, a)),
            omz,
            // They live inside oh-my-zsh/, so a new oh-my-zsh brings them again.
            zplugins: ZSH_PLUGINS.map(|p| {
                omz || !(self.zplugins.iter().any(|n| n == p.name) && comp_is(m, p.name, p.version, None))
            }),
            files: !(self.start && comp_is(m, C_SHELL, &shell_files_version(), None)),
        }
    }

    pub fn to_status(&self) -> NtHomeStatus {
        let arch = self.arch();
        let installed = self.manifest.is_some();
        let up_to_date = match (arch, &self.manifest) {
            (Some(arch), Some(m)) => {
                let n = self.needs(arch);
                let has = |k: &str| m.components.contains_key(k);
                m.version == HOME_VERSION
                    && !(has(C_KEEPER) && n.keeper)
                    && !(has(C_POSH) && n.posh)
                    && !(has(C_OMZ) && n.omz)
                    // the plugins belong to the shell: an install from before they existed updates
                    && !(has(C_SHELL) && (n.files || n.zplugins.contains(&true)))
            }
            _ => false,
        };
        NtHomeStatus {
            installed,
            version: self.manifest.as_ref().map(|m| m.version.clone()),
            up_to_date,
            os: self.os.clone(),
            arch: arch.map(|a| a.name().to_string()),
            supported: arch.is_some(),
            keeper: self.keeper,
            shell: self.shell(),
            size_kb: self.size_kb,
            sessions: self.sessions.len() as u32,
            config: self.config.as_deref().map(ShellConfig::parse),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Needs {
    keeper: bool,
    posh: bool,
    omz: bool,
    /// Per [`ZSH_PLUGINS`] entry.
    zplugins: [bool; ZSH_PLUGINS.len()],
    files: bool,
}

// ------------------------------------------------------------------ commands for the PTY

/// Exec command for a styled terminal without persistence: runs start.sh,
/// or explains and starts the normal login shell when it is missing.
/// Shown (in the terminal) when start.sh exists but does not parse; `$e` holds
/// sh's own complaint. Shared with persist.rs.
pub const SHELL_DAMAGED: &str = "printf '\\033[33mnanoTunnel shell could not start: its launcher on this server is damaged (%s).\\nOpen Look and press Update (or Repair) to fix it. Starting your normal shell for now.\\033[0m\\n' \"$e\" >&2";
pub const SHELL_MISSING: &str = "nanoTunnel shell is not set up on this server (open Look to set it up); starting your normal shell.";

pub fn styled_shell_command() -> String {
    let script = format!(
        "s=\"$HOME/.nanotunnel/shell/start.sh\"\n\
         if [ -r \"$s\" ]; then\n\
         \x20 if e=$(sh -n \"$s\" 2>&1); then exec sh \"$s\"; fi\n\
         \x20 {damaged}\n\
         else\n\
         \x20 echo {missing} >&2\n\
         fi\n\
         exec \"${{SHELL:-/bin/sh}}\" -l\n",
        damaged = SHELL_DAMAGED,
        missing = sh_quote(SHELL_MISSING),
    );
    format!("sh -c {}", sh_quote(&script))
}

// ------------------------------------------------------------------ remote helpers

fn is_no_such_file(e: &russh_sftp::client::error::Error) -> bool {
    matches!(e, russh_sftp::client::error::Error::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

fn perms(mode: u32) -> FileAttributes {
    let mut a = FileAttributes::empty();
    a.permissions = Some(mode);
    a
}

async fn run(s: &SshSession, cmd: &str) -> Result<(Option<u32>, String, String)> {
    let mut ch = s.open_exec(cmd).await?;
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
    while let Some(msg) = ch.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => out.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            russh::ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            _ => {}
        }
    }
    Ok((code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
}

fn sh(script: &str) -> String {
    format!("sh -c {}", sh_quote(script))
}

/// Absolute `~/.nanotunnel` (SFTP paths are relative to the login directory).
async fn nt_dir(s: &SshSession) -> Result<String> {
    let home = s.sftp().await?.canonicalize(".").await?;
    Ok(format!("{}/{DIR}", home.trim_end_matches('/')))
}

/// Uploads `data` to `<dir>/<tmp>` (fresh, O_EXCL, `mode`) and checks the size
/// the server reports. Returns the temp path.
async fn upload_tmp(
    s: &SshSession,
    tmp: &str,
    data: &[u8],
    mode: u32,
    progress: Progress<'_>,
) -> Result<()> {
    let sftp = s.sftp().await?;
    match sftp.symlink_metadata(tmp).await {
        Ok(_) => sftp.remove_file(tmp).await?,
        Err(e) if is_no_such_file(&e) => {}
        Err(e) => return Err(e.into()),
    }
    let mut f = sftp
        .open_with_flags_and_attributes(tmp, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE, perms(mode))
        .await?;
    let total = data.len() as u64;
    let mut done = 0u64;
    for chunk in data.chunks(256 * 1024) {
        f.write_all(chunk).await?;
        done += chunk.len() as u64;
        progress(done, total);
    }
    f.set_metadata(perms(mode)).await?;
    f.shutdown().await?;
    let md = sftp.symlink_metadata(tmp).await?;
    if !md.file_type().is_file() || md.size != Some(total) {
        sftp.remove_file(tmp).await.ok();
        return Err(other(format!("upload of {tmp} was incomplete ({:?} of {total} bytes)", md.size)));
    }
    Ok(())
}

/// Atomically replaces `path` with `tmp`.
async fn replace(s: &SshSession, tmp: &str, path: &str) -> Result<()> {
    let sftp = s.sftp().await?;
    if !sftp.posix_rename(tmp, path).await? {
        // No posix-rename extension: plain SFTP rename refuses to overwrite.
        if sftp.try_exists(path).await? {
            sftp.remove_file(path).await?;
        }
        sftp.rename(tmp, path).await?;
    }
    Ok(())
}

/// Writes one file via temp name + rename, with `mode`, size-checked.
async fn put_file(s: &SshSession, nt: &str, rel: &str, data: &[u8], mode: u32) -> Result<()> {
    let path = format!("{nt}/{rel}");
    let (dir, name) = path.rsplit_once('/').unwrap_or((".", &path));
    let tmp = format!("{dir}/.{name}.nt-part");
    upload_tmp(s, &tmp, data, mode, &mut |_, _| {}).await?;
    replace(s, &tmp, &path).await
}

const SUBDIRS: [&str; 13] = [
    "bin",
    "shell",
    "shell/zsh",
    "shell/bash",
    "themes",
    "cache",
    "cache/oh-my-posh",
    "cache/oh-my-zsh",
    "run",
    "log",
    "licenses",
    "alerts",
    "cron-backups",
];

/// ~/.nanotunnel and its sub-directories exist, are real directories (never
/// symlinks) and are owner-only.
async fn ensure_layout(s: &SshSession, nt: &str) -> Result<()> {
    crate::alerts::ensure_dir(s, nt, 0o700).await?;
    for d in SUBDIRS {
        crate::alerts::ensure_dir(s, &format!("{nt}/{d}"), 0o700).await?;
    }
    Ok(())
}

/// How files reach the server: the shared SFTP channel, or, on servers without
/// the SFTP subsystem, `exec` with the data on stdin (same temp-name + rename,
/// modes and size check, done by a small `sh` script).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Remote {
    Sftp,
    Exec,
}

impl Remote {
    async fn detect(s: &SshSession) -> Remote {
        if s.sftp().await.is_ok() { Remote::Sftp } else { Remote::Exec }
    }

    /// ~/.nanotunnel and its sub-directories (0700, never symlinks). Returns its absolute path
    /// (SFTP) or "$HOME/.nanotunnel" (exec, expanded by the server's sh).
    async fn prepare(self, s: &SshSession) -> Result<String> {
        match self {
            Remote::Sftp => {
                let nt = nt_dir(s).await?;
                ensure_layout(s, &nt).await?;
                Ok(nt)
            }
            Remote::Exec => {
                let dirs: Vec<String> = SUBDIRS.iter().map(|d| format!("\"$n/{d}\"")).collect();
                let script = format!(
                    "umask 077\nn=\"$HOME/{DIR}\"\n\
                     for d in \"$n\" {}; do\n\
                     \x20 if [ -L \"$d\" ] || {{ [ -e \"$d\" ] && [ ! -d \"$d\" ]; }}; then echo \"$d exists and is not a directory (or is a symlink)\" >&2; exit 1; fi\n\
                     \x20 mkdir -p \"$d\" && chmod 700 \"$d\" || exit 1\n\
                     done\n",
                    dirs.join(" ")
                );
                exec_ok(s, &sh(&script), None, "preparing ~/.nanotunnel").await?;
                Ok(format!("$HOME/{DIR}"))
            }
        }
    }

    /// Uploads `u.data` as `u.tmp` (relative to ~/.nanotunnel) with `u.mode`,
    /// checks the size, and renames it to `u.dest` if given.
    async fn put(self, s: &SshSession, nt: &str, u: Upload<'_>, progress: Progress<'_>) -> Result<()> {
        let Upload { tmp: tmp_rel, dest: final_rel, data, mode } = u;
        match self {
            Remote::Sftp => {
                let tmp = format!("{nt}/{tmp_rel}");
                upload_tmp(s, &tmp, data, mode, progress).await?;
                if let Some(f) = final_rel {
                    replace(s, &tmp, &format!("{nt}/{f}")).await?;
                }
                Ok(())
            }
            Remote::Exec => {
                let script = put_script(tmp_rel, final_rel, data.len(), mode);
                exec_ok(s, &sh(&script), Some((data, progress)), &format!("uploading {tmp_rel}")).await
            }
        }
    }

    /// Writes small text files (temp name + rename each). Exec: ONE exec for all
    /// of them (quoted here-documents). `need_dir`: refuse unless that dir exists.
    async fn put_many(self, s: &SshSession, nt: &str, files: &[SmallFile], need_dir: Option<&str>) -> Result<()> {
        match self {
            Remote::Sftp => {
                if let Some(d) = need_dir {
                    match s.sftp().await?.symlink_metadata(format!("{nt}/{d}")).await {
                        Ok(md) if md.file_type().is_dir() => {}
                        _ => return Err(other(format!("~/{DIR}/{d} does not exist (not installed)"))),
                    }
                }
                for f in files {
                    put_file(s, nt, &f.path, f.content.as_bytes(), f.mode).await?;
                }
                Ok(())
            }
            Remote::Exec => {
                // The script (≈60 KB with the themes) goes over stdin: too long for an argv.
                let script = batch_script(files, need_dir);
                exec_ok(s, "sh -s", Some((script.as_bytes(), &mut |_, _| {})), "writing the shell files").await
            }
        }
    }
}

/// Exec upload: stdin → `tmp_rel` (O_EXCL via noclobber, umask 077), size
/// check, chmod, optional rename to `final_rel`.
fn put_script(tmp_rel: &str, final_rel: Option<&str>, len: usize, mode: u32) -> String {
    let mv = match final_rel {
        Some(f) => format!(" && mv -f \"$t\" {}", sh_quote(f)),
        None => String::new(),
    };
    format!(
        "umask 077\ncd \"$HOME/{DIR}\" || exit 1\nt={t}\nrm -f \"$t\"\n\
         ( set -C; cat > \"$t\" ) || exit 1\n\
         [ \"$(wc -c < \"$t\" | tr -d ' ')\" = {len} ] || {{ rm -f \"$t\"; echo \"upload of $t was incomplete\" >&2; exit 1; }}\n\
         chmod {mode:o} \"$t\"{mv} || exit 1\n",
        t = sh_quote(tmp_rel),
    )
}

/// Exec batch of small text files as quoted here-documents (one exec).
fn batch_script(files: &[SmallFile], need_dir: Option<&str>) -> String {
    let mut script = format!(
        "umask 077\ncd \"$HOME/{DIR}\" || exit 1\n\
         w() {{\n\
         \x20 case \"$1\" in */*) t=\"${{1%/*}}/.${{1##*/}}.nt-part\" ;; *) t=\".$1.nt-part\" ;; esac\n\
         \x20 rm -f \"$t\"; ( set -C; cat > \"$t\" ) || exit 1\n\
         \x20 [ \"$(wc -c < \"$t\" | tr -d ' ')\" = \"$3\" ] || {{ rm -f \"$t\"; echo \"writing $1 failed\" >&2; exit 1; }}\n\
         \x20 chmod \"$2\" \"$t\" && mv -f \"$t\" \"$1\" || exit 1\n\
         }}\n"
    );
    if let Some(d) = need_dir {
        script.push_str(&format!("[ -d {q} ] || {{ echo '~/{DIR}/{d} does not exist (not installed)' >&2; exit 1; }}\n", q = sh_quote(d)));
    }
    for f in files {
        let content = with_newline(&f.content);
        let mut eof = String::from("NT_EOF");
        while content.lines().any(|l| l == eof) {
            eof.push('_');
        }
        script.push_str(&format!(
            "w {} {:o} {} <<'{eof}'\n{content}{eof}\n",
            sh_quote(&f.path),
            f.mode,
            content.len()
        ));
    }
    script
}

type Progress<'a> = &'a mut (dyn FnMut(u64, u64) + Send);

/// One file for [`Remote::put`].
struct Upload<'a> {
    /// Temp name, relative to ~/.nanotunnel.
    tmp: &'a str,
    /// Renamed to this when complete (None: left for the finish script).
    dest: Option<&'a str>,
    data: &'a [u8],
    mode: u32,
}

/// Runs `cmd`, streaming `data` (if any) to its stdin, and fails with its
/// stderr when it does not exit 0.
async fn exec_ok(s: &SshSession, cmd: &str, data: Option<(&[u8], Progress<'_>)>, what: &str) -> Result<()> {
    let mut ch = s.open_exec(cmd).await?;
    if let Some((data, progress)) = data {
        let total = data.len() as u64;
        let mut done = 0u64;
        for chunk in data.chunks(64 * 1024) {
            ch.data(chunk).await?;
            done += chunk.len() as u64;
            progress(done, total);
        }
    }
    ch.eof().await?;
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
    while let Some(msg) = ch.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => out.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            russh::ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            _ => {}
        }
    }
    if code == Some(0) {
        return Ok(());
    }
    let (out, err) = (String::from_utf8_lossy(&out), String::from_utf8_lossy(&err));
    let detail = if err.trim().is_empty() { out.trim().to_string() } else { err.trim().to_string() };
    Err(other(format!("{what} failed (exit {}): {detail}", code.map_or("?".into(), |c| c.to_string()))))
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

const POSH_TMP: &str = "bin/.oh-my-posh.gz.nt-part";
const OMZ_TMP: &str = "cache/.oh-my-zsh.tar.gz.nt-part";

/// Upload temp name of a zsh plugin archive, relative to ~/.nanotunnel.
fn zplugin_tmp(p: &ZshPlugin) -> String {
    format!("cache/.{}.tar.gz.nt-part", p.name)
}

/// The one exec after the uploads: unpack and verify oh-my-posh / oh-my-zsh /
/// zsh plugins where new ones were uploaded, then report status.
fn finish_script(posh: Option<&Asset>, omz: bool, zplugins: &[&ZshPlugin]) -> String {
    let mut s = String::from(
        "d=\"$HOME/.nanotunnel\"\ncd \"$d\" || exit 1\numask 077\n\
         fail() { echo \"$*\" >&2; exit 1; }\n",
    );
    if let Some(a) = posh {
        s.push_str(&format!(
            "command -v gzip >/dev/null 2>&1 || fail 'gzip is needed on the server to unpack oh-my-posh'\n\
             gzip -dc {t} > bin/.oh-my-posh.nt-part || fail 'unpacking oh-my-posh failed'\n\
             rm -f {t}\n\
             [ \"$(wc -c < bin/.oh-my-posh.nt-part | tr -d ' ')\" = {size} ] || {{ rm -f bin/.oh-my-posh.nt-part; fail 'oh-my-posh: wrong size after upload'; }}\n\
             if command -v sha256sum >/dev/null 2>&1; then\n\
             \x20 echo '{sha}  bin/.oh-my-posh.nt-part' | sha256sum -c - >/dev/null 2>&1 || {{ rm -f bin/.oh-my-posh.nt-part; fail 'oh-my-posh: checksum mismatch after upload'; }}\n\
             fi\n\
             chmod 755 bin/.oh-my-posh.nt-part && mv -f bin/.oh-my-posh.nt-part bin/oh-my-posh || fail 'could not install bin/oh-my-posh'\n",
            t = POSH_TMP,
            size = a.size,
            sha = a.sha256,
        ));
    }
    if omz {
        s.push_str(&format!(
            "rm -rf .oh-my-zsh.new && mkdir .oh-my-zsh.new || fail 'could not create .oh-my-zsh.new'\n\
             tar -xzf {t} -C .oh-my-zsh.new 2>/dev/null; \
             [ -f .oh-my-zsh.new/ohmyzsh-{c}/oh-my-zsh.sh ] || {{ rm -rf .oh-my-zsh.new; fail 'unpacking oh-my-zsh failed (needs tar and gzip)'; }}\n\
             rm -f {t}\n\
             rm -rf oh-my-zsh cache/oh-my-zsh/* cache/zcompdump-* && mv .oh-my-zsh.new/ohmyzsh-{c} oh-my-zsh && rm -rf .oh-my-zsh.new || fail 'could not install oh-my-zsh'\n",
            t = OMZ_TMP,
            c = OMZ_COMMIT,
        ));
    }
    for p in zplugins {
        // Into oh-my-zsh/custom/plugins/<name>; their tests, specs and images (~1.4 MB) are dropped.
        s.push_str(&format!(
            "rm -rf .zplugin.new && mkdir .zplugin.new || fail 'could not create .zplugin.new'\n\
             tar -xzf {t} -C .zplugin.new 2>/dev/null; \
             [ -f .zplugin.new/{n}-{c}/{n}.zsh ] || {{ rm -rf .zplugin.new; fail 'unpacking {n} failed (needs tar and gzip)'; }}\n\
             rm -f {t}\n\
             (cd .zplugin.new/{n}-{c} && rm -rf .github tests spec images highlighters/*/test-data)\n\
             mkdir -p oh-my-zsh/custom/plugins && rm -rf oh-my-zsh/custom/plugins/{n} && mv .zplugin.new/{n}-{c} oh-my-zsh/custom/plugins/{n} && rm -rf .zplugin.new || fail 'could not install {n}'\n",
            t = zplugin_tmp(p),
            n = p.name,
            c = p.commit,
        ));
    }
    s.push_str(STATUS_SCRIPT);
    s
}

/// The remove exec: end the given keeper sessions, drop the alerts crontab
/// line (current and legacy marker; same safe crontab handling as Alerts),
/// delete ~/.nanotunnel, and legacy ~/.ops if only our files are in it.
pub fn remove_script(sessions: &[String]) -> String {
    let mut kills = String::new();
    for n in sessions.iter().filter(|n| crate::persist::valid_keeper_name(n)) {
        kills.push_str(&format!("  \"$d/bin/nt-keeper\" kill {} >/dev/null 2>&1\n", sh_quote(n)));
    }
    format!(
        "[ -n \"$HOME\" ] && [ \"$HOME\" != / ] || {{ echo 'HOME is not set' >&2; exit 1; }}\n\
         d=\"$HOME/.nanotunnel\"\n\
         if [ -x \"$d/bin/nt-keeper\" ] && [ ! -L \"$d\" ]; then\n{kills}  :\nfi\n\
         if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -qE {re}; then\n\
         {read}\
         {{ [ -n \"$cur\" ] && printf '%s\\n' \"$cur\" | grep -vE {re}; }} | crontab - || {{ echo 'could not update the crontab; nothing was removed' >&2; exit 1; }}\n\
         fi\n\
         rm -rf \"$d\"\n\
         o=\"$HOME/.ops\"\n\
         if [ -d \"$o\" ] && [ ! -L \"$o\" ]; then\n\
         \x20 rm -f \"$o/alert.sh\" \"$o/alert.conf\" \"$o\"/crontab.bak.*; rm -rf \"$o/alert-state\"; rmdir \"$o\" 2>/dev/null\n\
         fi\n\
         [ ! -e \"$d\" ] || {{ echo \"could not remove $d completely\" >&2; exit 1; }}\n\
         exit 0\n",
        re = sh_quote(crate::alerts::CRON_MARKER_RE),
        read = crate::alerts::read_crontab_script(false),
    )
}

// ------------------------------------------------------------------ public API

/// One exec: manifest, which binaries exist, size, `uname -sm`, keeper sessions.
pub async fn status(s: &SshSession) -> Result<NtHomeStatus> {
    Ok(raw_status(s).await?.to_status())
}

pub async fn raw_status(s: &SshSession) -> Result<RawStatus> {
    let (_, out, _) = run(s, &sh(STATUS_SCRIPT)).await?;
    Ok(parse_status(&out))
}

/// Rewrites shell/config only (SFTP, no exec).
pub async fn configure(s: &SshSession, config: &ShellConfig) -> Result<()> {
    config.validate().map_err(other)?;
    let remote = Remote::detect(s).await;
    let nt = match remote {
        Remote::Sftp => nt_dir(s).await?,
        Remote::Exec => format!("$HOME/{DIR}"),
    };
    let file = SmallFile { path: "shell/config".into(), content: config.render(), mode: 0o600 };
    remote.put_many(s, &nt, &[file], Some("shell")).await.map_err(|e| {
        if e.to_string().contains("not installed") { other("the styled shell is not installed on this server") } else { e }
    })
}

/// Installs or upgrades `components` ("keeper", "shell"). Only parts whose
/// version changed are uploaded. `cache_dir` is the client-side download cache.
pub async fn install(
    s: &SshSession,
    cache_dir: &Path,
    components: &[String],
    config: Option<&ShellConfig>,
    mut progress: impl FnMut(InstallProgress) + Send,
) -> Result<NtHomeStatus> {
    if components.is_empty() {
        return Err(other("nothing to install"));
    }
    for c in components {
        if c != C_KEEPER && c != C_SHELL {
            return Err(other(format!("unknown component {c:?} (keeper or shell)")));
        }
    }
    if let Some(c) = config {
        c.validate().map_err(other)?;
    }
    let want_keeper = components.iter().any(|c| c == C_KEEPER);
    let want_shell = components.iter().any(|c| c == C_SHELL);
    let mut step = |name: &str, done: u64, total: u64| progress(InstallProgress { step: name.into(), done, total });

    step("Checking the server", 0, 0);
    let before = raw_status(s).await?;
    let arch = before.arch().ok_or_else(|| other(UNSUPPORTED_MSG))?;
    let mut needs = before.needs(arch);
    if want_keeper && arch.keeper().is_empty() {
        return Err(other(KEEPER_MISSING_MSG));
    }
    needs.keeper &= want_keeper;
    if !want_shell {
        needs.posh = false;
        needs.omz = false;
        needs.zplugins = [false; ZSH_PLUGINS.len()];
        needs.files = false;
    }

    // Client side first: nothing touches the server if a download fails.
    let posh_gz = if needs.posh {
        let a = arch.posh();
        let path = fetch(cache_dir, a, |d, t| step("Downloading oh-my-posh", d, t)).await?;
        step("Compressing oh-my-posh", 0, 0);
        let a = *a;
        let gz = tokio::task::spawn_blocking(move || -> Result<Vec<u8>> {
            let data = std::fs::read(&path)?;
            if data.len() as u64 != a.size || sha256_hex(&data) != a.sha256 {
                return Err(other(format!("cached {} is corrupt; try again", a.name)));
            }
            let mut enc = flate2::write::GzEncoder::new(Vec::with_capacity(data.len() / 2), flate2::Compression::new(6));
            enc.write_all(&data)?;
            Ok(enc.finish()?)
        })
        .await
        .map_err(|e| other(e.to_string()))??;
        Some(gz)
    } else {
        None
    };
    let omz_tgz = if needs.omz {
        let path = fetch(cache_dir, &OMZ, |d, t| step("Downloading oh-my-zsh", d, t)).await?;
        let data = tokio::fs::read(&path).await?;
        if sha256_hex(&data) != OMZ.sha256 {
            return Err(other(format!("cached {} is corrupt; try again", OMZ.name)));
        }
        Some(data)
    } else {
        None
    };

    let mut zplugin_tgz: Vec<(&ZshPlugin, Vec<u8>)> = Vec::new();
    for (p, _) in ZSH_PLUGINS.iter().zip(needs.zplugins).filter(|(_, n)| *n) {
        let path = fetch(cache_dir, &p.asset, |d, t| step(&format!("Downloading {}", p.name), d, t)).await?;
        let data = tokio::fs::read(&path).await?;
        if sha256_hex(&data) != p.asset.sha256 {
            return Err(other(format!("cached {} is corrupt; try again", p.asset.name)));
        }
        zplugin_tgz.push((p, data));
    }

    step("Preparing ~/.nanotunnel", 0, 0);
    let remote = Remote::detect(s).await;
    let nt = remote.prepare(s).await?;

    if needs.keeper {
        let u = Upload { tmp: "bin/.nt-keeper.nt-part", dest: Some("bin/nt-keeper"), data: arch.keeper(), mode: 0o755 };
        remote.put(s, &nt, u, &mut |d, t| step("Uploading nt-keeper", d, t)).await?;
    }
    if let Some(gz) = &posh_gz {
        let u = Upload { tmp: POSH_TMP, dest: None, data: gz, mode: 0o600 };
        remote.put(s, &nt, u, &mut |d, t| step("Uploading oh-my-posh", d, t)).await?;
    }
    if let Some(tgz) = &omz_tgz {
        let u = Upload { tmp: OMZ_TMP, dest: None, data: tgz, mode: 0o600 };
        remote.put(s, &nt, u, &mut |d, t| step("Uploading oh-my-zsh", d, t)).await?;
    }
    for (p, tgz) in &zplugin_tgz {
        let tmp = zplugin_tmp(p);
        let u = Upload { tmp: &tmp, dest: None, data: tgz, mode: 0o600 };
        remote.put(s, &nt, u, &mut |d, t| step(&format!("Uploading {}", p.name), d, t)).await?;
    }
    let mut files = if needs.files { shell_files() } else { Vec::new() };
    if want_shell {
        let cfg = match config {
            Some(c) => Some(c.clone()),
            None if before.config.is_none() => Some(ShellConfig::default()),
            None => None,
        };
        if let Some(c) = cfg {
            files.push(SmallFile { path: "shell/config".into(), content: c.render(), mode: 0o600 });
        }
    }
    if !files.is_empty() {
        let total = files.len() as u64;
        step("Writing shell files", 0, total);
        remote.put_many(s, &nt, &files, None).await?;
        step("Writing shell files", total, total);
    }

    step("Unpacking on the server", 0, 0);
    let zplugins: Vec<&ZshPlugin> = zplugin_tgz.iter().map(|(p, _)| *p).collect();
    let script = finish_script(needs.posh.then(|| arch.posh()), needs.omz, &zplugins);
    let (code, out, err) = run(s, &sh(&script)).await?;
    if code != Some(0) {
        let detail = if err.trim().is_empty() { out.trim() } else { err.trim() };
        return Err(other(format!("install failed on the server: {detail}")));
    }
    let mut after = parse_status(&out);

    // Manifest last, so it never claims something that is not in place.
    let mut m = before.manifest.clone().unwrap_or_default();
    m.version = HOME_VERSION.into();
    m.installed = unix_now();
    let a = Some(arch.name().to_string());
    if want_keeper && after.keeper {
        let v = keeper_version(arch).unwrap_or_default();
        m.components.insert(C_KEEPER.into(), Component { version: v, arch: a.clone() });
    }
    if want_shell {
        if after.posh {
            m.components.insert(C_POSH.into(), Component { version: POSH_VERSION.into(), arch: a.clone() });
        }
        if after.omz {
            m.components.insert(C_OMZ.into(), Component { version: OMZ_COMMIT.into(), arch: None });
        }
        for p in &ZSH_PLUGINS {
            if after.zplugins.iter().any(|n| n == p.name) {
                m.components.insert(p.name.into(), Component { version: p.version.into(), arch: None });
            } else {
                m.components.remove(p.name);
            }
        }
        if after.start {
            m.components.insert(C_SHELL.into(), Component { version: shell_files_version(), arch: None });
        }
    }
    let json = serde_json::to_string(&m).map_err(|e| other(e.to_string()))?;
    let manifest = SmallFile { path: "manifest.json".into(), content: format!("{json}\n"), mode: 0o600 };
    remote.put_many(s, &nt, &[manifest], None).await?;
    after.manifest = Some(m);
    step("Done", 1, 1);
    Ok(after.to_status())
}

/// Ends every nt-keeper session, removes the alerts crontab line, then deletes
/// ~/.nanotunnel (and legacy ~/.ops if it only held our files). Two execs.
pub async fn remove(s: &SshSession) -> Result<()> {
    let (_, out, _) = run(
        s,
        &sh("k=\"$HOME/.nanotunnel/bin/nt-keeper\"; if [ -x \"$k\" ]; then \"$k\" list 2>/dev/null; fi; true"),
    )
    .await?;
    let names: Vec<String> = crate::persist::parse_keeper_list(&out).into_iter().map(|p| p.name).collect();
    let (code, out, err) = run(s, &sh(&remove_script(&names))).await?;
    if code != Some(0) {
        let detail = if err.trim().is_empty() { out.trim() } else { err.trim() };
        return Err(other(format!("removing ~/.nanotunnel failed: {detail}")));
    }
    Ok(())
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn damaged_launcher_explains_and_falls_back() {
        // A CRLF start.sh (old Windows build) must not end the terminal with a bare sh error.
        let home = std::env::temp_dir().join(format!("nt-damaged-{}", std::process::id()));
        std::fs::create_dir_all(home.join(".nanotunnel/shell")).unwrap();
        std::fs::write(home.join(".nanotunnel/shell/start.sh"), "case $k in\r\n  a) ;;\r\nesac\r\n").unwrap();
        let cmd = styled_shell_command();
        let script = cmd.strip_prefix("sh -c ").unwrap();
        let o = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("eval {script}"))
            .env("HOME", &home)
            .env("SHELL", "/bin/echo")
            .output()
            .unwrap();
        let err = String::from_utf8_lossy(&o.stderr);
        assert!(err.contains("nanoTunnel shell could not start") && err.contains("Update"), "{err}");
        assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "-l", "fell back to the login shell");
        std::fs::remove_dir_all(&home).ok();
    }

    #[test]
    fn shell_files_never_contain_cr() {
        // A Windows (CRLF) checkout must still upload Unix scripts.
        assert_eq!(with_newline("case $k in\r\n  a) ;;\r\nesac"), "case $k in\n  a) ;;\nesac\n");
        for f in shell_files() {
            assert!(!f.content.contains('\r'), "{} has a carriage return", f.path);
        }
    }

    #[test]
    fn arches() {
        assert_eq!(Arch::from_uname_m("x86_64"), Some(Arch::X86_64));
        assert_eq!(Arch::from_uname_m("aarch64"), Some(Arch::Aarch64));
        assert_eq!(Arch::from_uname_m("armv7l"), Some(Arch::Armv7));
        assert_eq!(Arch::from_uname_m("armv6l"), None);
        assert_eq!(Arch::from_uname_m("aarch64_be"), None);
        assert_eq!(Arch::from_uname_m("i686"), None);
    }

    #[test]
    fn themes_bundled_and_valid() {
        let t = themes();
        assert_eq!(t[0], DEFAULT_THEME);
        assert_eq!(t.len(), 5);
        for (name, raw) in THEMES {
            let v: serde_json::Value = serde_json::from_str(&theme_json(raw)).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(v["upgrade"]["auto"], false, "{name}");
            assert_eq!(v["upgrade"]["notice"], false, "{name}");
            assert!(v["blocks"].is_array(), "{name}");
        }
    }

    #[test]
    fn config_roundtrip_and_validation() {
        let c = ShellConfig { style: "styled".into(), prefer: "bash".into(), theme: "paradox".into(), include_user_rc: false };
        assert!(c.validate().is_ok());
        assert_eq!(ShellConfig::parse(&c.render()), c);
        assert_eq!(ShellConfig::parse("# x\nSTYLE=weird\n"), ShellConfig::default());
        for bad in [
            ShellConfig { theme: "../x".into(), ..Default::default() },
            ShellConfig { style: "fancy".into(), ..Default::default() },
            ShellConfig { prefer: "fish".into(), ..Default::default() },
        ] {
            assert!(bad.validate().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn status_parsing() {
        let mut m = Manifest {
            version: HOME_VERSION.into(),
            components: [
                (C_POSH.to_string(), Component { version: POSH_VERSION.into(), arch: Some("x86_64".into()) }),
                (C_OMZ.to_string(), Component { version: OMZ_COMMIT.into(), arch: None }),
                (C_SHELL.to_string(), Component { version: shell_files_version(), arch: None }),
            ]
            .into(),
            installed: 1,
        };
        // An install from before the zsh plugins existed: shell files and plugins are due.
        let old = format!(
            "UNAME=Linux x86_64\nDIR=1\nPOSH=1\nOMZ=1\nSTART=1\nMANIFEST {}\n",
            serde_json::to_string(&m).unwrap()
        );
        let raw = parse_status(&old);
        assert!(!raw.to_status().up_to_date && raw.to_status().shell);
        let n = raw.needs(Arch::X86_64);
        assert!(n.zplugins.iter().all(|x| *x) && !n.omz && !n.posh, "{n:?}");
        for p in &ZSH_PLUGINS {
            m.components.insert(p.name.into(), Component { version: p.version.into(), arch: None });
        }
        let out = format!(
            "UNAME=Linux x86_64\nDIR=1\nPOSH=1\nOMZ=1\nZPLUG=zsh-autosuggestions\nZPLUG=zsh-syntax-highlighting\nSTART=1\n\
             SIZE=4242\nCFG # c\nCFG STYLE=styled\nCFG THEME=atomic\nMANIFEST {}\n",
            serde_json::to_string(&m).unwrap()
        );
        assert_eq!(parse_status(&out).needs(Arch::X86_64).zplugins, [false; ZSH_PLUGINS.len()]);
        let st = parse_status(&out).to_status();
        assert!(st.installed && st.up_to_date && st.shell && st.supported && !st.keeper);
        assert_eq!(st.arch.as_deref(), Some("x86_64"));
        assert_eq!(st.size_kb, 4242);
        assert_eq!(st.config.unwrap().theme, "atomic");

        // older oh-my-posh → not up to date
        let old = out.replace(POSH_VERSION, "v1.0.0");
        assert!(!parse_status(&old).to_status().up_to_date);
        // a file missing → not up to date
        assert!(!parse_status(&out.replace("POSH=1\n", "")).to_status().up_to_date);
        assert!(!parse_status(&out.replace("ZPLUG=zsh-syntax-highlighting\n", "")).to_status().up_to_date);
        // a new oh-my-zsh replaces the directory the plugins live in
        let n = parse_status(&out.replace(OMZ_COMMIT, "0000")).needs(Arch::X86_64);
        assert!(n.omz && n.zplugins.iter().all(|x| *x));
        // the status script checks every plugin
        for p in &ZSH_PLUGINS {
            assert!(STATUS_SCRIPT.contains(p.name), "{}", p.name);
        }

        let none = parse_status("UNAME=Darwin arm64\n").to_status();
        assert!(!none.installed && !none.supported && none.arch.is_none() && none.config.is_none());
        assert_eq!(none.os, "Darwin");
    }

    #[test]
    fn scripts_parse_with_sh_n() {
        let scripts = [
            STATUS_SCRIPT.to_string(),
            finish_script(Some(&POSH_AMD64), true, &ZSH_PLUGINS.iter().collect::<Vec<_>>()),
            remove_script(&["nt-1".into(), "bad name".into()]),
            START_SH.to_string(),
        ];
        for s in scripts {
            let o = Command::new("sh").args(["-n", "-c", &s]).output().unwrap();
            assert!(o.status.success(), "{}\n{s}", String::from_utf8_lossy(&o.stderr));
        }
        let o = Command::new("bash").args(["-n", "-c", BASHRC]).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let r = remove_script(&["nt-1".into(), "x;rm -rf /".into()]);
        assert!(r.contains("kill 'nt-1'") && !r.contains("rm -rf /'"));
    }

    /// The exec (no-SFTP) write path, run locally: batch of here-docs + one streamed upload.
    #[test]
    fn exec_scripts_write_files() {
        use std::io::Write as _;
        use std::os::unix::fs::PermissionsExt;
        let d = tmpdir("exec");
        let nt = d.join(DIR);
        for sub in SUBDIRS {
            std::fs::create_dir_all(nt.join(sub)).unwrap();
        }
        let mut files = shell_files();
        files.push(SmallFile { path: "manifest.json".into(), content: "{\"a\":1}\nNT_EOF\n".into(), mode: 0o600 });
        let script = batch_script(&files, Some("shell"));
        let mut child = Command::new("sh").arg("-s").env("HOME", &d).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(script.as_bytes()).unwrap();
        let o = child.wait_with_output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        for f in &files {
            let p = nt.join(&f.path);
            assert_eq!(std::fs::read_to_string(&p).unwrap(), with_newline(&f.content), "{}", f.path);
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, f.mode, "{}", f.path);
        }
        assert!(std::fs::read_dir(nt.join("shell")).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".nt-part")));
        // missing precondition dir → refused
        let script = batch_script(&files[..1], Some("nope"));
        let o = Command::new("sh").args(["-c", &script]).env("HOME", &d).output().unwrap();
        assert!(!o.status.success());

        let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        let script = put_script("bin/.x.nt-part", Some("bin/x"), data.len(), 0o755);
        let mut child = Command::new("sh").args(["-c", &script]).env("HOME", &d).stdin(std::process::Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(&data).unwrap();
        assert!(child.wait().unwrap().success());
        assert_eq!(std::fs::read(nt.join("bin/x")).unwrap(), data);
        assert_eq!(std::fs::metadata(nt.join("bin/x")).unwrap().permissions().mode() & 0o777, 0o755);
        // short input → refused, temp removed
        let script = put_script("bin/.y.nt-part", Some("bin/y"), 10, 0o755);
        let mut child = Command::new("sh").args(["-c", &script]).env("HOME", &d).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(b"abc").unwrap();
        assert!(!child.wait().unwrap().success());
        assert!(!nt.join("bin/y").exists() && !nt.join("bin/.y.nt-part").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nthome-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// start.sh: config parsing and shell choice, with fake zsh/bash on PATH.
    #[test]
    fn start_sh_picks_the_shell() {
        let d = tmpdir("start");
        let home = d.join("home");
        let nt = home.join(DIR);
        std::fs::create_dir_all(nt.join("shell")).unwrap();
        std::fs::create_dir_all(nt.join("themes")).unwrap();
        std::fs::write(nt.join("themes/night-owl.omp.json"), "{}").unwrap();
        std::fs::write(nt.join("themes/paradox.omp.json"), "{}").unwrap();
        std::fs::write(nt.join("shell/start.sh"), START_SH).unwrap();
        let bin = d.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for sh in ["zsh", "bash", "loginsh"] {
            let p = bin.join(sh);
            std::fs::write(&p, format!("#!/bin/sh\necho {sh} \"$@\" \"ZD=$ZDOTDIR\" \"T=$NT_THEME\" \"S=$NANOTUNNEL_SHELL\"\n")).unwrap();
            Command::new("chmod").arg("+x").arg(&p).status().unwrap();
        }
        let run = |cfg: Option<&str>, path: &str| {
            if let Some(c) = cfg {
                std::fs::write(nt.join("shell/config"), c).unwrap();
            }
            let o = Command::new("/bin/sh")
                .arg(nt.join("shell/start.sh"))
                .env("HOME", &home)
                .env("PATH", path)
                .env("SHELL", bin.join("loginsh"))
                .env_remove("ZDOTDIR")
                .env_remove("NANOTUNNEL_SHELL")
                .output()
                .unwrap();
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        };
        let full = format!("{}:/usr/bin:/bin", bin.display());
        // no config → default style → login shell
        assert!(run(None, &full).starts_with("loginsh -l"), "{}", run(None, &full));
        let out = run(Some("STYLE=styled\nPREFER=zsh\nTHEME=paradox\n"), &full);
        assert!(out.starts_with("zsh -l ZD=") && out.contains("/.nanotunnel/shell/zsh") && out.contains("T=paradox S=styled"), "{out}");
        let out = run(Some("STYLE=styled\nPREFER=bash\nTHEME=../../etc\n"), &full);
        assert!(out.starts_with("bash --rcfile") && out.contains("bash/bashrc -i") && out.contains("T=night-owl"), "{out}");
        // zsh preferred but missing → bash
        std::fs::remove_file(bin.join("zsh")).unwrap();
        let only = format!("{}", bin.display());
        let out = run(Some("STYLE=styled\nPREFER=zsh\nTHEME=gone\n"), &only);
        assert!(out.starts_with("bash --rcfile") && out.contains("T=night-owl"), "{out}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
