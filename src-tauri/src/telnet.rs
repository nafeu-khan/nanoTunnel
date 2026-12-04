//! Telnet client (RFC 854) with a small option negotiation of our own:
//! - the server may ECHO and SUPPRESS-GO-AHEAD (we say DO), we also agree to SGA ourselves;
//! - we offer TERMINAL-TYPE (RFC 1091, answers "xterm-256color") and NAWS (RFC 1073,
//!   window size sent on open and on every resize);
//! - every other option is refused (DONT / WONT).
//!
//! The negotiation keeps per-option state (a simplified RFC 1143 "Q method") so it
//! never answers an acknowledgement and cannot loop. IAC (255) is doubled in data we
//! send and undoubled in data we receive. Outgoing CR becomes CR NUL, CR LF stays.
//! Telnet is unencrypted; the UI says so.

use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::rawterm::{Out, RawCmd, RawInput};
use crate::{AppState, CmdResult};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::State;

pub const IAC: u8 = 255;
pub const DONT: u8 = 254;
pub const DO: u8 = 253;
pub const WONT: u8 = 252;
pub const WILL: u8 = 251;
pub const SB: u8 = 250;
pub const SE: u8 = 240;

pub const OPT_ECHO: u8 = 1;
pub const OPT_SGA: u8 = 3;
pub const OPT_TTYPE: u8 = 24;
pub const OPT_NAWS: u8 = 31;

const TTYPE_IS: u8 = 0;
const TTYPE_SEND: u8 = 1;
pub const TERM_TYPE: &str = "xterm-256color";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
enum Q {
    #[default]
    No,
    Yes,
    /// We asked to enable and wait for the answer.
    WantYes,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum St {
    Data,
    /// Last data byte was CR (the next NUL is dropped, LF kept).
    Cr,
    Iac,
    Verb(u8),
    Sb,
    SbIac,
}

/// The pure negotiation/parsing state machine (no I/O, unit-tested).
pub struct Telnet {
    st: St,
    /// Our side of each option (WILL/WONT).
    us: [Q; 256],
    /// The server's side (DO/DONT).
    them: [Q; 256],
    sb: Vec<u8>,
    cols: u16,
    rows: u16,
}

fn local_ok(opt: u8) -> bool {
    matches!(opt, OPT_TTYPE | OPT_NAWS | OPT_SGA)
}
fn remote_ok(opt: u8) -> bool {
    matches!(opt, OPT_ECHO | OPT_SGA)
}

/// Doubles IAC bytes in a subnegotiation value or in data.
fn push_escaped(out: &mut Vec<u8>, bytes: &[u8]) {
    for &b in bytes {
        out.push(b);
        if b == IAC {
            out.push(IAC);
        }
    }
}

impl Telnet {
    pub fn new(cols: u16, rows: u16) -> Self {
        Self { st: St::Data, us: [Q::No; 256], them: [Q::No; 256], sb: Vec::new(), cols, rows }
    }

    /// What we send right after connecting: offer NAWS and TTYPE, ask for SGA.
    pub fn start(&mut self) -> Vec<u8> {
        self.us[OPT_NAWS as usize] = Q::WantYes;
        self.us[OPT_TTYPE as usize] = Q::WantYes;
        self.them[OPT_SGA as usize] = Q::WantYes;
        vec![IAC, WILL, OPT_NAWS, IAC, WILL, OPT_TTYPE, IAC, DO, OPT_SGA]
    }

    /// Whether the server echoes what we type.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn remote_echo(&self) -> bool {
        self.them[OPT_ECHO as usize] == Q::Yes
    }

    fn naws(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&[IAC, SB, OPT_NAWS]);
        let mut v = Vec::with_capacity(4);
        v.extend_from_slice(&self.cols.to_be_bytes());
        v.extend_from_slice(&self.rows.to_be_bytes());
        push_escaped(out, &v);
        out.extend_from_slice(&[IAC, SE]);
    }

    /// New window size; returns the NAWS message if NAWS is on.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Vec<u8> {
        self.cols = cols;
        self.rows = rows;
        let mut out = Vec::new();
        if self.us[OPT_NAWS as usize] == Q::Yes {
            self.naws(&mut out);
        }
        out
    }

    fn enabled_local(&mut self, opt: u8, reply: &mut Vec<u8>) {
        if opt == OPT_NAWS {
            self.naws(reply);
        }
    }

    fn verb(&mut self, verb: u8, opt: u8, reply: &mut Vec<u8>) {
        let o = opt as usize;
        match verb {
            DO => match self.us[o] {
                Q::No if local_ok(opt) => {
                    self.us[o] = Q::Yes;
                    reply.extend_from_slice(&[IAC, WILL, opt]);
                    self.enabled_local(opt, reply);
                }
                Q::No => reply.extend_from_slice(&[IAC, WONT, opt]),
                Q::WantYes => {
                    self.us[o] = Q::Yes;
                    self.enabled_local(opt, reply);
                }
                Q::Yes => {}
            },
            DONT => match self.us[o] {
                Q::Yes => {
                    self.us[o] = Q::No;
                    reply.extend_from_slice(&[IAC, WONT, opt]);
                }
                Q::WantYes => self.us[o] = Q::No,
                Q::No => {}
            },
            WILL => match self.them[o] {
                Q::No if remote_ok(opt) => {
                    self.them[o] = Q::Yes;
                    reply.extend_from_slice(&[IAC, DO, opt]);
                }
                Q::No => reply.extend_from_slice(&[IAC, DONT, opt]),
                Q::WantYes => self.them[o] = Q::Yes,
                Q::Yes => {}
            },
            WONT => match self.them[o] {
                Q::Yes => {
                    self.them[o] = Q::No;
                    reply.extend_from_slice(&[IAC, DONT, opt]);
                }
                Q::WantYes => self.them[o] = Q::No,
                Q::No => {}
            },
            _ => {}
        }
    }

    fn subneg(&mut self, reply: &mut Vec<u8>) {
        if self.sb.len() >= 2 && self.sb[0] == OPT_TTYPE && self.sb[1] == TTYPE_SEND && self.us[OPT_TTYPE as usize] == Q::Yes {
            reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, TTYPE_IS]);
            push_escaped(reply, TERM_TYPE.as_bytes());
            reply.extend_from_slice(&[IAC, SE]);
        }
        self.sb.clear();
    }

    /// Parses bytes from the server: terminal data goes to `data`, negotiation answers to `reply`.
    pub fn feed(&mut self, input: &[u8], data: &mut Vec<u8>, reply: &mut Vec<u8>) {
        for &b in input {
            self.st = match self.st {
                St::Data | St::Cr => {
                    let was_cr = self.st == St::Cr;
                    if b == IAC {
                        St::Iac
                    } else if was_cr && b == 0 {
                        St::Data // CR NUL means a bare CR
                    } else {
                        data.push(b);
                        if b == b'\r' { St::Cr } else { St::Data }
                    }
                }
                St::Iac => match b {
                    IAC => {
                        data.push(IAC);
                        St::Data
                    }
                    DO | DONT | WILL | WONT => St::Verb(b),
                    SB => {
                        self.sb.clear();
                        St::Sb
                    }
                    _ => St::Data, // NOP, GA, AYT, ... ignored
                },
                St::Verb(v) => {
                    self.verb(v, b, reply);
                    St::Data
                }
                St::Sb => {
                    if b == IAC {
                        St::SbIac
                    } else {
                        if self.sb.len() < 512 {
                            self.sb.push(b);
                        }
                        St::Sb
                    }
                }
                St::SbIac => match b {
                    SE => {
                        self.subneg(reply);
                        St::Data
                    }
                    IAC => {
                        if self.sb.len() < 512 {
                            self.sb.push(IAC);
                        }
                        St::Sb
                    }
                    _ => St::Sb,
                },
            };
        }
    }
}

/// Encodes what the user typed: IAC doubled, a bare CR sent as CR NUL, CR LF kept.
pub fn encode_input(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() + 4);
    let mut i = 0;
    while i < input.len() {
        let b = input[i];
        match b {
            IAC => out.extend_from_slice(&[IAC, IAC]),
            b'\r' if input.get(i + 1) == Some(&b'\n') => {
                out.extend_from_slice(b"\r\n");
                i += 1;
            }
            b'\r' => out.extend_from_slice(&[b'\r', 0]),
            _ => out.push(b),
        }
        i += 1;
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum LoginStage {
    User,
    Pass,
    Done,
}

/// Optional auto-login: types the user name at "login:"/"Username:", then the
/// password at "Password:". Gives up after 16 KiB of output without a prompt.
pub struct AutoLogin {
    user: String,
    pass: Option<String>,
    stage: LoginStage,
    tail: String,
    seen: usize,
}

impl AutoLogin {
    pub fn new(user: String, pass: Option<String>) -> Self {
        Self { user, pass, stage: LoginStage::User, tail: String::new(), seen: 0 }
    }

    pub fn done(&self) -> bool {
        self.stage == LoginStage::Done
    }

    /// Feeds server output; returns a line to send (without the CR) when a prompt shows up.
    pub fn feed(&mut self, data: &[u8]) -> Option<String> {
        if self.done() {
            return None;
        }
        self.seen += data.len();
        if self.seen > 16 * 1024 {
            self.stage = LoginStage::Done;
            return None;
        }
        self.tail.push_str(&String::from_utf8_lossy(data).to_lowercase());
        if self.tail.len() > 256 {
            let cut = self.tail.len() - 256;
            let cut = (cut..self.tail.len()).find(|&i| self.tail.is_char_boundary(i)).unwrap_or(0);
            self.tail.drain(..cut);
        }
        let t = self.tail.trim_end();
        match self.stage {
            LoginStage::User if t.ends_with("login:") || t.ends_with("username:") => {
                self.tail.clear();
                self.stage = if self.pass.is_some() { LoginStage::Pass } else { LoginStage::Done };
                Some(self.user.clone())
            }
            LoginStage::Pass if t.ends_with("password:") => {
                self.tail.clear();
                self.stage = LoginStage::Done;
                self.pass.take()
            }
            _ => None,
        }
    }
}

async fn run(stream: TcpStream, mut cmds: tokio::sync::mpsc::Receiver<RawCmd>, out: Out, mut tn: Telnet, mut login: Option<AutoLogin>) {
    let _ = stream.set_nodelay(true);
    let (mut rd, mut wr) = stream.into_split();
    if wr.write_all(&tn.start()).await.is_err() {
        out.exit();
        return;
    }
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        tokio::select! {
            r = rd.read(&mut buf) => {
                let n = match r { Ok(0) | Err(_) => break, Ok(n) => n };
                let (mut data, mut reply) = (Vec::new(), Vec::new());
                tn.feed(&buf[..n], &mut data, &mut reply);
                if let Some(l) = login.as_mut() {
                    if let Some(line) = l.feed(&data) {
                        let mut s = line.into_bytes();
                        s.push(b'\r');
                        reply.extend_from_slice(&encode_input(&s));
                    }
                    if l.done() {
                        login = None;
                    }
                }
                if !reply.is_empty() && wr.write_all(&reply).await.is_err() {
                    break;
                }
                if !out.data(data) {
                    break;
                }
            }
            c = cmds.recv() => match c {
                Some(RawCmd::Write(b)) => {
                    if wr.write_all(&encode_input(&b)).await.is_err() { break; }
                }
                Some(RawCmd::Resize(c, r)) => {
                    let m = tn.resize(c.min(u16::MAX as u32) as u16, r.min(u16::MAX as u32) as u16);
                    if !m.is_empty() && wr.write_all(&m).await.is_err() { break; }
                }
                Some(RawCmd::Close) | None => {
                    let _ = wr.shutdown().await;
                    return;
                }
            }
        }
    }
    out.exit();
}

/// Opens a Telnet terminal. `user` (non-empty) turns the auto-login helper on.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn telnet_open(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    cols: u32,
    rows: u32,
    user: Option<String>,
    password: Option<String>,
    on_output: Channel<InvokeResponseBody>,
) -> CmdResult<u64> {
    let out = Out(on_output);
    let stream = tokio::time::timeout(Duration::from_secs(15), TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| format!("Telnet: {host}:{port} did not answer within 15 s"))?
        .map_err(|e| format!("Telnet: {host}:{port}: {e}"))?;
    let login = user.filter(|u| !u.is_empty()).map(|u| AutoLogin::new(u, password.filter(|p| !p.is_empty())));
    let (input, rx) = RawInput::new();
    let id = crate::rawterm::register(&state, input);
    let tn = Telnet::new(cols.min(u16::MAX as u32) as u16, rows.min(u16::MAX as u32) as u16);
    tokio::spawn(run(stream, rx, out, tn, login));
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(t: &mut Telnet, input: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let (mut d, mut r) = (Vec::new(), Vec::new());
        t.feed(input, &mut d, &mut r);
        (d, r)
    }

    #[test]
    fn plain_data_and_iac_unescape() {
        let mut t = Telnet::new(80, 24);
        let (d, r) = feed(&mut t, &[b'a', IAC, IAC, b'b']);
        assert_eq!(d, vec![b'a', 255, b'b']);
        assert!(r.is_empty());
    }

    #[test]
    fn split_across_reads() {
        let mut t = Telnet::new(80, 24);
        let (d1, _) = feed(&mut t, &[b'x', IAC]);
        let (d2, r2) = feed(&mut t, &[WILL]);
        let (d3, r3) = feed(&mut t, &[OPT_ECHO, b'y']);
        assert_eq!(d1, b"x");
        assert!(d2.is_empty() && r2.is_empty());
        assert_eq!(d3, b"y");
        assert_eq!(r3, vec![IAC, DO, OPT_ECHO]);
        assert!(t.remote_echo());
    }

    #[test]
    fn accepts_echo_sga_refuses_others() {
        let mut t = Telnet::new(80, 24);
        let (_, r) = feed(&mut t, &[IAC, WILL, OPT_SGA, IAC, WILL, 42, IAC, DO, 42, IAC, DO, OPT_ECHO]);
        assert_eq!(r, vec![IAC, DO, OPT_SGA, IAC, DONT, 42, IAC, WONT, 42, IAC, WONT, OPT_ECHO]);
        // Repeating an accepted option is not answered again (no loops).
        let (_, r) = feed(&mut t, &[IAC, WILL, OPT_SGA]);
        assert!(r.is_empty());
    }

    #[test]
    fn our_offers_are_acknowledged_without_reply_loops() {
        let mut t = Telnet::new(100, 40);
        let s = t.start();
        assert_eq!(s, vec![IAC, WILL, OPT_NAWS, IAC, WILL, OPT_TTYPE, IAC, DO, OPT_SGA]);
        // Server agrees: DO NAWS triggers the size (no second WILL), DO TTYPE nothing, WILL SGA nothing.
        let (_, r) = feed(&mut t, &[IAC, DO, OPT_NAWS, IAC, DO, OPT_TTYPE, IAC, WILL, OPT_SGA]);
        assert_eq!(r, vec![IAC, SB, OPT_NAWS, 0, 100, 0, 40, IAC, SE]);
    }

    #[test]
    fn server_initiated_naws_and_ttype() {
        let mut t = Telnet::new(80, 24);
        let (_, r) = feed(&mut t, &[IAC, DO, OPT_NAWS]);
        assert_eq!(r, vec![IAC, WILL, OPT_NAWS, IAC, SB, OPT_NAWS, 0, 80, 0, 24, IAC, SE]);
        let (_, r) = feed(&mut t, &[IAC, DO, OPT_TTYPE, IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE]);
        let mut want = vec![IAC, WILL, OPT_TTYPE, IAC, SB, OPT_TTYPE, TTYPE_IS];
        want.extend_from_slice(b"xterm-256color");
        want.extend_from_slice(&[IAC, SE]);
        assert_eq!(r, want);
    }

    #[test]
    fn ttype_not_sent_unless_enabled() {
        let mut t = Telnet::new(80, 24);
        let (_, r) = feed(&mut t, &[IAC, SB, OPT_TTYPE, TTYPE_SEND, IAC, SE]);
        assert!(r.is_empty());
    }

    #[test]
    fn naws_escapes_255_and_resize() {
        let mut t = Telnet::new(80, 24);
        assert!(t.resize(90, 30).is_empty()); // NAWS not on yet
        feed(&mut t, &[IAC, DO, OPT_NAWS]);
        assert_eq!(t.resize(255, 50), vec![IAC, SB, OPT_NAWS, 0, 255, 255, 0, 50, IAC, SE]);
    }

    #[test]
    fn dont_and_wont_disable_once() {
        let mut t = Telnet::new(80, 24);
        feed(&mut t, &[IAC, DO, OPT_NAWS, IAC, WILL, OPT_ECHO]);
        let (_, r) = feed(&mut t, &[IAC, DONT, OPT_NAWS, IAC, WONT, OPT_ECHO]);
        assert_eq!(r, vec![IAC, WONT, OPT_NAWS, IAC, DONT, OPT_ECHO]);
        let (_, r) = feed(&mut t, &[IAC, DONT, OPT_NAWS, IAC, WONT, OPT_ECHO]);
        assert!(r.is_empty());
        assert!(!t.remote_echo());
        assert!(t.resize(10, 10).is_empty());
    }

    #[test]
    fn subnegotiation_with_escaped_iac_and_commands_ignored() {
        let mut t = Telnet::new(80, 24);
        let (d, r) = feed(&mut t, &[IAC, SB, 99, IAC, IAC, 1, IAC, SE, IAC, 241 /* NOP */, b'z']);
        assert_eq!(d, b"z");
        assert!(r.is_empty());
    }

    #[test]
    fn incoming_cr_nul_and_crlf() {
        let mut t = Telnet::new(80, 24);
        let (d, _) = feed(&mut t, b"a\r\0b\r\nc");
        assert_eq!(d, b"a\rb\r\nc");
        // CR at the end of one read, NUL at the start of the next.
        feed(&mut t, b"x\r");
        let (d, _) = feed(&mut t, b"\0y");
        assert_eq!(d, b"y");
    }

    #[test]
    fn encode_input_escapes() {
        assert_eq!(encode_input(b"ls\r"), b"ls\r\0");
        assert_eq!(encode_input(b"a\r\nb"), b"a\r\nb");
        assert_eq!(encode_input(&[1, 255, 2]), vec![1, 255, 255, 2]);
        assert_eq!(encode_input(b"\r\r"), b"\r\0\r\0");
    }

    #[test]
    fn auto_login_flow() {
        let mut l = AutoLogin::new("root".into(), Some("pw".into()));
        assert_eq!(l.feed(b"Welcome\r\nhost "), None);
        assert_eq!(l.feed(b"LOGIN: "), Some("root".into()));
        assert_eq!(l.feed(b"root\r\n"), None);
        assert_eq!(l.feed(b"Password: "), Some("pw".into()));
        assert!(l.done());
        assert_eq!(l.feed(b"login: "), None);
    }

    /// Live: NT_TELNET_ADDR=host:port of a telnetd with /bin/login, NT_TELNET_USER /
    /// NT_TELNET_PASS a valid login (see docs/RUNBOOK.md). Skipped without them.
    #[tokio::test]
    async fn live_telnetd_login_naws_ttype() {
        let (Ok(addr), Ok(user), Ok(pass)) = (std::env::var("NT_TELNET_ADDR"), std::env::var("NT_TELNET_USER"), std::env::var("NT_TELNET_PASS")) else { return };
        let mut s = TcpStream::connect(addr).await.unwrap();
        let mut t = Telnet::new(101, 33);
        let mut login = AutoLogin::new(user, Some(pass));
        s.write_all(&t.start()).await.unwrap();
        let mut all = Vec::new();
        let mut sent_cmd = false;
        let mut buf = [0u8; 4096];
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        // busybox telnetd never asks for TTYPE, so $TERM may be empty there (TTYPE is unit-tested).
        let done = |a: &[u8]| {
            let t = String::from_utf8_lossy(a);
            t.contains("RES:33 101:xterm-256color:42") || t.contains("RES:33 101::42")
        };
        while !done(&all) {
            let n = tokio::time::timeout_at(deadline, s.read(&mut buf)).await.unwrap_or_else(|_| panic!("timeout; got {:?}", String::from_utf8_lossy(&all))).unwrap();
            assert!(n > 0, "closed; got {:?}", String::from_utf8_lossy(&all));
            let (mut d, mut r) = (Vec::new(), Vec::new());
            t.feed(&buf[..n], &mut d, &mut r);
            if let Some(line) = login.feed(&d) {
                r.extend_from_slice(&encode_input(format!("{line}\r").as_bytes()));
            }
            all.extend_from_slice(&d);
            if login.done() && !sent_cmd && String::from_utf8_lossy(&all).contains("\n$ ") {
                sent_cmd = true;
                r.extend_from_slice(&encode_input(b"echo RES:$(stty size):$TERM:$((40+2))\r"));
            }
            s.write_all(&r).await.unwrap();
        }
        assert!(t.remote_echo());
    }

    #[test]
    fn auto_login_username_without_password_and_give_up() {
        let mut l = AutoLogin::new("admin".into(), None);
        assert_eq!(l.feed(b"Username:"), Some("admin".into()));
        assert!(l.done());
        let mut l = AutoLogin::new("u".into(), None);
        l.feed(&vec![b'.'; 17 * 1024]);
        assert!(l.done());
        assert_eq!(l.feed(b"login:"), None);
    }
}
