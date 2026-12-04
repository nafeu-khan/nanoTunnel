//! Terminals that are not SSH channels (Telnet, serial). They share the terminal id
//! space with SSH terminals, so the frontend keeps using terminal_write / resize /
//! close; lib.rs falls through to [`RawInput`] when an id is not an SSH terminal.
//! Output goes over the same Channel format as SSH terminals: raw bytes, then
//! `{"exit":null}` when the session ends.

use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::sync::mpsc;

pub enum RawCmd {
    Write(Vec<u8>),
    Resize(u32, u32),
    Close,
}

/// Cheap to clone; dropping the last clone also ends the session.
#[derive(Clone)]
pub struct RawInput(mpsc::Sender<RawCmd>);

impl RawInput {
    pub fn new() -> (Self, mpsc::Receiver<RawCmd>) {
        let (tx, rx) = mpsc::channel(256);
        (Self(tx), rx)
    }
    pub async fn write(&self, data: &[u8]) -> Result<(), String> {
        self.0.send(RawCmd::Write(data.to_vec())).await.map_err(|_| "session ended".to_string())
    }
    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.0.send(RawCmd::Resize(cols, rows)).await.map_err(|_| "session ended".to_string())
    }
    pub async fn close(&self) {
        let _ = self.0.send(RawCmd::Close).await;
    }
}

/// The terminal's output channel.
#[derive(Clone)]
pub struct Out(pub Channel<InvokeResponseBody>);

impl Out {
    /// False when the frontend is gone.
    pub fn data(&self, bytes: Vec<u8>) -> bool {
        bytes.is_empty() || self.0.send(InvokeResponseBody::Raw(bytes)).is_ok()
    }
    pub fn text(&self, s: &str) -> bool {
        self.data(s.as_bytes().to_vec())
    }
    pub fn exit(&self) {
        let _ = self.0.send(InvokeResponseBody::Json("{\"exit\":null}".into()));
    }
}

/// Registers a new raw terminal and returns its id (same id space as SSH terminals).
pub fn register(state: &crate::AppState, input: RawInput) -> u64 {
    let id = state.next_term.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    state.reg.lock().unwrap().raw_terms.insert(id, input);
    id
}

pub fn get(state: &crate::AppState, id: u64) -> Option<RawInput> {
    state.reg.lock().unwrap().raw_terms.get(&id).cloned()
}

pub fn remove(state: &crate::AppState, id: u64) -> Option<RawInput> {
    state.reg.lock().unwrap().raw_terms.remove(&id)
}
