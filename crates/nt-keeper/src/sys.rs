//! Thin libc wrappers (Linux only).

use std::ffi::{CString, OsStr};
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub type Fd = libc::c_int;

pub fn cvt(r: libc::c_int) -> io::Result<libc::c_int> {
    if r < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(r)
    }
}

pub fn errno_is(e: &io::Error, code: libc::c_int) -> bool {
    e.raw_os_error() == Some(code)
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn uid() -> u32 {
    unsafe { libc::getuid() }
}

fn passwd_field(f: impl Fn(&libc::passwd) -> *const libc::c_char) -> Option<String> {
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() {
            return None;
        }
        let p = f(&*pw);
        if p.is_null() {
            return None;
        }
        let s = std::ffi::CStr::from_ptr(p).to_string_lossy().into_owned();
        (!s.is_empty()).then_some(s)
    }
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .or_else(|| passwd_field(|p| p.pw_dir).map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub fn login_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| passwd_field(|p| p.pw_shell))
        .unwrap_or_else(|| "/bin/sh".into())
}

/// `$NT_HOME`, default `$HOME/.nanotunnel`.
pub fn nt_home() -> PathBuf {
    std::env::var_os("NT_HOME").filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(|| home().join(".nanotunnel"))
}

pub fn run_dir() -> PathBuf {
    nt_home().join("run")
}

/// Creates `dir` (and parents, 0700) if missing; makes it 0700 and checks we own it.
pub fn private_dir(dir: &Path) -> io::Result<()> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let md = std::fs::metadata(dir)?;
    if md.uid() != uid() {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("{} is not owned by us", dir.display())));
    }
    if md.mode() & 0o777 != 0o700 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub fn cstr(s: impl AsRef<OsStr>) -> CString {
    CString::new(s.as_ref().as_bytes()).unwrap_or_else(|_| CString::new("?").unwrap())
}

/// Appends a line to `$NT_HOME/log/keeper.log`, truncating it past 256 KB.
pub fn log(msg: &str) {
    use std::io::Write;
    let dir = nt_home().join("log");
    if private_dir(&dir).is_err() {
        return;
    }
    let path = dir.join("keeper.log");
    if std::fs::metadata(&path).map(|m| m.len() > 256 * 1024).unwrap_or(false) {
        let _ = std::fs::OpenOptions::new().write(true).truncate(true).open(&path);
    }
    use std::os::unix::fs::OpenOptionsExt;
    let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&path) else { return };
    let _ = writeln!(f, "{} [{}] {}", now(), std::process::id(), msg);
}

// ---------- fds ----------

pub fn close(fd: Fd) {
    if fd >= 0 {
        unsafe { libc::close(fd) };
    }
}

pub fn set_nonblock(fd: Fd, on: bool) {
    unsafe {
        let fl = libc::fcntl(fd, libc::F_GETFL);
        if fl >= 0 {
            let nfl = if on { fl | libc::O_NONBLOCK } else { fl & !libc::O_NONBLOCK };
            libc::fcntl(fd, libc::F_SETFL, nfl);
        }
    }
}

pub fn set_cloexec(fd: Fd) {
    unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
}

pub fn read(fd: Fd, buf: &mut [u8]) -> io::Result<usize> {
    loop {
        let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n >= 0 {
            return Ok(n as usize);
        }
        let e = io::Error::last_os_error();
        if !errno_is(&e, libc::EINTR) {
            return Err(e);
        }
    }
}

/// write() for pipes/ttys, send(MSG_NOSIGNAL) for sockets (no SIGPIPE).
pub fn write(fd: Fd, buf: &[u8], socket: bool) -> io::Result<usize> {
    loop {
        let n = unsafe {
            if socket {
                libc::send(fd, buf.as_ptr().cast(), buf.len(), libc::MSG_NOSIGNAL)
            } else {
                libc::write(fd, buf.as_ptr().cast(), buf.len())
            }
        };
        if n >= 0 {
            return Ok(n as usize);
        }
        let e = io::Error::last_os_error();
        if !errno_is(&e, libc::EINTR) {
            return Err(e);
        }
    }
}

/// Writes everything, waiting with poll() when the fd is non-blocking.
pub fn write_all(fd: Fd, mut buf: &[u8], socket: bool) -> io::Result<()> {
    while !buf.is_empty() {
        match write(fd, buf, socket) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => buf = &buf[n..],
            Err(e) if errno_is(&e, libc::EAGAIN) => {
                poll_one(fd, libc::POLLOUT, -1)?;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn poll_one(fd: Fd, events: libc::c_short, timeout_ms: libc::c_int) -> io::Result<libc::c_short> {
    let mut p = libc::pollfd { fd, events, revents: 0 };
    loop {
        let r = unsafe { libc::poll(&mut p, 1, timeout_ms) };
        if r >= 0 {
            return Ok(p.revents);
        }
        let e = io::Error::last_os_error();
        if !errno_is(&e, libc::EINTR) {
            return Err(e);
        }
    }
}

pub fn poll(fds: &mut [libc::pollfd], timeout_ms: libc::c_int) -> io::Result<usize> {
    loop {
        let r = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if r >= 0 {
            return Ok(r as usize);
        }
        let e = io::Error::last_os_error();
        if !errno_is(&e, libc::EINTR) {
            return Err(e);
        }
    }
}

// ---------- unix sockets ----------

fn sockaddr(path: &Path) -> io::Result<(libc::sockaddr_un, libc::socklen_t)> {
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
    let b = path.as_os_str().as_bytes();
    if b.len() >= addr.sun_path.len() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("socket path too long: {}", path.display())));
    }
    for (d, s) in addr.sun_path.iter_mut().zip(b) {
        *d = *s as libc::c_char;
    }
    let len = std::mem::size_of::<libc::sa_family_t>() + b.len() + 1;
    Ok((addr, len as libc::socklen_t))
}

fn unix_socket() -> io::Result<Fd> {
    cvt(unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) })
}

pub fn connect(path: &Path) -> io::Result<Fd> {
    let (addr, len) = sockaddr(path)?;
    let fd = unix_socket()?;
    let r = unsafe { libc::connect(fd, (&addr as *const libc::sockaddr_un).cast(), len) };
    if r < 0 {
        let e = io::Error::last_os_error();
        close(fd);
        return Err(e);
    }
    if peer_uid(fd) != Some(uid()) {
        close(fd);
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "socket owned by another user"));
    }
    Ok(fd)
}

/// Binds + listens (socket mode 0600). EADDRINUSE if the path exists.
pub fn listen(path: &Path) -> io::Result<Fd> {
    let (addr, len) = sockaddr(path)?;
    let fd = unix_socket()?;
    let old = unsafe { libc::umask(0o177) };
    let r = unsafe { libc::bind(fd, (&addr as *const libc::sockaddr_un).cast(), len) };
    let e = io::Error::last_os_error();
    unsafe { libc::umask(old) };
    if r < 0 {
        close(fd);
        return Err(e);
    }
    if let Err(e) = cvt(unsafe { libc::listen(fd, 16) }) {
        close(fd);
        let _ = std::fs::remove_file(path);
        return Err(e);
    }
    Ok(fd)
}

pub fn accept(fd: Fd) -> io::Result<Fd> {
    cvt(unsafe { libc::accept4(fd, std::ptr::null_mut(), std::ptr::null_mut(), libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK) })
}

pub fn peer_uid(fd: Fd) -> Option<u32> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let r = unsafe {
        libc::getsockopt(fd, libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut cred as *mut libc::ucred).cast(), &mut len)
    };
    (r == 0).then_some(cred.uid)
}

// ---------- tty ----------

pub fn winsize(fd: Fd) -> Option<(u16, u16)> {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) };
    (r == 0 && ws.ws_col > 0 && ws.ws_row > 0).then_some((ws.ws_col, ws.ws_row))
}

pub fn set_winsize(fd: Fd, cols: u16, rows: u16) {
    let ws = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &ws) };
}

/// Puts `fd` in raw mode; the returned value restores it.
pub struct RawMode {
    fd: Fd,
    saved: libc::termios,
}

impl RawMode {
    pub fn enable(fd: Fd) -> Option<RawMode> {
        unsafe {
            if libc::isatty(fd) != 1 {
                return None;
            }
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(fd, &mut t) != 0 {
                return None;
            }
            let saved = t;
            libc::cfmakeraw(&mut t);
            t.c_cc[libc::VMIN] = 1;
            t.c_cc[libc::VTIME] = 0;
            libc::tcsetattr(fd, libc::TCSANOW, &t);
            Some(RawMode { fd, saved })
        }
    }

    pub fn restore(&self) {
        unsafe { libc::tcsetattr(self.fd, libc::TCSANOW, &self.saved) };
    }
}

// ---------- signals ----------

/// Blocks `sigs` and returns a signalfd that reports them.
pub fn signal_fd(sigs: &[libc::c_int]) -> io::Result<Fd> {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for &s in sigs {
            libc::sigaddset(&mut set, s);
        }
        libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        cvt(libc::signalfd(-1, &set, libc::SFD_CLOEXEC | libc::SFD_NONBLOCK))
    }
}

/// Drains a signalfd; returns the signal numbers received.
pub fn read_signals(fd: Fd) -> Vec<u32> {
    let mut out = Vec::new();
    loop {
        let mut si: libc::signalfd_siginfo = unsafe { std::mem::zeroed() };
        let sz = std::mem::size_of::<libc::signalfd_siginfo>();
        let n = unsafe { libc::read(fd, (&mut si as *mut libc::signalfd_siginfo).cast(), sz) };
        if n != sz as isize {
            return out;
        }
        out.push(si.ssi_signo);
    }
}

/// Unblocks everything and restores default handlers (for exec'd children).
pub fn reset_signals() {
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigprocmask(libc::SIG_SETMASK, &set, std::ptr::null_mut());
        for s in [libc::SIGPIPE, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTERM, libc::SIGCHLD, libc::SIGWINCH] {
            libc::signal(s, libc::SIG_DFL);
        }
    }
}

/// Closes every fd >= 3 except those in `keep`.
pub fn close_fds_except(keep: &[Fd]) {
    let fds: Vec<Fd> = match std::fs::read_dir("/proc/self/fd") {
        Ok(rd) => rd.filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok()).collect(),
        Err(_) => (3..1024).collect(),
    };
    for fd in fds {
        if fd > 2 && !keep.contains(&fd) {
            close(fd);
        }
    }
}

/// Points stdin/stdout/stderr at /dev/null.
pub fn null_stdio() {
    unsafe {
        let fd = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
        if fd >= 0 {
            for t in 0..3 {
                libc::dup2(fd, t);
            }
            if fd > 2 {
                libc::close(fd);
            }
        }
    }
}
