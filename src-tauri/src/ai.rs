//! AI helper: questions about the terminal, answered by the Claude API with the
//! user's own Anthropic API key.
//!
//! Privacy rules this module enforces:
//! - Off until the user saves a key. The key lives in the OS keychain under its
//!   own service name (not the one `secrets.rs` uses), so `secret_get` can never
//!   hand it to the webview. It is never returned to the frontend or logged.
//! - Only what the user chose to send goes out: the question, the context text
//!   they saw and could edit, and the OS name. Nothing is sent automatically.
//! - Obvious secrets are replaced with `[redacted]` here, in Rust, right before
//!   sending (the UI shows the same redaction beforehand via `ai_redact`).
//!
//! The HTTP call streams Server-Sent Events; text deltas go to the UI over a
//! Tauri Channel as they arrive.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::State;

const API_URL: &str = "https://api.anthropic.com/v1/messages";
const MODELS_URL: &str = "https://api.anthropic.com/v1/models?limit=1";
const API_VERSION: &str = "2026-10-21";
pub const DEFAULT_MODEL: &str = "claude-sonnet-5-5";
const MAX_TOKENS: u32 = 16000;
/// Context text is capped so a huge selection cannot run up a big bill by accident.
const MAX_CONTEXT_CHARS: usize = 60_000;

const SYSTEM_PROMPT: &str = "You are the assistant inside nanoTunnel, an SSH client. \
The user is working in a shell on a remote server and asks about commands, errors and terminal output. \
Answer briefly and practically. \
Put every shell command the user could run in its own fenced code block marked ```sh, one command or one short pipeline per block, \
with no prompt characters ($ or #) and no explanatory comments inside the block: the app shows Insert and Run buttons on each block. \
Prefer read-only commands for diagnosis. Before any command that deletes data, restarts services or changes configuration, say so plainly. \
If the server's OS is given, use commands for that OS. \
Terminal output may be cut off, and secrets in it were replaced with [redacted]; do not ask for them.";

// ------------------------------------------------------------------ redaction

const SECRET_WORDS: &[&str] = &[
    "password", "passwd", "passphrase", "pwd", "secret", "token", "api_key", "apikey", "api-key", "access_key",
    "private_key", "authorization", "credential",
];

/// Replaces obvious secrets with `[redacted]`. Returns the text and how many
/// spots were replaced. Deliberately simple and conservative: whole PEM private
/// key blocks, the value after `password=` / `token: ` style keys, AWS access key
/// ids and Anthropic keys.
pub fn redact(text: &str) -> (String, usize) {
    let mut out = String::with_capacity(text.len());
    let mut count = 0;
    let mut in_key = false;
    for line in text.split_inclusive('\n') {
        let (body, nl) = match line.strip_suffix('\n') {
            Some(b) => (b, "\n"),
            None => (line, ""),
        };
        if in_key {
            if body.contains("-----END") {
                in_key = false;
            }
            continue;
        }
        if body.contains("-----BEGIN") && body.contains("PRIVATE KEY") {
            count += 1;
            out.push_str("[redacted private key]");
            out.push_str(nl);
            in_key = !body.contains("-----END");
            continue;
        }
        let (l, n1) = redact_assignments(body);
        let (l, n2) = redact_tokens(&l);
        count += n1 + n2;
        out.push_str(&l);
        out.push_str(nl);
    }
    (out, count)
}

/// `db_password=hunter2`, `"token": "abc"`, `Authorization: Bearer x` → value replaced.
fn redact_assignments(line: &str) -> (String, usize) {
    let lower = line.to_ascii_lowercase(); // same byte offsets as `line`
    let b = lower.as_bytes();
    for w in SECRET_WORDS {
        let mut from = 0;
        while let Some(pos) = lower[from..].find(w) {
            let mut i = from + pos + w.len();
            from = i;
            // The key may continue (`password_hash`, `token-file`) and may be quoted.
            while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'-') {
                i += 1;
            }
            if i < b.len() && (b[i] == b'"' || b[i] == b'\'') {
                i += 1;
            }
            while i < b.len() && b[i] == b' ' {
                i += 1;
            }
            if i >= b.len() || (b[i] != b'=' && b[i] != b':') {
                continue;
            }
            let sep = i + 1;
            let rest = line[sep..].trim();
            // `Password:` prompts and empty values have nothing to hide.
            if rest.is_empty() || rest == "\"\"" || rest == "''" {
                continue;
            }
            let lead = &line[sep..sep + (line[sep..].len() - line[sep..].trim_start().len())];
            return (format!("{}{}[redacted]", &line[..sep], lead), 1);
        }
    }
    (line.to_string(), 0)
}

/// Well-known key shapes anywhere in a line: AWS access key ids, Anthropic keys.
fn redact_tokens(line: &str) -> (String, usize) {
    let mut out = String::with_capacity(line.len());
    let mut n = 0;
    let mut rest = line;
    'outer: while !rest.is_empty() {
        for prefix in ["AKIA", "ASIA"] {
            if let Some(tail) = rest.strip_prefix(prefix) {
                let id = tail.bytes().take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).count();
                if id == 16 {
                    out.push_str("[redacted AWS key]");
                    rest = &tail[16..];
                    n += 1;
                    continue 'outer;
                }
            }
        }
        if let Some(tail) = rest.strip_prefix("sk-ant-") {
            let len = tail.bytes().take_while(|c| c.is_ascii_alphanumeric() || *c == b'-' || *c == b'_').count();
            out.push_str("[redacted]");
            rest = &tail[len..];
            n += 1;
            continue;
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        rest = &rest[ch.len_utf8()..];
    }
    (out, n)
}

// --------------------------------------------------------------- request body

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    /// "user" or "assistant".
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiRequest {
    pub model: Option<String>,
    /// e.g. "Ubuntu 24.04.1 LTS" (from data the app already has).
    pub os: Option<String>,
    /// Selected text or recent terminal output, as edited by the user.
    pub context: Option<String>,
    pub question: String,
    /// Earlier turns of this conversation (user turns as returned in `Start`).
    #[serde(default)]
    pub history: Vec<Turn>,
}

pub fn valid_model(m: &str) -> bool {
    !m.is_empty() && m.len() <= 100 && m.bytes().all(|c| c.is_ascii_alphanumeric() || b"-._@:".contains(&c))
}

/// The user message for this turn: OS, context, question. Redacted.
pub fn build_user_text(req: &AiRequest) -> (String, usize) {
    let mut s = String::new();
    if let Some(os) = req.os.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
        s.push_str(&format!("Server OS: {os}\n\n"));
    }
    if let Some(ctx) = req.context.as_deref().filter(|c| !c.trim().is_empty()) {
        let ctx: String = if ctx.chars().count() > MAX_CONTEXT_CHARS {
            // Keep the end: the latest output is the interesting part.
            let skip = ctx.chars().count() - MAX_CONTEXT_CHARS;
            ctx.chars().skip(skip).collect()
        } else {
            ctx.to_string()
        };
        s.push_str("<terminal>\n");
        s.push_str(ctx.trim_end());
        s.push_str("\n</terminal>\n\n");
    }
    let q = req.question.trim();
    s.push_str(if q.is_empty() { "Explain this output. If something went wrong, say what and how to fix it." } else { q });
    redact(&s)
}

/// Models that take `output_config.effort` (Claude 4.6 and later).
fn takes_effort(model: &str) -> bool {
    ["claude-sonnet-5", "claude-opus-5", "claude-haiku-5", "claude-fable-5", "claude-mythos-5", "claude-opus-4-6",
        "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6"]
        .iter()
        .any(|p| model.starts_with(p))
}

/// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
fn takes_fallbacks(model: &str) -> bool {
    ["claude-sonnet-5-5", "claude-opus-5-5", "claude-opus-5", "claude-fable-5-1", "claude-fable-5-2"].contains(&model)
}

/// JSON body for POST /v1/messages (streaming). `user_text` is already redacted.
pub fn build_body(model: &str, history: &[Turn], user_text: &str) -> Value {
    let mut messages: Vec<Value> = history
        .iter()
        .filter(|t| (t.role == "user" || t.role == "assistant") && !t.text.trim().is_empty())
        .map(|t| {
            // Earlier user turns are redacted again in case they were edited client-side.
            let text = if t.role == "user" { redact(&t.text).0 } else { t.text.clone() };
            json!({ "role": t.role, "content": text })
        })
        .collect();
    messages.push(json!({ "role": "user", "content": user_text }));
    let mut body = json!({
        "model": model,
        "max_tokens": MAX_TOKENS,
        "stream": true,
        "system": SYSTEM_PROMPT,
        "messages": messages,
    });
    if takes_effort(model) {
        // Short practical answers; low effort keeps them quick and cheap.
        body["output_config"] = json!({ "effort": "low" });
    }
    if takes_fallbacks(model) {
        body["fallbacks"] = json!("default");
    }
    body
}

fn beta_header(model: &str) -> Option<&'static str> {
    takes_fallbacks(model).then_some("server-side-fallback-2026-07-01")
}

// -------------------------------------------------------------------- events

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiEvent {
    /// The exact user text sent (redacted), so the UI can keep it as history.
    #[serde(rename_all = "camelCase")]
    Start { user_text: String, redacted: usize, model: String },
    Text { text: String },
    #[serde(rename_all = "camelCase")]
    Done { stop_reason: Option<String> },
    Error { kind: ErrorKind, message: String },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    NoKey,
    InvalidKey,
    RateLimit,
    Overloaded,
    Offline,
    BadRequest,
    Other,
}

/// Maps an HTTP error response to a plain message.
pub fn classify_status(status: u16, body: &str, retry_after: Option<&str>) -> (ErrorKind, String) {
    let api_msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
        .unwrap_or_default();
    let detail = if api_msg.is_empty() { String::new() } else { format!(" ({api_msg})") };
    match status {
        401 => (ErrorKind::InvalidKey, "The Anthropic API key was rejected. Check it in Settings → AI helper.".into()),
        403 => (ErrorKind::InvalidKey, format!("This API key may not use this model or feature{detail}.")),
        404 => (ErrorKind::BadRequest, format!("Model not found. Pick another model in Settings → AI helper{detail}.")),
        429 => {
            let wait = retry_after.and_then(|s| s.trim().parse::<u64>().ok());
            let when = wait.map_or("in a minute".to_string(), |s| format!("in {s} s"));
            (ErrorKind::RateLimit, format!("Rate limit reached for this API key. Try again {when}{detail}."))
        }
        529 | 503 => (ErrorKind::Overloaded, "The Claude API is busy right now. Try again shortly.".into()),
        400 | 413 | 422 => (ErrorKind::BadRequest, format!("The request was refused{detail}.")),
        _ => (ErrorKind::Other, format!("Claude API error {status}{detail}.")),
    }
}

// ---------------------------------------------------------------- SSE parsing

/// Incremental Server-Sent Events parser. Bytes may arrive split anywhere,
/// including in the middle of a UTF-8 character.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    event: String,
    data: String,
}

impl SseParser {
    /// Feeds bytes; returns complete (event, data) pairs.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<(String, String)> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(nl) = self.buf.iter().position(|&c| c == b'\n') {
            let mut line: Vec<u8> = self.buf.drain(..=nl).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line);
            if line.is_empty() {
                if !self.data.is_empty() || !self.event.is_empty() {
                    out.push((std::mem::take(&mut self.event), std::mem::take(&mut self.data)));
                }
            } else if let Some(v) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(v.strip_prefix(' ').unwrap_or(v));
            } else if let Some(v) = line.strip_prefix("event:") {
                self.event = v.trim().to_string();
            } // comments (":") and other fields are ignored
        }
        out
    }
}

/// Turns parsed SSE events into UI events. Only text deltas are shown; thinking
/// and other block types are skipped.
#[derive(Default)]
pub struct StreamState {
    pub stop_reason: Option<String>,
    pub finished: bool,
}

impl StreamState {
    pub fn handle(&mut self, _event: &str, data: &str) -> Option<AiEvent> {
        let v: Value = serde_json::from_str(data).ok()?;
        match v["type"].as_str()? {
            "content_block_delta" if v["delta"]["type"] == "text_delta" => {
                Some(AiEvent::Text { text: v["delta"]["text"].as_str()?.to_string() })
            }
            "message_delta" => {
                if let Some(r) = v["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(r.to_string());
                }
                None
            }
            "message_stop" => {
                self.finished = true;
                Some(AiEvent::Done { stop_reason: self.stop_reason.clone() })
            }
            "error" => {
                self.finished = true;
                let kind = match v["error"]["type"].as_str() {
                    Some("overloaded_error") => ErrorKind::Overloaded,
                    Some("rate_limit_error") => ErrorKind::RateLimit,
                    _ => ErrorKind::Other,
                };
                let msg = v["error"]["message"].as_str().unwrap_or("stream error");
                Some(AiEvent::Error { kind, message: format!("The answer was interrupted: {msg}") })
            }
            _ => None,
        }
    }
}

// ------------------------------------------------------------------- keychain

/// Own service name: `secrets::secret_get` (callable from the webview) uses a
/// different one, so it cannot read this key.
const KEY_SERVICE: &str = "com.nanotunnel.app.ai";
const KEY_ACCOUNT: &str = "anthropic-api-key";

#[cfg(not(mobile))]
mod store {
    use super::{KEY_ACCOUNT, KEY_SERVICE};
    use keyring::Entry;
    pub fn get() -> Result<Option<String>, String> {
        match Entry::new(KEY_SERVICE, KEY_ACCOUNT).and_then(|e| e.get_password()) {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn set(key: &str) -> Result<(), String> {
        Entry::new(KEY_SERVICE, KEY_ACCOUNT).and_then(|e| e.set_password(key)).map_err(|e| e.to_string())
    }
    pub fn delete() -> Result<(), String> {
        match Entry::new(KEY_SERVICE, KEY_ACCOUNT).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(mobile)]
mod store {
    pub fn get() -> Result<Option<String>, String> {
        let _ = (super::KEY_SERVICE, super::KEY_ACCOUNT);
        Ok(None)
    }
    pub fn set(_: &str) -> Result<(), String> {
        Err("the AI helper needs the OS keychain, which this platform does not offer yet".into())
    }
    pub fn delete() -> Result<(), String> {
        Ok(())
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ----------------------------------------------------------------------- HTTP

fn http_client() -> Result<reqwest::Client, String> {
    // Bundled Mozilla roots, as in ssh-core's downloader: same on every OS.
    let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().filter_map(|c| reqwest::Certificate::from_der(c.as_ref()).ok());
    reqwest::Client::builder()
        .tls_certs_only(roots)
        .connect_timeout(Duration::from_secs(15))
        // Gaps between streamed events can be long while the model thinks.
        .read_timeout(Duration::from_secs(180))
        .user_agent("nanoTunnel")
        .build()
        .map_err(|e| format!("HTTP client: {e}"))
}

fn offline_msg(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "The Claude API did not answer in time. Check the connection and try again.".into()
    } else {
        "Could not reach api.anthropic.com. Is this computer online?".into()
    }
}

fn offline(e: &reqwest::Error) -> AiEvent {
    AiEvent::Error { kind: ErrorKind::Offline, message: offline_msg(e) }
}

async fn run_request(key: String, model: String, body: Value, on_event: &Channel<AiEvent>) {
    let send = |ev: AiEvent| {
        let _ = on_event.send(ev);
    };
    let client = match http_client() {
        Ok(c) => c,
        Err(e) => return send(AiEvent::Error { kind: ErrorKind::Other, message: e }),
    };
    let mut rb = client
        .post(API_URL)
        .header("x-api-key", key)
        .header("anthropic-version", API_VERSION)
        .header("content-type", "application/json")
        .body(body.to_string());
    if let Some(b) = beta_header(&model) {
        rb = rb.header("anthropic-beta", b);
    }
    let mut resp = match rb.send().await {
        Ok(r) => r,
        Err(e) => return send(offline(&e)),
    };
    let status = resp.status().as_u16();
    if status != 200 {
        let retry = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
        let text = resp.text().await.unwrap_or_default();
        let (kind, message) = classify_status(status, &text, retry.as_deref());
        tracing::warn!("ai: request failed with HTTP {status}");
        return send(AiEvent::Error { kind, message });
    }
    let mut sse = SseParser::default();
    let mut st = StreamState::default();
    loop {
        match resp.chunk().await {
            Ok(Some(bytes)) => {
                for (ev, data) in sse.push(&bytes) {
                    if let Some(out) = st.handle(&ev, &data) {
                        send(out);
                    }
                }
                if st.finished {
                    return;
                }
            }
            Ok(None) => break,
            Err(e) => return send(offline(&e)),
        }
    }
    if !st.finished {
        send(AiEvent::Error { kind: ErrorKind::Offline, message: "The connection closed before the answer was complete.".into() });
    }
}

// ------------------------------------------------------------------- commands

#[derive(Default)]
pub struct AiState {
    next: AtomicU64,
    running: Mutex<HashMap<u64, tauri::async_runtime::JoinHandle<()>>>,
}

/// True when a key is saved (the helper is on). Never returns the key itself.
#[tauri::command]
pub async fn ai_key_status() -> Result<bool, String> {
    blocking(|| Ok(store::get()?.is_some())).await
}

/// Checks the key with one free call (list models) and saves it if it works.
#[tauri::command]
pub async fn ai_key_set(key: String) -> Result<(), String> {
    let key = key.trim().to_string();
    if key.is_empty() || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That does not look like an API key.".into());
    }
    let resp = http_client()?
        .get(MODELS_URL)
        .header("x-api-key", &key)
        .header("anthropic-version", API_VERSION)
        .send()
        .await
        .map_err(|e| offline_msg(&e))?;
    let status = resp.status().as_u16();
    if status != 200 {
        let retry = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
        let text = resp.text().await.unwrap_or_default();
        // A rate-limited key is still a valid key.
        if status != 429 {
            return Err(classify_status(status, &text, retry.as_deref()).1);
        }
    }
    blocking(move || store::set(&key)).await?;
    tracing::info!("ai: API key saved to the keychain");
    Ok(())
}

#[tauri::command]
pub async fn ai_key_delete() -> Result<(), String> {
    blocking(store::delete).await
}

#[derive(Serialize)]
pub struct Redacted {
    text: String,
    count: usize,
}

/// Lets the UI show the user exactly what will be sent.
#[tauri::command]
pub fn ai_redact(text: String) -> Redacted {
    let (text, count) = redact(&text);
    Redacted { text, count }
}

/// Starts one answer. Returns an id for `ai_cancel`; the answer streams over `on_event`.
#[tauri::command]
pub async fn ai_ask(state: State<'_, AiState>, req: AiRequest, on_event: Channel<AiEvent>) -> Result<u64, String> {
    let model = req.model.clone().filter(|m| !m.trim().is_empty()).unwrap_or_else(|| DEFAULT_MODEL.to_string());
    if !valid_model(&model) {
        return Err("invalid model name".into());
    }
    let Some(key) = blocking(store::get).await? else {
        let _ = on_event.send(AiEvent::Error { kind: ErrorKind::NoKey, message: "Add an Anthropic API key in Settings → AI helper first.".into() });
        return Err("no API key".into());
    };
    let (user_text, redacted) = build_user_text(&req);
    let body = build_body(&model, &req.history, &user_text);
    let _ = on_event.send(AiEvent::Start { user_text, redacted, model: model.clone() });
    let id = state.next.fetch_add(1, Ordering::Relaxed);
    let handle = tauri::async_runtime::spawn(async move {
        run_request(key, model, body, &on_event).await;
    });
    let mut running = state.running.lock().unwrap();
    running.retain(|_, h| !h.inner().is_finished());
    running.insert(id, handle);
    Ok(id)
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, id: u64) {
    if let Some(h) = state.running.lock().unwrap().remove(&id) {
        h.abort();
    }
}

// ---------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_password_assignments() {
        let (t, n) = redact("DB_HOST=db\nDB_PASSWORD=hunter2\nmysql -u root --password=s3cret\n");
        assert_eq!(t, "DB_HOST=db\nDB_PASSWORD=[redacted]\nmysql -u root --password=[redacted]\n");
        assert_eq!(n, 2);
        let (t, _) = redact(r#"  "api_key": "abc123","#);
        assert_eq!(t, r#"  "api_key": [redacted]"#);
        let (t, _) = redact("Authorization: Bearer eyJhbGciOi");
        assert_eq!(t, "Authorization: [redacted]");
    }

    #[test]
    fn leaves_prompts_and_plain_text() {
        for s in ["[sudo] password for bob:", "Password:", "Enter passphrase for key '/home/b/.ssh/id':", "ls -la /etc", "token count is low"] {
            assert_eq!(redact(s), (s.to_string(), 0), "{s}");
        }
    }

    #[test]
    fn redacts_private_key_blocks() {
        let input = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter\n";
        let (t, n) = redact(input);
        assert_eq!(t, "before\n[redacted private key]\nafter\n");
        assert_eq!(n, 1);
        // Unterminated block (output cut off): everything after BEGIN is dropped.
        let (t, _) = redact("x\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\nMIIF");
        assert_eq!(t, "x\n[redacted private key]\n");
        // Public material stays.
        let pub_cert = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
        assert_eq!(redact(pub_cert).1, 0);
    }

    #[test]
    fn redacts_aws_and_anthropic_keys() {
        let (t, n) = redact("export AWS_ACCESS_KEY_ID AKIAIOSFODNN7EXAMPLE done");
        assert_eq!(t, "export AWS_ACCESS_KEY_ID [redacted AWS key] done");
        assert_eq!(n, 1);
        let (t, _) = redact("aws_secret_access_key = wJalrXUtnFEMI/K7MDENG");
        assert_eq!(t, "aws_secret_access_key = [redacted]");
        let (t, _) = redact("key is sk-ant-api03-AbC_d-9 ok");
        assert_eq!(t, "key is [redacted] ok");
        // Not 16 chars: not a key id.
        assert_eq!(redact("AKIASHORT").1, 0);
        // Non-ASCII text survives untouched.
        assert_eq!(redact("größe ✓ AKIA").0, "größe ✓ AKIA");
    }

    fn req(context: Option<&str>, question: &str) -> AiRequest {
        AiRequest { model: None, os: Some("Ubuntu 24.04 LTS".into()), context: context.map(str::to_string), question: question.into(), history: vec![] }
    }

    #[test]
    fn builds_user_text_with_context_and_redaction() {
        let (t, n) = build_user_text(&req(Some("$ cat .env\nPASSWORD=x\n"), "what is this?"));
        assert_eq!(t, "Server OS: Ubuntu 24.04 LTS\n\n<terminal>\n$ cat .env\nPASSWORD=[redacted]\n</terminal>\n\nwhat is this?");
        assert_eq!(n, 1);
        let (t, _) = build_user_text(&AiRequest { os: None, ..req(None, "  how do I find which process uses port 443?  ") });
        assert_eq!(t, "how do I find which process uses port 443?");
        // Empty question with context: a default "explain" instruction.
        assert!(build_user_text(&req(Some("Segmentation fault"), "")).0.ends_with("how to fix it."));
    }

    #[test]
    fn long_context_keeps_the_end() {
        let ctx = format!("{}END", "a".repeat(MAX_CONTEXT_CHARS + 50));
        let (t, _) = build_user_text(&req(Some(&ctx), "q"));
        assert!(t.contains("aEND\n</terminal>"));
        assert!(t.len() < MAX_CONTEXT_CHARS + 200);
    }

    #[test]
    fn builds_body() {
        let hist = vec![
            Turn { role: "user".into(), text: "token=abc".into() },
            Turn { role: "assistant".into(), text: "ok".into() },
            Turn { role: "system".into(), text: "ignored".into() },
        ];
        let b = build_body(DEFAULT_MODEL, &hist, "next");
        assert_eq!(b["model"], "claude-sonnet-5-5");
        assert_eq!(b["stream"], true);
        assert_eq!(b["max_tokens"], 16000);
        assert!(b["system"].as_str().unwrap().contains("```sh"));
        assert_eq!(b["output_config"]["effort"], "low");
        assert_eq!(b["fallbacks"], "default");
        assert!(b.get("thinking").is_none() && b.get("temperature").is_none());
        let m = b["messages"].as_array().unwrap();
        assert_eq!(m.len(), 3);
        assert_eq!(m[0], json!({"role": "user", "content": "token=[redacted]"}));
        assert_eq!(m[1]["role"], "assistant");
        assert_eq!(m[2], json!({"role": "user", "content": "next"}));
        assert_eq!(beta_header(DEFAULT_MODEL), Some("server-side-fallback-2026-07-01"));
        // Older models get neither effort nor fallbacks.
        let b = build_body("claude-haiku-4-5", &[], "q");
        assert!(b.get("output_config").is_none() && b.get("fallbacks").is_none());
        assert_eq!(beta_header("claude-haiku-4-5"), None);
    }

    #[test]
    fn model_names() {
        assert!(valid_model("claude-sonnet-5-5"));
        assert!(!valid_model(""));
        assert!(!valid_model("x\" , \"evil"));
    }

    #[test]
    fn classifies_errors() {
        let body = r#"{"type":"error","error":{"type":"rate_limit_error","message":"Number of requests exceeded"}}"#;
        let (k, m) = classify_status(429, body, Some("20"));
        assert_eq!(k, ErrorKind::RateLimit);
        assert!(m.contains("in 20 s") && m.contains("Number of requests"));
        assert_eq!(classify_status(401, "", None).0, ErrorKind::InvalidKey);
        assert_eq!(classify_status(529, "", None).0, ErrorKind::Overloaded);
        assert_eq!(classify_status(400, "{}", None).0, ErrorKind::BadRequest);
        assert_eq!(classify_status(500, "not json", None).0, ErrorKind::Other);
    }

    /// A recorded stream (shape from the API docs), including a thinking block,
    /// a ping and a fallback-free text block.
    const SAMPLE: &str = "event: message_start\r\n\
data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[],\"model\":\"claude-sonnet-5-5\"}}\r\n\r\n\
event: content_block_start\n\
data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"abc\"}}\n\n\
event: ping\n\
data: {\"type\": \"ping\"}\n\n\
: keep-alive comment\n\n\
event: content_block_start\n\
data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Use \"}}\n\n\
event: content_block_delta\n\
data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"`ss` ✓\\n```sh\\nsudo ss -ltnp 'sport = :443'\\n```\"}}\n\n\
event: content_block_stop\n\
data: {\"type\":\"content_block_stop\",\"index\":1}\n\n\
event: message_delta\n\
data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":30}}\n\n\
event: message_stop\n\
data: {\"type\":\"message_stop\"}\n\n";

    fn run(chunks: &[&[u8]]) -> Vec<AiEvent> {
        let mut p = SseParser::default();
        let mut st = StreamState::default();
        let mut out = vec![];
        for c in chunks {
            for (e, d) in p.push(c) {
                out.extend(st.handle(&e, &d));
            }
        }
        out
    }

    #[test]
    fn parses_recorded_stream() {
        let ev = run(&[SAMPLE.as_bytes()]);
        let expected = vec![
            AiEvent::Text { text: "Use ".into() },
            AiEvent::Text { text: "`ss` ✓\n```sh\nsudo ss -ltnp 'sport = :443'\n```".into() },
            AiEvent::Done { stop_reason: Some("end_turn".into()) },
        ];
        assert_eq!(ev, expected);
        // Same result when the bytes arrive in tiny pieces (splitting the UTF-8 ✓ too).
        let bytes = SAMPLE.as_bytes();
        let pieces: Vec<&[u8]> = bytes.chunks(3).collect();
        assert_eq!(run(&pieces), expected);
    }

    #[test]
    fn parses_stream_error_and_refusal() {
        let ev = run(&[b"event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n"]);
        assert!(matches!(&ev[..], [AiEvent::Error { kind: ErrorKind::Overloaded, .. }]));
        let ev = run(&[b"data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n"]);
        assert_eq!(ev, vec![AiEvent::Done { stop_reason: Some("refusal".into()) }]);
    }

    #[test]
    fn events_serialize_for_the_ui() {
        let v = serde_json::to_value(AiEvent::Start { user_text: "q".into(), redacted: 1, model: "m".into() }).unwrap();
        assert_eq!(v, json!({"type": "start", "userText": "q", "redacted": 1, "model": "m"}));
        let v = serde_json::to_value(AiEvent::Error { kind: ErrorKind::RateLimit, message: "x".into() }).unwrap();
        assert_eq!(v, json!({"type": "error", "kind": "rateLimit", "message": "x"}));
    }
}
