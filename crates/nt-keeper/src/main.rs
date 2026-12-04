//! nt-keeper: nanoTunnel's tiny session keeper (a minimal tmux/dtach
//! replacement). Terminal sessions survive closing the app or an SSH
//! disconnect, with nothing but this one static binary on the server.
//!
//! # CLI
//!
//! ```text
//! nt-keeper attach NAME [--cols N] [--rows N] [-- CMD [ARGS...]]
//! nt-keeper list          # JSON array of sessions
//! nt-keeper kill NAME     # exit 1 if not found
//! nt-keeper peek NAME [--lines N]   # the screen as plain text (no attach, no resize)
//! nt-keeper rename OLD NEW          # exit 1 OLD not found, 3 NEW exists
//! nt-keeper version
//! ```
//! NAME is `[A-Za-z0-9_-]{1,48}` (anything else: exit 2).
//!
//! # Files (nothing is written outside `$NT_HOME`, default `$HOME/.nanotunnel`)
//!
//! * `$NT_HOME/run/NAME.sock`: one unix socket per session (dir 0700, socket 0600).
//! * `$NT_HOME/log/keeper.log`: short event log, truncated past 256 KB.
//!
//! # Processes
//!
//! `attach` connects to `run/NAME.sock`. If nobody listens there, it binds the
//! socket itself (bind is the lock against a concurrent attach), then
//! double-forks + setsid a daemon that inherits the listening socket, opens a
//! PTY and runs CMD (default: the login shell as `-bash`/`-zsh`/...) with
//! TERM=xterm-256color, COLORTERM=truecolor, NT_SESSION=NAME in `$HOME`.
//! The daemon is one poll() loop without timers (a 10-minute housekeeping
//! wake-up only) and exits when the shell does, removing its socket.
//! Every connection's peer uid (SO_PEERCRED) must equal our own.
//!
//! # Wire protocol (unix stream socket)
//!
//! Every message, both directions, is a frame:
//! `[type: u8][len: u32 big-endian][payload: len bytes]`, len <= 1 MiB.
//!
//! Client → daemon:
//! * `H` HELLO   cols:u16 rows:u16 — become a terminal client. The daemon applies
//!   the size, then replies with OUTPUT frames holding the redraw: reset, up to
//!   1000 lines of scrollback, the screen, cursor, SGR, input modes, title.
//! * `D` DATA    keyboard bytes for the PTY.
//! * `W` WINSIZE cols:u16 rows:u16 — the latest attached/resizing client's size
//!   is applied to the PTY (TIOCSWINSZ → the shell gets SIGWINCH).
//! * `X` DETACH  (empty) — this client leaves; the session keeps running.
//! * `Q` QUERY   (empty) — daemon answers one INFO frame and closes.
//! * `K` KILL    (empty) — SIGHUP+SIGTERM to the session's process groups,
//!   SIGKILL after 2 s; the daemon closes the connection when it has exited.
//! * `P` PEEK    lines:u16 (0 = all) — daemon answers one TEXT frame (the
//!   screen model as plain text, last `lines` non-blank rows) and closes.
//! * `R` RENAME  new name — the daemon hard-links its socket to run/NEW.sock
//!   (fails if that exists) and removes the old one; answers INFO or FAIL.
//!   Sessions started by an older keeper ignore P/R (the client times out: exit 4).
//!
//! Daemon → client:
//! * `O` OUTPUT  terminal bytes (the same stream goes to every client).
//! * `E` EXIT    status:i32 (exit code, 128+signal, or -1 unknown); then close.
//! * `I` INFO    JSON `{"name","pid","clients","created","activity","cmd"}`.
//! * `T` TEXT    plain text (answer to PEEK).
//! * `F` FAIL    error message (answer to RENAME); then close.

#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

mod proto;
mod redraw;

#[cfg(target_os = "linux")]
mod client;
#[cfg(target_os = "linux")]
mod daemon;
#[cfg(target_os = "linux")]
mod sys;

pub fn valid_name(name: &str) -> bool {
    (1..=48).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

const USAGE: &str = "usage: nt-keeper attach NAME [--cols N] [--rows N] [-- CMD [ARGS...]]
       nt-keeper list
       nt-keeper kill NAME
       nt-keeper peek NAME [--lines N]
       nt-keeper rename OLD NEW
       nt-keeper version";

fn usage() -> i32 {
    eprintln!("{USAGE}");
    2
}

fn bad_name(name: &str) -> i32 {
    eprintln!("nt-keeper: invalid session name {name:?} (use 1-48 of A-Z a-z 0-9 _ -)");
    2
}

fn dim(v: Option<String>) -> Result<u16, ()> {
    v.and_then(|s| s.parse::<u16>().ok()).filter(|n| *n > 0).ok_or(())
}

#[cfg(target_os = "linux")]
fn cli(args: Vec<String>) -> i32 {
    let mut it = args.into_iter();
    match it.next().as_deref() {
        Some("attach") => {
            let (mut name, mut cols, mut rows, mut cmd) = (None, None, None, Vec::new());
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--" => {
                        cmd = it.by_ref().collect();
                        break;
                    }
                    "--cols" => match dim(it.next()) {
                        Ok(n) => cols = Some(n),
                        Err(()) => return usage(),
                    },
                    "--rows" => match dim(it.next()) {
                        Ok(n) => rows = Some(n),
                        Err(()) => return usage(),
                    },
                    _ if name.is_none() && !a.starts_with("--") => name = Some(a),
                    _ => return usage(),
                }
            }
            let Some(name) = name else { return usage() };
            if !valid_name(&name) {
                return bad_name(&name);
            }
            client::attach(&name, cols, rows, cmd)
        }
        Some("list") => client::list(),
        Some("kill") => match (it.next(), it.next()) {
            (Some(name), None) if valid_name(&name) => client::kill(&name),
            (Some(name), None) => bad_name(&name),
            _ => usage(),
        },
        Some("peek") => {
            let (mut name, mut lines) = (None, 0u16);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--lines" => match it.next().and_then(|s| s.parse::<u16>().ok()) {
                        Some(n) => lines = n.min(redraw::PEEK_MAX),
                        None => return usage(),
                    },
                    _ if name.is_none() && !a.starts_with("--") => name = Some(a),
                    _ => return usage(),
                }
            }
            let Some(name) = name else { return usage() };
            if !valid_name(&name) {
                return bad_name(&name);
            }
            client::peek(&name, lines)
        }
        Some("rename") => match (it.next(), it.next(), it.next()) {
            (Some(old), Some(_), None) if !valid_name(&old) => bad_name(&old),
            (Some(_), Some(new), None) if !valid_name(&new) => bad_name(&new),
            (Some(old), Some(new), None) => client::rename(&old, &new),
            _ => usage(),
        },
        Some("version" | "--version" | "-V") => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            0
        }
        _ => usage(),
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    std::process::exit(cli(std::env::args().skip(1).collect()));
    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("nt-keeper runs on Linux servers only");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for ok in ["nt-1", "a", "A_b-9", &"x".repeat(48)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "a.b", "a b", "../x", "a/b", "é", "nt;rm", &"x".repeat(49)] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cli_rejects_bad_names_and_usage() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(cli(v(&["attach", "bad.name"])), 2);
        assert_eq!(cli(v(&["kill", "bad/name"])), 2);
        assert_eq!(cli(v(&["attach"])), 2);
        assert_eq!(cli(v(&["attach", "ok", "--cols", "0"])), 2);
        assert_eq!(cli(v(&["frobnicate"])), 2);
        assert_eq!(cli(v(&["version"])), 0);
        assert_eq!(cli(v(&["peek"])), 2);
        assert_eq!(cli(v(&["peek", "a.b"])), 2);
        assert_eq!(cli(v(&["peek", "ok", "--lines"])), 2);
        assert_eq!(cli(v(&["peek", "ok", "--lines", "x"])), 2);
        assert_eq!(cli(v(&["rename", "ok"])), 2);
        assert_eq!(cli(v(&["rename", "ok", "bad name"])), 2);
        assert_eq!(cli(v(&["rename", "../x", "ok"])), 2);
        assert_eq!(cli(v(&["rename", "a", "b", "c"])), 2);
    }
}
