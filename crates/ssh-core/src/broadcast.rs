//! "Run on servers": one command, streamed live from one exec channel per
//! server on the connection that is already open. Nothing runs unless the user
//! starts it, and every channel is closed when the command ends, is stopped or
//! times out, so nothing is left behind on the server.

use std::time::{Duration, Instant};

use russh::ChannelMsg;
use serde::Serialize;
use tokio::sync::oneshot;

use crate::{Result, SshSession};

/// Output kept per server unless the caller asks otherwise. The command keeps
/// running past it (so the exit code is still reported); only the text stops.
pub const DEFAULT_CAP: usize = 1 << 20;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Stream {
    Out,
    Err,
}

/// Why a run ended.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EndReason {
    /// The command finished on its own (see `code` / `signal`).
    Exited,
    /// The user pressed stop.
    Stopped,
    /// The timeout ran out.
    Timeout,
    /// The channel or connection went away without an exit status.
    Closed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExecEvent {
    Output { stream: Stream, text: String },
    /// The output cap was reached; later output is dropped.
    Truncated { cap: usize },
    Done(ExecSummary),
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ExecSummary {
    pub code: Option<u32>,
    pub signal: Option<String>,
    pub reason: EndReason,
    pub ms: u64,
    /// Output bytes received (including any dropped past the cap).
    pub bytes: u64,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct ExecOptions {
    pub timeout: Option<Duration>,
    pub cap: usize,
}

impl Default for ExecOptions {
    fn default() -> Self {
        Self { timeout: None, cap: DEFAULT_CAP }
    }
}

/// Turns byte chunks into text without breaking a UTF-8 character that is
/// split across two SSH packets (the tail waits for the next chunk).
#[derive(Default)]
pub struct Utf8Carry {
    rest: Vec<u8>,
}

impl Utf8Carry {
    pub fn push(&mut self, data: &[u8]) -> String {
        self.rest.extend_from_slice(data);
        let keep = match std::str::from_utf8(&self.rest) {
            Ok(_) => 0,
            // `error_len() == None`: the bytes end in the middle of a character.
            Err(e) if e.error_len().is_none() => self.rest.len() - e.valid_up_to(),
            Err(_) => 0,
        };
        let tail = self.rest.split_off(self.rest.len() - keep);
        let text = String::from_utf8_lossy(&self.rest).into_owned();
        self.rest = tail;
        text
    }

    pub fn flush(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.rest).into_owned();
        self.rest.clear();
        text
    }
}

impl SshSession {
    /// Runs `command` on its own exec channel and streams stdout/stderr to
    /// `emit` until it exits, `stop` fires (or its sender is dropped), the
    /// timeout runs out, or `emit` returns false. Always ends with
    /// [`ExecEvent::Done`] and closes the channel.
    pub async fn exec_stream(
        &self,
        command: &str,
        opts: ExecOptions,
        mut stop: oneshot::Receiver<()>,
        mut emit: impl FnMut(ExecEvent) -> bool + Send,
    ) -> Result<ExecSummary> {
        let started = Instant::now();
        let mut ch = self.open_exec(command).await?;
        let deadline = opts.timeout.map(|t| tokio::time::Instant::now() + t);
        let (mut out, mut err) = (Utf8Carry::default(), Utf8Carry::default());
        let (mut kept, mut bytes, mut truncated) = (0usize, 0u64, false);
        let (mut code, mut signal) = (None, None);
        let mut reason = EndReason::Closed;

        // Sends text while under the cap; past it, says so once and drops the rest.
        let mut send = |stream: Stream, text: String, kept: &mut usize, truncated: &mut bool| -> bool {
            if text.is_empty() || *truncated {
                return true;
            }
            let room = opts.cap.saturating_sub(*kept);
            if text.len() <= room {
                *kept += text.len();
                return emit(ExecEvent::Output { stream, text });
            }
            let mut cut = room;
            while !text.is_char_boundary(cut) {
                cut -= 1;
            }
            *kept = opts.cap;
            *truncated = true;
            let ok = cut == 0 || emit(ExecEvent::Output { stream, text: text[..cut].to_string() });
            ok && emit(ExecEvent::Truncated { cap: opts.cap })
        };

        loop {
            let sleep = async {
                match deadline {
                    Some(d) => tokio::time::sleep_until(d).await,
                    None => std::future::pending().await,
                }
            };
            let msg = tokio::select! {
                _ = &mut stop => { reason = EndReason::Stopped; break; }
                _ = sleep => { reason = EndReason::Timeout; break; }
                m = ch.wait() => m,
            };
            let ok = match msg {
                Some(ChannelMsg::Data { data }) => {
                    bytes += data.len() as u64;
                    send(Stream::Out, out.push(&data), &mut kept, &mut truncated)
                }
                Some(ChannelMsg::ExtendedData { data, .. }) => {
                    bytes += data.len() as u64;
                    send(Stream::Err, err.push(&data), &mut kept, &mut truncated)
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    code = Some(exit_status);
                    reason = EndReason::Exited;
                    true
                }
                Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                    signal = Some(format!("{signal_name:?}"));
                    reason = EndReason::Exited;
                    true
                }
                // Data can still follow EOF's sibling messages; Close is the end.
                Some(ChannelMsg::Close) | None => break,
                Some(_) => true,
            };
            if !ok {
                reason = EndReason::Stopped;
                break;
            }
        }
        send(Stream::Out, out.flush(), &mut kept, &mut truncated);
        send(Stream::Err, err.flush(), &mut kept, &mut truncated);
        if reason != EndReason::Exited || code.is_none() && signal.is_none() {
            // Ask the process to end (OpenSSH ≥ 7.9 honours it), then close the
            // channel: sshd drops the pipes, so even a deaf process gets SIGPIPE.
            let _ = ch.signal(russh::Sig::TERM).await;
        }
        let _ = ch.eof().await;
        let _ = ch.close().await;
        let summary = ExecSummary { code, signal, reason, ms: started.elapsed().as_millis() as u64, bytes, truncated };
        emit(ExecEvent::Done(summary.clone()));
        Ok(summary)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_split_across_chunks() {
        let mut c = Utf8Carry::default();
        let e = "é".as_bytes();
        assert_eq!(c.push(&[b'a', e[0]]), "a");
        assert_eq!(c.push(&[e[1], b'b']), "éb");
        assert_eq!(c.push(&[0xff, b'c']), "\u{fffd}c");
        assert_eq!(c.push(&[e[0]]), "");
        assert_eq!(c.flush(), "\u{fffd}");
    }

    /// Live test against the dev servers from dev/sshd/run.sh (:2222 with
    /// SFTP, :2223 without). Runs only when NT_TEST_SSHD names their host:
    ///   NT_NET=host NT_TEST_SSHD=127.0.0.1 dev/run.sh cargo test -p ssh-core broadcast
    #[tokio::test]
    async fn broadcast_live() {
        use crate::hostkey::AcceptNew;
        use crate::{Auth, ConnectOptions};
        use std::sync::{Arc, Mutex};

        let Ok(host) = std::env::var("NT_TEST_SSHD") else {
            eprintln!("skipped: set NT_TEST_SSHD=127.0.0.1 (dev/sshd/run.sh) to run");
            return;
        };
        let kh = std::env::temp_dir().join(format!("nanotunnel-broadcast-test-{}", std::process::id()));
        let connect = |port: u16| {
            let opts = ConnectOptions {
                host: host.clone(),
                port,
                user: "dev".into(),
                auth: Auth::Password { password: "dev".into() },
                connect_timeout_secs: 10,
                keepalive_secs: 45,
            };
            let kh = kh.clone();
            async move { SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await.unwrap() }
        };
        let (a, b) = (connect(2222).await, connect(2223).await);

        // The same command on both servers, in parallel.
        let cmd = "echo hello; echo oops >&2; printf 'caf\\303\\251\\n'; exit 3";
        let run = |s: SshSession, opts: ExecOptions| async move {
            let (_keep, stop) = oneshot::channel::<()>();
            let events = Arc::new(Mutex::new(Vec::new()));
            let ev = events.clone();
            let sum = s.exec_stream(cmd, opts, stop, move |e| (ev.lock().unwrap().push(e), true).1).await.unwrap();
            let evs = events.lock().unwrap().clone();
            (sum, evs)
        };
        let ((sa, ea), (sb, eb)) = tokio::join!(run(a.clone(), ExecOptions::default()), run(b.clone(), ExecOptions::default()));
        for (sum, evs) in [(sa, ea), (sb, eb)] {
            assert_eq!(sum.code, Some(3));
            assert_eq!(sum.reason, EndReason::Exited);
            assert!(!sum.truncated);
            let text = |want: Stream| -> String {
                evs.iter()
                    .filter_map(|e| match e {
                        ExecEvent::Output { stream, text } if *stream == want => Some(text.as_str()),
                        _ => None,
                    })
                    .collect()
            };
            assert_eq!(text(Stream::Out), "hello\ncafé\n");
            assert_eq!(text(Stream::Err), "oops\n");
            assert!(matches!(evs.last(), Some(ExecEvent::Done(_))));
        }

        // Timeout: the run ends early and the channel is closed.
        let (_keep, stop) = oneshot::channel::<()>();
        let opts = ExecOptions { timeout: Some(Duration::from_millis(800)), ..Default::default() };
        let sum = b.exec_stream("echo start; sleep 30", opts, stop, |_| true).await.unwrap();
        assert_eq!(sum.reason, EndReason::Timeout);
        assert!(sum.ms < 5000, "took {} ms", sum.ms);

        // Stop button.
        let (tx, stop) = oneshot::channel::<()>();
        let stopper = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let _ = tx.send(());
        });
        let sum = a.exec_stream("sleep 30", ExecOptions::default(), stop, |_| true).await.unwrap();
        stopper.await.unwrap();
        assert_eq!(sum.reason, EndReason::Stopped);

        // Output cap: 3 MB produced, 100 kB kept, exit code still reported.
        let (_keep, stop) = oneshot::channel::<()>();
        let kept = Arc::new(Mutex::new((0usize, 0usize)));
        let k = kept.clone();
        let opts = ExecOptions { cap: 100_000, ..Default::default() };
        let sum = a
            .exec_stream("head -c 3000000 /dev/zero | tr '\\0' x", opts, stop, move |e| {
                let mut k = k.lock().unwrap();
                match e {
                    ExecEvent::Output { text, .. } => k.0 += text.len(),
                    ExecEvent::Truncated { .. } => k.1 += 1,
                    _ => {}
                }
                true
            })
            .await
            .unwrap();
        assert_eq!(sum.code, Some(0));
        assert!(sum.truncated);
        assert_eq!(sum.bytes, 3_000_000);
        assert_eq!(*kept.lock().unwrap(), (100_000, 1));

        // The connections are still usable afterwards.
        assert_eq!(a.exec_capture("echo ok").await.unwrap().1, b"ok\n");
        assert_eq!(b.exec_capture("echo ok").await.unwrap().1, b"ok\n");
        let _ = std::fs::remove_file(kh);
    }
}
