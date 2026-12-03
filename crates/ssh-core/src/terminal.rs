//! Interactive PTY channel. Output is pushed to the caller through an mpsc
//! channel; input and resizes go through [`TerminalInput`].

use russh::client::Msg;
use russh::{ChannelMsg, ChannelWriteHalf};
use std::sync::Arc;

use tokio::sync::{mpsc, Notify};

use crate::Result;

#[derive(Debug)]
pub enum TerminalEvent {
    Output(Vec<u8>),
    Exit(Option<u32>),
}

pub struct Terminal {
    pub input: TerminalInput,
    pub events: mpsc::Receiver<TerminalEvent>,
}

/// Cheap to clone. The channel is closed by [`close`](Self::close) or, as a
/// safety net, when the last clone is dropped.
#[derive(Clone)]
pub struct TerminalInput {
    tx: Arc<Writer>,
}

/// russh does not close a channel when its halves are dropped. Closing matters:
/// it is what hangs up the remote PTY, so a tmux/screen client detaches (the
/// session lives on) and a plain shell exits instead of idling until the SSH
/// connection ends.
struct Writer {
    half: Option<ChannelWriteHalf<Msg>>,
    /// Stops the reader task on a local close. russh drops the peer's CLOSE
    /// reply for a channel we already closed, so the read half would otherwise
    /// wait (task + buffers alive) until the whole SSH connection ends.
    closed: Arc<Notify>,
}

impl Writer {
    fn half(&self) -> Result<&ChannelWriteHalf<Msg>> {
        self.half.as_ref().ok_or(crate::Error::ChannelClosed)
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.closed.notify_one();
        if let (Some(w), Ok(rt)) = (self.half.take(), tokio::runtime::Handle::try_current()) {
            rt.spawn(async move {
                let _ = w.eof().await;
                let _ = w.close().await;
            });
        }
    }
}

impl Terminal {
    pub(crate) fn new(ch: russh::Channel<Msg>) -> Self {
        let (mut read, write) = ch.split();
        // Bounded: if the UI cannot keep up, back-pressure flows to the SSH
        // window instead of buffering unbounded output in memory.
        let (tx, rx) = mpsc::channel(256);
        let closed = Arc::new(Notify::new());
        let stop = closed.clone();
        tokio::spawn(async move {
            let mut code = None;
            loop {
                let msg = tokio::select! {
                    m = read.wait() => m,
                    // Closed by us: end quietly (events ends without Exit).
                    _ = stop.notified() => return,
                };
                let Some(msg) = msg else { break };
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        if tx.send(TerminalEvent::Output(data.to_vec())).await.is_err() {
                            return;
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    _ => {}
                }
            }
            let _ = tx.send(TerminalEvent::Exit(code)).await;
        });
        Self { input: TerminalInput { tx: Arc::new(Writer { half: Some(write), closed }) }, events: rx }
    }
}

impl TerminalInput {
    pub async fn write(&self, bytes: &[u8]) -> Result<()> {
        self.tx.half()?.data_bytes(bytes.to_vec()).await?;
        Ok(())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.tx.half()?.window_change(cols, rows, 0, 0).await?;
        Ok(())
    }

    /// EOF + CLOSE: sshd hangs up the PTY (SIGHUP), so the shell exits or a
    /// tmux/screen client detaches (the tmux/screen session keeps running).
    pub async fn close(&self) -> Result<()> {
        let w = self.tx.half()?;
        self.tx.closed.notify_one();
        let _ = w.eof().await;
        w.close().await?;
        Ok(())
    }
}
