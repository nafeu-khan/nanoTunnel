//! The per-session daemon: owns the PTY and the shell, keeps a vt100 model of
//! the screen, serves any number of clients on `$NT_HOME/run/NAME.sock`.
//! Single-threaded, one poll() loop, no timers while idle (a 10-minute
//! housekeeping wake-up re-creates the socket if someone deleted it).

use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::proto::{self, Decoder};
use crate::redraw;
use crate::sys::{self, Fd};

pub struct Spec {
    pub name: String,
    /// Empty: the user's login shell.
    pub cmd: Vec<String>,
    pub cols: u16,
    pub rows: u16,
}

/// Stop reading the PTY while a client has this much unsent output...
const HIGH_WATER: usize = 1 << 20;
/// ...and drop that client if it stays stuck this long.
const STUCK: Duration = Duration::from_secs(30);
const HOUSEKEEP: Duration = Duration::from_secs(600);
const KILL_GRACE: Duration = Duration::from_secs(2);
/// Stop reading clients while this much input is waiting for the PTY.
const INPUT_LIMIT: usize = 256 * 1024;

/// Binds the socket, double-forks the daemon, returns in the caller once the
/// socket accepts connections. EADDRINUSE: another process owns the name.
pub fn spawn(sock: &Path, spec: Spec) -> io::Result<()> {
    let listen = sys::listen(sock)?;
    match unsafe { libc::fork() } {
        -1 => {
            let e = io::Error::last_os_error();
            sys::close(listen);
            let _ = std::fs::remove_file(sock);
            Err(e)
        }
        0 => unsafe {
            libc::setsid();
            if libc::fork() == 0 {
                run(listen, sock.to_path_buf(), spec)
            }
            libc::_exit(0)
        },
        pid => {
            sys::close(listen);
            unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
            Ok(())
        }
    }
}

#[derive(PartialEq, Eq)]
enum Kind {
    New,
    Client { seq: u64, cols: u16, rows: u16 },
    Query,
    Killer,
}

struct Conn {
    fd: Fd,
    dec: Decoder,
    out: Vec<u8>,
    off: usize,
    kind: Kind,
    close_after_flush: bool,
    dead: bool,
}

impl Conn {
    fn pending(&self) -> usize {
        self.out.len() - self.off
    }

    fn is_client(&self) -> bool {
        matches!(self.kind, Kind::Client { .. })
    }

    fn flush(&mut self) {
        while self.off < self.out.len() {
            match sys::write(self.fd, &self.out[self.off..], true) {
                Ok(0) => {
                    self.dead = true;
                    break;
                }
                Ok(n) => self.off += n,
                Err(e) if sys::errno_is(&e, libc::EAGAIN) => break,
                Err(_) => {
                    self.dead = true;
                    break;
                }
            }
        }
        if self.off == self.out.len() {
            self.out.clear();
            self.off = 0;
            if self.close_after_flush {
                self.dead = true;
            }
        } else if self.off > 256 * 1024 {
            self.out.drain(..self.off);
            self.off = 0;
        }
    }
}

struct Daemon {
    name: String,
    sock: PathBuf,
    sock_ino: u64,
    listen: Fd,
    master: Fd,
    sig: Fd,
    child: libc::pid_t,
    parser: redraw::Term,
    conns: Vec<Conn>,
    created: i64,
    activity: i64,
    cmd_label: String,
    seq: u64,
    size: (u16, u16),
    to_master: Vec<u8>,
    master_hup: bool,
    kill_deadline: Option<Instant>,
    paused_since: Option<Instant>,
    last_housekeep: Instant,
    buf: Vec<u8>,
}

fn run(listen: Fd, sock: PathBuf, spec: Spec) -> ! {
    sys::null_stdio();
    sys::close_fds_except(&[listen]);
    unsafe {
        libc::chdir(c"/".as_ptr());
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
    let fail = |what: &str, e: io::Error| -> ! {
        sys::log(&format!("{}: {what}: {e}", spec.name));
        let _ = std::fs::remove_file(&sock);
        std::process::exit(1)
    };
    let sig = sys::signal_fd(&[libc::SIGCHLD, libc::SIGTERM, libc::SIGINT]).unwrap_or_else(|e| fail("signalfd", e));
    let sock_ino = std::fs::metadata(&sock).map(|m| m.ino()).unwrap_or(0);

    let (mut master, mut slave) = (-1, -1);
    let ws = libc::winsize { ws_row: spec.rows, ws_col: spec.cols, ws_xpixel: 0, ws_ypixel: 0 };
    if unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null(), &ws) } != 0 {
        fail("openpty", io::Error::last_os_error());
    }
    sys::set_cloexec(master);

    // Everything the child needs is prepared before fork().
    let (prog, argv, label) = if spec.cmd.is_empty() {
        let shell = sys::login_shell();
        let base = shell.rsplit('/').next().unwrap_or("sh").to_string();
        let label = format!("-{base}");
        (sys::cstr(&shell), vec![sys::cstr(&label)], label)
    } else {
        (sys::cstr(&spec.cmd[0]), spec.cmd.iter().map(sys::cstr).collect(), spec.cmd.join(" "))
    };
    std::env::set_var("TERM", "xterm-256color");
    std::env::set_var("COLORTERM", "truecolor");
    std::env::set_var("NT_SESSION", &spec.name);
    let home = sys::cstr(sys::home());

    let child = unsafe { libc::fork() };
    if child < 0 {
        fail("fork", io::Error::last_os_error());
    }
    if child == 0 {
        unsafe {
            libc::setsid();
            libc::ioctl(slave, libc::TIOCSCTTY, 0);
            for t in 0..3 {
                libc::dup2(slave, t);
            }
            if slave > 2 {
                libc::close(slave);
            }
            libc::close(master);
            sys::reset_signals();
            libc::chdir(home.as_ptr());
            let mut ptrs: Vec<*const libc::c_char> = argv.iter().map(|a| a.as_ptr()).collect();
            ptrs.push(std::ptr::null());
            libc::execvp(prog.as_ptr(), ptrs.as_ptr());
            let msg = format!(
                "nt-keeper: cannot run {}: {}\r\n",
                prog.to_string_lossy(),
                io::Error::last_os_error()
            );
            libc::write(2, msg.as_ptr().cast(), msg.len());
            libc::_exit(127);
        }
    }
    sys::close(slave);
    sys::set_nonblock(master, true);
    sys::set_nonblock(listen, true);
    sys::log(&format!("{}: started pid {child} ({label}) {}x{}", spec.name, spec.cols, spec.rows));

    let now = sys::now();
    let mut d = Daemon {
        name: spec.name,
        sock,
        sock_ino,
        listen,
        master,
        sig,
        child,
        parser: redraw::new_term(spec.rows, spec.cols),
        conns: Vec::new(),
        created: now,
        activity: now,
        cmd_label: label,
        seq: 0,
        size: (spec.cols, spec.rows),
        to_master: Vec::new(),
        master_hup: false,
        kill_deadline: None,
        paused_since: None,
        last_housekeep: Instant::now(),
        buf: vec![0; 64 * 1024],
    };
    d.main_loop()
}

impl Daemon {
    fn main_loop(&mut self) -> ! {
        loop {
            let backpressured = self.conns.iter().any(|c| c.is_client() && c.pending() > HIGH_WATER);
            let read_master = !self.master_hup && !backpressured;
            let mut mev = 0;
            if read_master {
                mev |= libc::POLLIN;
            }
            if !self.master_hup && !self.to_master.is_empty() {
                mev |= libc::POLLOUT;
            }
            let read_clients = self.to_master.len() < INPUT_LIMIT;
            let mut pfds = Vec::with_capacity(3 + self.conns.len());
            pfds.push(libc::pollfd { fd: self.listen, events: libc::POLLIN, revents: 0 });
            pfds.push(libc::pollfd { fd: self.sig, events: libc::POLLIN, revents: 0 });
            pfds.push(libc::pollfd { fd: if mev != 0 { self.master } else { -1 }, events: mev, revents: 0 });
            for c in &self.conns {
                let mut ev = 0;
                if read_clients {
                    ev |= libc::POLLIN;
                }
                if c.pending() > 0 {
                    ev |= libc::POLLOUT;
                }
                pfds.push(libc::pollfd { fd: c.fd, events: ev, revents: 0 });
            }

            // Backpressure bookkeeping: a client stuck past STUCK is dropped.
            let now = Instant::now();
            if backpressured {
                let since = *self.paused_since.get_or_insert(now);
                if now.duration_since(since) >= STUCK {
                    for c in self.conns.iter_mut().filter(|c| c.is_client() && c.pending() > HIGH_WATER) {
                        c.dead = true;
                    }
                    self.paused_since = None;
                }
            } else {
                self.paused_since = None;
            }
            let mut wait = HOUSEKEEP.saturating_sub(now.duration_since(self.last_housekeep));
            if let Some(k) = self.kill_deadline {
                wait = wait.min(k.saturating_duration_since(now));
            }
            if let Some(p) = self.paused_since {
                wait = wait.min((p + STUCK).saturating_duration_since(now));
            }
            let timeout = wait.as_millis().min(i32::MAX as u128) as i32 + 1;

            if sys::poll(&mut pfds, timeout).is_err() {
                continue;
            }

            if pfds[1].revents != 0 {
                self.handle_signals();
            }
            let mrev = pfds[2].revents;
            if mrev & libc::POLLOUT != 0 {
                self.write_master();
            }
            if read_master && mrev & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                self.read_master();
            }
            for i in 0..pfds.len() - 3 {
                let rev = pfds[3 + i].revents;
                if rev & libc::POLLOUT != 0 {
                    self.conns[i].flush();
                }
                if rev & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                    self.read_conn(i);
                }
            }
            if pfds[0].revents & libc::POLLIN != 0 {
                self.accept_all();
            }
            self.reap_conns();

            let now = Instant::now();
            if let Some(k) = self.kill_deadline {
                if now >= k {
                    self.signal_session(&[libc::SIGKILL]);
                    self.kill_deadline = Some(now + Duration::from_secs(3600));
                }
            }
            if now.duration_since(self.last_housekeep) >= HOUSEKEEP {
                self.last_housekeep = now;
                self.housekeep();
            }
        }
    }

    fn accept_all(&mut self) {
        loop {
            match sys::accept(self.listen) {
                Ok(fd) => {
                    if sys::peer_uid(fd) != Some(sys::uid()) {
                        sys::close(fd);
                        continue;
                    }
                    self.conns.push(Conn {
                        fd,
                        dec: Decoder::default(),
                        out: Vec::new(),
                        off: 0,
                        kind: Kind::New,
                        close_after_flush: false,
                        dead: false,
                    });
                }
                Err(e) if sys::errno_is(&e, libc::EINTR) => continue,
                Err(_) => return,
            }
        }
    }

    fn read_conn(&mut self, i: usize) {
        let mut buf = [0u8; 16 * 1024];
        match sys::read(self.conns[i].fd, &mut buf) {
            Ok(0) => self.conns[i].dead = true,
            Ok(n) => self.conns[i].dec.push(&buf[..n]),
            Err(e) if sys::errno_is(&e, libc::EAGAIN) => {}
            Err(_) => self.conns[i].dead = true,
        }
        // Frames that arrived before a close (e.g. KILL) are still handled.
        loop {
            match self.conns[i].dec.next_frame() {
                Ok(Some((t, p))) => self.handle_frame(i, t, &p),
                Ok(None) => break,
                Err(_) => {
                    self.conns[i].dead = true;
                    break;
                }
            }
        }
    }

    fn handle_frame(&mut self, i: usize, t: u8, p: &[u8]) {
        match t {
            proto::HELLO => {
                let Some((cols, rows)) = proto::parse_size(p) else { return };
                self.seq += 1;
                self.conns[i].kind = Kind::Client { seq: self.seq, cols, rows };
                let changed = self.apply_size(cols, rows);
                let r = redraw::redraw(&self.parser);
                proto::encode_output(&r, &mut self.conns[i].out);
                self.conns[i].flush();
                // Full-screen apps repaint on SIGWINCH; nudge them when the
                // size did not change (the kernel only signals on a change).
                if !changed && self.parser.screen().alternate_screen() {
                    let fg = unsafe { libc::tcgetpgrp(self.master) };
                    if fg > 0 {
                        unsafe { libc::kill(-fg, libc::SIGWINCH) };
                    }
                }
                let n = self.conns.iter().filter(|c| c.is_client()).count();
                sys::log(&format!("{}: attach {cols}x{rows} ({n} clients)", self.name));
            }
            proto::DATA if self.conns[i].is_client() => {
                self.to_master.extend_from_slice(p);
                self.activity = sys::now();
                self.write_master();
            }
            proto::WINSIZE if self.conns[i].is_client() => {
                if let Some((cols, rows)) = proto::parse_size(p) {
                    self.seq += 1;
                    self.conns[i].kind = Kind::Client { seq: self.seq, cols, rows };
                    self.apply_size(cols, rows);
                }
            }
            proto::DETACH => self.conns[i].dead = true,
            proto::QUERY => {
                self.conns[i].kind = Kind::Query;
                let info = self.info();
                proto::encode(proto::INFO, info.as_bytes(), &mut self.conns[i].out);
                self.conns[i].close_after_flush = true;
                self.conns[i].flush();
            }
            proto::KILL => {
                self.conns[i].kind = Kind::Killer;
                self.begin_kill("kill requested");
            }
            // Preview: text of the current screen model; the PTY, its size and
            // the attached clients are not touched.
            proto::PEEK if self.conns[i].kind == Kind::New => {
                let lines = match p {
                    [a, b] => u16::from_be_bytes([*a, *b]),
                    _ => 0,
                };
                self.conns[i].kind = Kind::Query;
                let text = redraw::peek_text(&self.parser, lines);
                proto::encode(proto::TEXT, text.as_bytes(), &mut self.conns[i].out);
                self.conns[i].close_after_flush = true;
                self.conns[i].flush();
            }
            proto::RENAME if self.conns[i].kind == Kind::New => {
                self.conns[i].kind = Kind::Query;
                let (t, reply) = match self.rename(p) {
                    Ok(()) => (proto::INFO, self.info()),
                    Err(e) => (proto::FAIL, e),
                };
                proto::encode(t, reply.as_bytes(), &mut self.conns[i].out);
                self.conns[i].close_after_flush = true;
                self.conns[i].flush();
            }
            _ => {}
        }
    }

    /// Moves the session to run/NEW.sock. link() refuses an existing NEW (no
    /// race with a concurrent attach or rename), and the socket keeps its
    /// inode, so attached clients and the housekeeping check are unaffected.
    fn rename(&mut self, p: &[u8]) -> Result<(), String> {
        let new = std::str::from_utf8(p).ok().filter(|n| crate::valid_name(n)).ok_or("invalid session name")?;
        if new == self.name {
            return Ok(());
        }
        let Some(dir) = self.sock.parent() else { return Err("no socket directory".into()) };
        let to = dir.join(format!("{new}.sock"));
        if let Err(e) = std::fs::hard_link(&self.sock, &to) {
            return Err(if e.kind() == io::ErrorKind::AlreadyExists {
                format!("a session named {new} already exists")
            } else {
                format!("cannot rename: {e}")
            });
        }
        let _ = std::fs::remove_file(&self.sock);
        sys::log(&format!("{}: renamed to {new}", self.name));
        self.name = new.to_string();
        self.sock = to;
        Ok(())
    }

    fn info(&self) -> String {
        serde_json::json!({
            "name": self.name,
            "pid": self.child,
            "clients": self.conns.iter().filter(|c| c.is_client() && !c.dead).count(),
            "created": self.created,
            "activity": self.activity,
            "cmd": self.cmd_label,
        })
        .to_string()
    }

    /// Returns true if the size changed.
    fn apply_size(&mut self, cols: u16, rows: u16) -> bool {
        if (cols, rows) == self.size {
            return false;
        }
        sys::set_winsize(self.master, cols, rows);
        redraw::set_size(&mut self.parser, rows, cols);
        self.size = (cols, rows);
        true
    }

    fn reap_conns(&mut self) {
        if !self.conns.iter().any(|c| c.dead) {
            return;
        }
        let mut lost_client = false;
        self.conns.retain(|c| {
            if c.dead {
                lost_client |= c.is_client();
                sys::close(c.fd);
            }
            !c.dead
        });
        if lost_client {
            // The most recently active remaining client decides the size.
            let latest = self
                .conns
                .iter()
                .filter_map(|c| match c.kind {
                    Kind::Client { seq, cols, rows } => Some((seq, cols, rows)),
                    _ => None,
                })
                .max();
            if let Some((_, cols, rows)) = latest {
                self.apply_size(cols, rows);
            }
            let n = self.conns.iter().filter(|c| c.is_client()).count();
            sys::log(&format!("{}: detach ({n} clients)", self.name));
        }
    }

    fn read_master(&mut self) {
        match sys::read(self.master, &mut self.buf) {
            Ok(0) => self.master_hup = true,
            Ok(n) => {
                let data = std::mem::take(&mut self.buf);
                self.output(&data[..n]);
                self.buf = data;
            }
            Err(e) if sys::errno_is(&e, libc::EAGAIN) => {}
            // EIO: no process has the terminal open any more.
            Err(_) => self.master_hup = true,
        }
    }

    fn output(&mut self, data: &[u8]) {
        self.parser.process(data);
        self.activity = sys::now();
        for c in self.conns.iter_mut().filter(|c| c.is_client()) {
            proto::encode_output(data, &mut c.out);
            c.flush();
        }
    }

    fn write_master(&mut self) {
        let mut off = 0;
        while off < self.to_master.len() {
            match sys::write(self.master, &self.to_master[off..], false) {
                Ok(0) => break,
                Ok(n) => off += n,
                Err(e) if sys::errno_is(&e, libc::EAGAIN) => break,
                Err(_) => {
                    // Terminal gone: drop the input.
                    off = self.to_master.len();
                    break;
                }
            }
        }
        self.to_master.drain(..off);
    }

    fn handle_signals(&mut self) {
        for s in sys::read_signals(self.sig) {
            match s as libc::c_int {
                libc::SIGCHLD => {
                    let mut st = 0;
                    loop {
                        let pid = unsafe { libc::waitpid(-1, &mut st, libc::WNOHANG) };
                        if pid <= 0 {
                            break;
                        }
                        if pid == self.child {
                            let code = if libc::WIFEXITED(st) {
                                libc::WEXITSTATUS(st)
                            } else if libc::WIFSIGNALED(st) {
                                128 + libc::WTERMSIG(st)
                            } else {
                                -1
                            };
                            self.finish(code);
                        }
                    }
                }
                _ => self.begin_kill("terminated by signal"),
            }
        }
    }

    fn signal_session(&self, sigs: &[libc::c_int]) {
        let fg = unsafe { libc::tcgetpgrp(self.master) };
        for &s in sigs {
            unsafe { libc::kill(-self.child, s) };
            if fg > 0 && fg != self.child {
                unsafe { libc::kill(-fg, s) };
            }
        }
    }

    fn begin_kill(&mut self, why: &str) {
        if self.kill_deadline.is_some() {
            return;
        }
        sys::log(&format!("{}: {why}", self.name));
        self.signal_session(&[libc::SIGHUP, libc::SIGCONT, libc::SIGTERM]);
        self.kill_deadline = Some(Instant::now() + KILL_GRACE);
    }

    /// The re-created socket keeps a session reachable if run/ was wiped.
    fn housekeep(&mut self) {
        let ino = std::fs::metadata(&self.sock).map(|m| m.ino()).ok();
        if ino == Some(self.sock_ino) {
            return;
        }
        if let Some(parent) = self.sock.parent() {
            let _ = sys::private_dir(parent);
        }
        if ino.is_some() {
            return; // someone else's socket now; leave it alone
        }
        if let Ok(fd) = sys::listen(&self.sock) {
            sys::set_nonblock(fd, true);
            sys::close(self.listen);
            self.listen = fd;
            self.sock_ino = std::fs::metadata(&self.sock).map(|m| m.ino()).unwrap_or(0);
            sys::log(&format!("{}: socket re-created", self.name));
        }
    }

    /// The shell exited: deliver the last output and the status, clean up, exit.
    fn finish(&mut self, code: i32) -> ! {
        let mut total = 0;
        while !self.master_hup && total < (4 << 20) {
            match sys::read(self.master, &mut self.buf) {
                Ok(n) if n > 0 => {
                    let data = std::mem::take(&mut self.buf);
                    self.output(&data[..n]);
                    self.buf = data;
                    total += n;
                }
                _ => break,
            }
        }
        // Connections still waiting in the backlog get the final screen too.
        let first_new = self.conns.len();
        self.accept_all();
        let redraw = redraw::redraw(&self.parser);
        for (i, c) in self.conns.iter_mut().enumerate() {
            if i >= first_new || c.kind == Kind::New {
                proto::encode_output(&redraw, &mut c.out);
            }
            if c.is_client() || c.kind == Kind::New {
                proto::encode(proto::EXIT, &code.to_be_bytes(), &mut c.out);
            }
            c.close_after_flush = true;
            c.flush();
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let mut pfds: Vec<libc::pollfd> = self
                .conns
                .iter()
                .filter(|c| !c.dead && c.pending() > 0)
                .map(|c| libc::pollfd { fd: c.fd, events: libc::POLLOUT, revents: 0 })
                .collect();
            let left = deadline.saturating_duration_since(Instant::now());
            if pfds.is_empty() || left.is_zero() {
                break;
            }
            let _ = sys::poll(&mut pfds, left.as_millis() as i32 + 1);
            for c in self.conns.iter_mut().filter(|c| !c.dead && c.pending() > 0) {
                c.flush();
            }
        }
        if std::fs::metadata(&self.sock).map(|m| m.ino()).ok() == Some(self.sock_ino) {
            let _ = std::fs::remove_file(&self.sock);
        }
        sys::log(&format!("{}: shell exited ({code}), daemon done", self.name));
        std::process::exit(0)
    }
}
