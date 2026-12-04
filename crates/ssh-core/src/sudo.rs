//! sudo for server administration (service control, updates, firewall, disk usage).
//!
//! The password lives only in memory, per connection (inside `SshSession`):
//! never written to disk or the keychain, never logged, zeroized when it is
//! forgotten, replaced or the connection is dropped/disconnected.
//!
//! How a command runs:
//! - login user is root: plain `sh -c` (no sudo at all);
//! - `sudo -n true` works (NOPASSWD rule): `sudo -n -- sh -c '<cmd>'`;
//! - otherwise: `sudo -S -k -p '' -- sh -c '<cmd>'` with the password as the
//!   first line on stdin. `-k` makes sudo ignore (and not create) a cached
//!   timestamp, so it *always* reads that line: the password can never leak
//!   into the command's own stdin, and nothing is left authorised on the server.
//!
//! The mode is probed once per connection (one exec, on the first admin action).

use std::sync::Mutex;
use std::time::Duration;

use russh::ChannelMsg;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::{Error, SshSession};

/// Per-connection sudo state. Dropping it zeroizes the password.
#[derive(Default)]
pub struct SudoState {
    password: Mutex<Option<Zeroizing<String>>>,
    mode: Mutex<Option<SudoMode>>,
}

impl SudoState {
    /// Forget the password and the probed mode (zeroizes the password).
    pub fn forget(&self) {
        self.password.lock().unwrap().take();
        self.mode.lock().unwrap().take();
    }
    fn password(&self) -> Option<Zeroizing<String>> {
        self.password.lock().unwrap().clone()
    }
    fn clear_password(&self) {
        self.password.lock().unwrap().take();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SudoMode {
    /// Logged in as root: no sudo needed.
    Root,
    /// `sudo -n true` succeeded (NOPASSWD, or the policy needs no auth).
    NoPassword,
    /// sudo needs the user's password.
    Password,
    /// sudo is not installed.
    Missing,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SudoStatus {
    pub mode: SudoMode,
    /// A password is held in memory for this connection.
    pub has_password: bool,
}

/// Errors the UI reacts to. The `SUDO_*:` prefixes are matched by `src/sudo.ts`
/// (Tauri commands return plain strings), which strips them before display.
#[derive(Debug, thiserror::Error)]
pub enum SudoError {
    #[error("SUDO_PASSWORD_REQUIRED: sudo needs your password")]
    PasswordRequired,
    #[error("SUDO_WRONG_PASSWORD: the sudo password is wrong (it was not kept)")]
    WrongPassword,
    #[error("sudo is not installed on this server")]
    Missing,
    #[error("your user is not allowed to use sudo on this server: {0}")]
    NotAllowed(String),
    #[error("the password must be one line")]
    BadPassword,
    #[error("{0}")]
    Ssh(#[from] Error),
    #[error("{0}")]
    Other(String),
}

pub type SudoResult<T> = std::result::Result<T, SudoError>;

impl From<russh::Error> for SudoError {
    fn from(e: russh::Error) -> Self {
        Self::Ssh(e.into())
    }
}

/// Output of one command run as root (or as the login user when `sudo` is false).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SudoOutput {
    pub code: Option<u32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

/// Options for [`SshSession::exec_as`].
pub struct ExecOpts<'a> {
    /// Run as root (through sudo unless already root).
    pub sudo: bool,
    /// Bytes for the command's stdin. `None` = /dev/null.
    pub stdin: Option<&'a [u8]>,
    pub timeout: Duration,
    /// Receives stdout as it arrives (streamed logs). It is still captured too.
    pub on_output: Option<&'a mut (dyn FnMut(&[u8]) + Send)>,
}

impl Default for ExecOpts<'_> {
    fn default() -> Self {
        Self { sudo: true, stdin: None, timeout: Duration::from_secs(120), on_output: None }
    }
}

const MAX_CAPTURE: usize = 8 << 20;

/// Single-quote a value for a POSIX shell: `it's` → `'it'\''s'`.
/// Everything inside single quotes is literal (no `$`, backtick or `\` escapes),
/// so the only character to handle is the quote itself.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The remote command line for `script` in `mode`. Always wrapped in an outer
/// `sh -c` so the login shell (fish, csh, …) doesn't matter, and with
/// `LC_ALL=C` so sudo's messages are English for [`classify`].
pub fn wrap_command(script: &str, mode: Option<SudoMode>, stdin: bool) -> String {
    let body = if stdin { script.to_string() } else { format!("exec </dev/null; {script}") };
    let inner = sh_quote(&body);
    let outer = match mode {
        None | Some(SudoMode::Root) | Some(SudoMode::Missing) => format!("sh -c {inner}"),
        Some(SudoMode::NoPassword) => format!("LC_ALL=C sudo -n -- sh -c {inner}"),
        Some(SudoMode::Password) => format!("LC_ALL=C sudo -S -k -p '' -- sh -c {inner}"),
    };
    // The outer layer is ours; `inner` is quoted once more for it.
    format!("sh -c {}", sh_quote(&outer))
}

/// What sudo's own stderr says about the attempt (exit code 1 from sudo).
#[derive(Debug, PartialEq)]
pub enum Verdict {
    Ok,
    WrongPassword,
    PasswordRequired,
    NotAllowed(String),
}

pub fn classify(code: Option<u32>, stderr: &str) -> Verdict {
    if code == Some(0) {
        return Verdict::Ok;
    }
    let s = stderr;
    if s.contains("is not in the sudoers file") || s.contains("may not run sudo") || s.contains("is not allowed to execute") {
        let line = s.lines().find(|l| l.contains("sudoers") || l.contains("not allowed") || l.contains("may not")).unwrap_or(s);
        return Verdict::NotAllowed(line.trim().trim_start_matches("sudo: ").to_string());
    }
    if s.contains("incorrect password attempt") || s.contains("Sorry, try again") || s.contains("no password was provided") {
        return Verdict::WrongPassword;
    }
    if s.contains("a password is required") || s.contains("a terminal is required") {
        return Verdict::PasswordRequired;
    }
    Verdict::Ok // the command itself failed; the caller looks at code/stderr
}

fn valid_password(p: &str) -> bool {
    !p.is_empty() && p.len() <= 1024 && !p.contains(['\n', '\r', '\0'])
}

const PROBE: &str = "if [ \"$(id -u)\" = 0 ]; then echo root; \
    elif ! command -v sudo >/dev/null 2>&1; then echo missing; \
    elif LC_ALL=C sudo -n true </dev/null >/dev/null 2>&1; then echo nopasswd; \
    else echo password; fi";

impl SshSession {
    /// The probed sudo mode (one exec the first time per connection).
    pub async fn sudo_mode(&self) -> SudoResult<SudoMode> {
        if let Some(m) = *self.sudo_state().mode.lock().unwrap() {
            return Ok(m);
        }
        let (_, out) = self.exec_capture(&format!("sh -c {}", sh_quote(PROBE))).await?;
        let mode = match String::from_utf8_lossy(&out).trim() {
            "root" => SudoMode::Root,
            "missing" => SudoMode::Missing,
            "nopasswd" => SudoMode::NoPassword,
            "password" => SudoMode::Password,
            other => return Err(SudoError::Other(format!("could not check sudo: {other:?}"))),
        };
        *self.sudo_state().mode.lock().unwrap() = Some(mode);
        Ok(mode)
    }

    pub async fn sudo_status(&self) -> SudoResult<SudoStatus> {
        let mode = self.sudo_mode().await?;
        Ok(SudoStatus { mode, has_password: self.sudo_state().password().is_some() })
    }

    /// Check `password` with `sudo -S -k -p '' true` and keep it in memory if it works.
    pub async fn sudo_set_password(&self, password: String) -> SudoResult<()> {
        let password = Zeroizing::new(password);
        if !valid_password(&password) {
            return Err(SudoError::BadPassword);
        }
        match self.sudo_mode().await? {
            SudoMode::Missing => return Err(SudoError::Missing),
            SudoMode::Root | SudoMode::NoPassword => return Ok(()), // not needed
            SudoMode::Password => {}
        }
        let o = self.run_raw(&wrap_command("true", Some(SudoMode::Password), false), Some(&password), None, ExecOpts::default()).await?;
        match classify(o.code, &o.stderr) {
            Verdict::Ok if o.code == Some(0) => {
                *self.sudo_state().password.lock().unwrap() = Some(password);
                Ok(())
            }
            Verdict::NotAllowed(m) => Err(SudoError::NotAllowed(m)),
            Verdict::PasswordRequired | Verdict::WrongPassword => Err(SudoError::WrongPassword),
            Verdict::Ok => Err(SudoError::Other(format!("sudo failed: {}", o.stderr.trim()))),
        }
    }

    /// Drop the password (zeroized) and the probed mode.
    pub fn sudo_forget(&self) {
        self.sudo_state().forget();
    }

    /// `sh -c <cmd>` as root through sudo (or directly when root). 120 s limit.
    pub async fn exec_sudo(&self, cmd: &str) -> SudoResult<SudoOutput> {
        self.exec_as(cmd, ExecOpts::default()).await
    }

    /// Run `script` (a `sh` script) as root (`opts.sudo`) or as the login user.
    /// Never prompts: returns [`SudoError::PasswordRequired`] when a password
    /// is needed and none is held; a rejected password is forgotten and
    /// reported as [`SudoError::WrongPassword`].
    pub async fn exec_as(&self, script: &str, opts: ExecOpts<'_>) -> SudoResult<SudoOutput> {
        if !opts.sudo {
            let cmd = wrap_command(script, None, opts.stdin.is_some());
            return self.run_raw(&cmd, None, opts.stdin, opts).await;
        }
        let mode = self.sudo_mode().await?;
        let pw = match mode {
            SudoMode::Missing => return Err(SudoError::Missing),
            SudoMode::Password => Some(self.sudo_state().password().ok_or(SudoError::PasswordRequired)?),
            _ => None,
        };
        let cmd = wrap_command(script, Some(mode), opts.stdin.is_some());
        let stdin = opts.stdin;
        let o = self.run_raw(&cmd, pw.as_ref(), stdin, opts).await?;
        if mode == SudoMode::Root {
            return Ok(o);
        }
        match classify(o.code, &o.stderr) {
            Verdict::Ok => Ok(o),
            Verdict::WrongPassword => {
                // Changed on the server since it was checked: don't try it again.
                self.sudo_state().clear_password();
                Err(SudoError::WrongPassword)
            }
            Verdict::PasswordRequired => {
                // A NOPASSWD rule that went away: probe again next time.
                self.sudo_state().mode.lock().unwrap().take();
                Err(SudoError::PasswordRequired)
            }
            Verdict::NotAllowed(m) => Err(SudoError::NotAllowed(m)),
        }
    }

    /// One exec: optional password line, then `stdin`, then EOF; captures
    /// stdout/stderr (capped) and the exit code within `opts.timeout`.
    async fn run_raw(
        &self,
        cmd: &str,
        password: Option<&Zeroizing<String>>,
        stdin: Option<&[u8]>,
        mut opts: ExecOpts<'_>,
    ) -> SudoResult<SudoOutput> {
        let mut ch = self.open_exec(cmd).await?;
        if let Some(pw) = password {
            let mut line = Zeroizing::new(Vec::with_capacity(pw.len() + 1));
            line.extend_from_slice(pw.as_bytes());
            line.push(b'\n');
            ch.data(&line[..]).await?;
        }
        if let Some(data) = stdin {
            ch.data(data).await?;
        }
        ch.eof().await?;
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let mut code = None;
        let res = tokio::time::timeout(opts.timeout, async {
            while let Some(m) = ch.wait().await {
                match m {
                    ChannelMsg::Data { data } => {
                        if let Some(f) = opts.on_output.as_mut() {
                            f(&data);
                        }
                        if out.len() < MAX_CAPTURE {
                            out.extend_from_slice(&data);
                        }
                    }
                    ChannelMsg::ExtendedData { data, .. } if err.len() < 256 * 1024 => err.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    _ => {}
                }
            }
        })
        .await;
        let timed_out = res.is_err();
        if timed_out {
            ch.close().await.ok();
        }
        Ok(SudoOutput {
            code,
            stdout: String::from_utf8_lossy(&out).into_owned(),
            stderr: String::from_utf8_lossy(&err).into_owned(),
            timed_out,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Run a command line through a real local `sh` and return stdout.
    fn sh_run(cmdline: &str) -> String {
        let out = std::process::Command::new("sh").arg("-c").arg(cmdline).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn quoting_basic() {
        assert_eq!(sh_quote(""), "''");
        assert_eq!(sh_quote("abc"), "'abc'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote("''"), r"''\'''\'''");
    }

    #[test]
    fn quoting_roundtrips_through_sh() {
        let nasty = [
            "plain",
            "it's",
            "$(id) `id` $HOME ${X:-y}",
            "a; rm -rf / # not run",
            "back\\slash \\' \\\\",
            "line1\nline2",
            "\"double\" 'single' \t tab",
            "* ? [a-z] ~ & | < > ! %",
            "ünïcødé ✓",
        ];
        for s in nasty {
            assert_eq!(sh_run(&format!("printf %s {}", sh_quote(s))), s, "value {s:?}");
        }
    }

    #[test]
    fn wrapped_command_runs_script_literally() {
        // Without sudo the wrapper is two nested sh -c layers; the script must
        // arrive intact (quotes, $, backticks) and stdin must be /dev/null.
        let script = "printf '%s|' \"it's\" '$HOME' '`x`'; cat; echo end";
        assert_eq!(sh_run(&wrap_command(script, None, false)), "it's|$HOME|`x`|end\n");
        assert_eq!(sh_run(&wrap_command(script, Some(SudoMode::Root), false)), "it's|$HOME|`x`|end\n");
    }

    #[test]
    fn wrap_command_shapes() {
        let c = wrap_command("id -u", Some(SudoMode::Password), false);
        assert!(c.starts_with("sh -c 'LC_ALL=C sudo -S -k -p '\\'''\\'' -- sh -c "), "{c}");
        let c = wrap_command("id -u", Some(SudoMode::NoPassword), true);
        assert!(c.contains("sudo -n -- sh -c"), "{c}");
        assert!(!c.contains("/dev/null"), "{c}");
    }

    #[test]
    fn sudo_layer_receives_one_argument() {
        // Replace `sudo` by a stub that prints its argv: the script must be
        // exactly one argument after `sh -c`, unchanged.
        let script = "echo 'a b'; echo \"$1\" `x` it's";
        let wrapped = wrap_command(script, Some(SudoMode::NoPassword), false);
        let stub = "sudo() { while [ $# -gt 0 ]; do printf '[%s]' \"$1\"; shift; done; }; ";
        // Strip our outer `sh -c '...'` and run its body with the stub defined.
        let body = sh_run(&format!("printf %s {}", &wrapped[6..]));
        let printed = sh_run(&format!("{stub}{body}"));
        let expected = format!("[-n][--][sh][-c][exec </dev/null; {script}]");
        assert_eq!(printed, expected);
    }

    #[test]
    fn classify_sudo_messages() {
        assert_eq!(classify(Some(0), ""), Verdict::Ok);
        let wrong = "Sorry, try again.\nsudo: no password was provided\nsudo: 1 incorrect password attempt\n";
        assert_eq!(classify(Some(1), wrong), Verdict::WrongPassword);
        assert_eq!(classify(Some(1), "sudo: a password is required\n"), Verdict::PasswordRequired);
        assert_eq!(
            classify(Some(1), "dev is not in the sudoers file.  This incident will be reported.\n"),
            Verdict::NotAllowed("dev is not in the sudoers file.  This incident will be reported.".into())
        );
        assert!(matches!(classify(Some(1), "Sorry, user dev may not run sudo on box.\n"), Verdict::NotAllowed(_)));
        // The command's own failure is not a sudo problem.
        assert_eq!(classify(Some(3), "Failed to start x.service: Unit x.service not found.\n"), Verdict::Ok);
    }

    #[test]
    fn password_rules() {
        assert!(valid_password("s3cr3t 'with' $pecial"));
        assert!(!valid_password(""));
        assert!(!valid_password("a\nb"));
        assert!(!valid_password("a\rb"));
    }

    #[test]
    fn forget_clears() {
        let s = SudoState::default();
        *s.password.lock().unwrap() = Some(Zeroizing::new("pw".into()));
        *s.mode.lock().unwrap() = Some(SudoMode::Password);
        s.forget();
        assert!(s.password().is_none());
        assert!(s.mode.lock().unwrap().is_none());
    }
}
