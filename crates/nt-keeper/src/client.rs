//! The `attach`, `list` and `kill` commands (the short-lived side).

use std::path::PathBuf;
use std::time::{Duration, Instant};

use crate::daemon::{self, Spec};
use crate::proto::{self, Decoder};
use crate::sys::{self, Fd};

fn sock_path(name: &str) -> PathBuf {
    sys::run_dir().join(format!("{name}.sock"))
}

fn send(fd: Fd, t: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut b = Vec::with_capacity(5 + payload.len());
    proto::encode(t, payload, &mut b);
    sys::write_all(fd, &b, true)
}

fn is_stale(e: &std::io::Error) -> bool {
    sys::errno_is(e, libc::ECONNREFUSED)
}

pub fn attach(name: &str, cols: Option<u16>, rows: Option<u16>, cmd: Vec<String>) -> i32 {
    let run = sys::run_dir();
    if let Err(e) = sys::private_dir(&run) {
        eprintln!("nt-keeper: {}: {e}", run.display());
        return 1;
    }
    let path = sock_path(name);
    // The real terminal size wins; the flags are for when it is unknown.
    let (cols, rows) = sys::winsize(0).unwrap_or((cols.unwrap_or(80), rows.unwrap_or(24)));
    let mut tries = 0;
    let fd = loop {
        match sys::connect(&path) {
            Ok(fd) => break fd,
            Err(e) if (sys::errno_is(&e, libc::ENOENT) || is_stale(&e)) && tries < 20 => {
                tries += 1;
                if is_stale(&e) {
                    let _ = std::fs::remove_file(&path);
                }
                let spec = Spec { name: name.to_string(), cmd: cmd.clone(), cols, rows };
                match daemon::spawn(&path, spec) {
                    Ok(()) => {}
                    Err(e) if sys::errno_is(&e, libc::EADDRINUSE) => std::thread::sleep(Duration::from_millis(50)),
                    Err(e) => {
                        eprintln!("nt-keeper: cannot start session {name}: {e}");
                        return 1;
                    }
                }
            }
            Err(e) => {
                eprintln!("nt-keeper: {}: {e}", path.display());
                return 1;
            }
        }
    };
    session(fd, cols, rows)
}

/// Proxies the terminal until the session ends, the daemon goes away or our
/// terminal hangs up (then only this client detaches).
fn session(fd: Fd, cols: u16, rows: u16) -> i32 {
    let sig = sys::signal_fd(&[libc::SIGWINCH, libc::SIGHUP, libc::SIGTERM, libc::SIGINT, libc::SIGQUIT]).unwrap_or(-1);
    let raw = sys::RawMode::enable(0);
    let done = |code: i32| {
        if let Some(r) = &raw {
            r.restore();
        }
        code
    };
    let detach = || {
        let _ = send(fd, proto::DETACH, b"");
        done(0)
    };
    if send(fd, proto::HELLO, &proto::size_payload(cols, rows)).is_err() {
        return done(1);
    }
    let mut dec = Decoder::default();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let mut pfds = [
            libc::pollfd { fd, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: 0, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: sig, events: libc::POLLIN, revents: 0 },
        ];
        if sys::poll(&mut pfds, -1).is_err() {
            continue;
        }
        if pfds[0].revents != 0 {
            match sys::read(fd, &mut buf) {
                Ok(n) if n > 0 => dec.push(&buf[..n]),
                Err(e) if sys::errno_is(&e, libc::EAGAIN) => {}
                _ => return done(0), // daemon gone
            }
            loop {
                match dec.next_frame() {
                    Ok(Some((proto::OUTPUT, p))) => {
                        if sys::write_all(1, &p, false).is_err() {
                            return detach(); // our terminal is gone
                        }
                    }
                    Ok(Some((proto::EXIT, p))) => {
                        let code = <[u8; 4]>::try_from(p.as_slice()).map(i32::from_be_bytes).unwrap_or(-1);
                        return done(if code >= 0 { code & 0xff } else { 0 });
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(_) => return done(1),
                }
            }
        }
        if pfds[1].revents & libc::POLLIN != 0 {
            match sys::read(0, &mut buf) {
                Ok(n) if n > 0 => {
                    if send(fd, proto::DATA, &buf[..n]).is_err() {
                        return done(0);
                    }
                }
                Err(e) if sys::errno_is(&e, libc::EAGAIN) => {}
                _ => return detach(), // EOF / EIO: SSH closed
            }
        } else if pfds[1].revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            return detach();
        }
        if pfds[2].revents != 0 {
            for s in sys::read_signals(sig) {
                if s as libc::c_int == libc::SIGWINCH {
                    if let Some((c, r)) = sys::winsize(0) {
                        let _ = send(fd, proto::WINSIZE, &proto::size_payload(c, r));
                    }
                } else {
                    return detach();
                }
            }
        }
    }
}

/// Sends QUERY and waits (bounded) for the INFO answer.
fn query(fd: Fd) -> Option<serde_json::Value> {
    send(fd, proto::QUERY, b"").ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut dec = Decoder::default();
    let mut buf = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || sys::poll_one(fd, libc::POLLIN, left.as_millis() as i32 + 1).ok()? == 0 {
            return None;
        }
        let n = sys::read(fd, &mut buf).ok()?;
        if n == 0 {
            return None;
        }
        dec.push(&buf[..n]);
        while let Some((t, p)) = dec.next_frame().ok()? {
            if t == proto::INFO {
                return serde_json::from_slice(&p).ok();
            }
        }
    }
}

pub fn list() -> i32 {
    let mut names: Vec<String> = std::fs::read_dir(sys::run_dir())
        .map(|rd| {
            rd.filter_map(|e| {
                let n = e.ok()?.file_name().into_string().ok()?;
                let stem = n.strip_suffix(".sock")?;
                crate::valid_name(stem).then(|| stem.to_string())
            })
            .collect()
        })
        .unwrap_or_default();
    names.sort();
    let mut out = Vec::new();
    for name in names {
        let path = sock_path(&name);
        match sys::connect(&path) {
            Ok(fd) => {
                if let Some(v) = query(fd) {
                    out.push(v);
                }
                sys::close(fd);
            }
            Err(e) if is_stale(&e) => {
                let _ = std::fs::remove_file(&path);
            }
            Err(_) => {}
        }
    }
    println!("{}", serde_json::Value::Array(out));
    0
}

pub fn kill(name: &str) -> i32 {
    let path = sock_path(name);
    let fd = match sys::connect(&path) {
        Ok(fd) => fd,
        Err(e) => {
            if is_stale(&e) {
                let _ = std::fs::remove_file(&path);
            }
            eprintln!("nt-keeper: no session named {name}");
            return 1;
        }
    };
    if send(fd, proto::KILL, b"").is_err() {
        eprintln!("nt-keeper: no session named {name}");
        return 1;
    }
    // The daemon closes the connection when it exits (socket already removed).
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut buf = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            eprintln!("nt-keeper: session {name} did not end in time");
            return 1;
        }
        match sys::poll_one(fd, libc::POLLIN, left.as_millis() as i32 + 1) {
            Ok(0) => continue,
            Ok(_) => match sys::read(fd, &mut buf) {
                Ok(n) if n > 0 => continue,
                _ => return 0,
            },
            Err(_) => return 0,
        }
    }
}
