//! Interactive PTY channel. Output is pushed to the caller through an mpsc
//! channel; input and resizes go through [`TerminalInput`].

use russh::client::Msg;
use russh::{ChannelMsg, ChannelWriteHalf};
use tokio::sync::mpsc;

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

#[derive(Clone)]
pub struct TerminalInput {
    tx: std::sync::Arc<ChannelWriteHalf<Msg>>,
}

impl Terminal {
    pub(crate) fn new(ch: russh::Channel<Msg>) -> Self {
        let (mut read, write) = ch.split();
        // Bounded: if the UI cannot keep up, back-pressure flows to the SSH
        // window instead of buffering unbounded output in memory.
        let (tx, rx) = mpsc::channel(256);
        tokio::spawn(async move {
            let mut code = None;
            while let Some(msg) = read.wait().await {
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
        Self { input: TerminalInput { tx: std::sync::Arc::new(write) }, events: rx }
    }
}

impl TerminalInput {
    pub async fn write(&self, bytes: &[u8]) -> Result<()> {
        self.tx.data_bytes(bytes.to_vec()).await?;
        Ok(())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.tx.window_change(cols, rows, 0, 0).await?;
        Ok(())
    }

    pub async fn close(&self) -> Result<()> {
        self.tx.close().await?;
        Ok(())
    }
}
