//! Plain (unencrypted) import and export of the server list, for the sidebar's
//! "Import / Export" menu. Never contains passwords: they live only in the OS
//! keychain, and these files are made to be shared or edited by hand.
//!
//! Import: a nanoTunnel plain export (`{"format":"nanotunnel-servers",...,"servers":[...]}`),
//! a bare JSON array of `{name, host, port, user}`, or CSV with a header row
//! `name,host,port,user` (optional `keyPath`, `group`). Every imported server gets
//! a new id; `jumpVia` inside a nanoTunnel export is remapped to the new ids.
//! Export: that same JSON format, or `~/.ssh/config` Host blocks.
//! The encrypted `.ntbackup` is a different thing (backup.rs).

use std::collections::{HashMap, HashSet};

use rand::Rng as _;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::servers::{self, ServerProfile};

const FORMAT: &str = "nanotunnel-servers";
/// Refuse silly inputs (a wrong file picked) before parsing them.
const MAX_FILE: u64 = 8 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    /// Parsed servers with fresh ids, in file order.
    pub servers: Vec<ServerProfile>,
    /// Per server: id of an existing server with the same host+port+user, if any.
    pub duplicate_of: Vec<Option<String>>,
}

#[tauri::command]
pub async fn servers_file_preview(app: AppHandle, path: String) -> Result<FilePreview, String> {
    let text = tokio::task::spawn_blocking(move || read_text(&path)).await.map_err(|e| e.to_string())??;
    let servers = parse_servers(&text)?;
    let current = servers::servers_load(app)?;
    let duplicate_of = servers
        .iter()
        .map(|s| current.iter().find(|c| same_endpoint(c, s)).map(|c| c.id.clone()))
        .collect();
    Ok(FilePreview { servers, duplicate_of })
}

/// `format`: "json" (plain list) or "sshconfig". Returns how many servers were written.
#[tauri::command]
pub async fn servers_export_file(app: AppHandle, path: String, format: String) -> Result<usize, String> {
    let list = servers::servers_load(app)?;
    let text = match format.as_str() {
        "json" => export_json(&list)?,
        "sshconfig" => ssh_config(&list),
        other => return Err(format!("unknown export format {other:?}")),
    };
    let n = list.len();
    tokio::task::spawn_blocking(move || std::fs::write(&path, text.as_bytes()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(n)
}

fn read_text(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_FILE {
        return Err("the file is too large for a server list".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "the file is not UTF-8 text".into())
}

/// Same host (case-insensitive), port and user.
pub fn same_endpoint(a: &ServerProfile, b: &ServerProfile) -> bool {
    a.host.eq_ignore_ascii_case(&b.host) && a.port == b.port && a.user == b.user
}

fn new_id() -> String {
    let mut b = [0u8; 16];
    rand::rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40; // UUID v4
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

/// JSON or CSV, told apart by the first character.
pub fn parse_servers(text: &str) -> Result<Vec<ServerProfile>, String> {
    let t = text.trim_start_matches('\u{feff}').trim_start();
    let list = if t.starts_with('{') || t.starts_with('[') { parse_json(t)? } else { parse_csv(t)? };
    if list.is_empty() {
        return Err("no servers found in the file".into());
    }
    Ok(list)
}

fn parse_json(text: &str) -> Result<Vec<ServerProfile>, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON: {e}"))?;
    let items = match &v {
        Value::Array(a) => a,
        Value::Object(o) => match o.get("servers") {
            Some(Value::Array(a)) => a,
            _ => return Err("JSON object without a \"servers\" list".into()),
        },
        _ => return Err("expected a JSON list of servers".into()),
    };
    let mut out = Vec::new();
    // Old id (from the file) → new id, to remap jumpVia.
    let mut ids: HashMap<String, String> = HashMap::new();
    let mut jumps: Vec<Option<String>> = Vec::new();
    for (i, it) in items.iter().enumerate() {
        let o = it.as_object().ok_or_else(|| format!("server {}: not an object", i + 1))?;
        let s = |keys: &[&str]| -> Option<String> {
            keys.iter().find_map(|k| match o.get(*k) {
                Some(Value::String(v)) if !v.trim().is_empty() => Some(v.trim().to_string()),
                _ => None,
            })
        };
        let port = match o.get("port") {
            None | Some(Value::Null) => None,
            Some(Value::Number(n)) => Some(n.to_string()),
            Some(Value::String(v)) => Some(v.clone()),
            Some(_) => return Err(format!("server {}: bad port", i + 1)),
        };
        let mut p = build(&format!("server {}", i + 1), s(&["name"]), s(&["host", "hostname", "hostName"]), port, s(&["user", "username"]))?;
        p.key_path = s(&["keyPath", "key_path", "identityFile"]);
        p.group = s(&["group"]);
        p.use_agent = o.get("useAgent").and_then(Value::as_bool).unwrap_or(false);
        p.styled_shell = o.get("styledShell").and_then(Value::as_bool).unwrap_or(false);
        if let Some(t) = o.get("tunnels") {
            p.tunnels = serde_json::from_value(t.clone()).unwrap_or_default();
        }
        if let Some(old) = s(&["id"]) {
            ids.insert(old, p.id.clone());
        }
        jumps.push(s(&["jumpVia"]));
        out.push(p);
    }
    for (p, j) in out.iter_mut().zip(jumps) {
        p.jump_via = j.and_then(|old| ids.get(&old).cloned());
    }
    Ok(out)
}

fn build(what: &str, name: Option<String>, host: Option<String>, port: Option<String>, user: Option<String>) -> Result<ServerProfile, String> {
    let host = host.ok_or_else(|| format!("{what}: no host"))?;
    let port = match port.as_deref().map(str::trim) {
        None | Some("") => 22,
        Some(v) => v.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| format!("{what}: bad port {v:?}"))?,
    };
    Ok(ServerProfile {
        id: new_id(),
        name: name.unwrap_or_else(|| host.clone()),
        host,
        port,
        user: user.ok_or_else(|| format!("{what}: no user"))?,
        key_path: None,
        group: None,
        use_agent: false,
        jump_via: None,
        tunnels: Vec::new(),
        styled_shell: false,
        protocol: Default::default(),
        serial: None,
        ftp: None,
    })
}

/// RFC 4180 records: quoted fields with `""` escapes and line breaks, CRLF or LF.
pub fn csv_records(text: &str) -> Result<Vec<Vec<String>>, String> {
    let mut rows = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    let mut line = 1;
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    field.push('"');
                }
                '"' => quoted = false,
                '\n' => {
                    line += 1;
                    field.push(c);
                }
                _ => field.push(c),
            }
            continue;
        }
        match c {
            '"' if field.trim().is_empty() => {
                field.clear();
                quoted = true;
            }
            ',' => row.push(std::mem::take(&mut field)),
            '\r' if chars.peek() == Some(&'\n') => {}
            '\n' | '\r' => {
                line += 1;
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            _ => field.push(c),
        }
    }
    if quoted {
        return Err(format!("CSV: a quoted field is not closed (line {line})"));
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    // Blank lines are not records.
    rows.retain(|r| r.iter().any(|f| !f.trim().is_empty()));
    Ok(rows)
}

fn parse_csv(text: &str) -> Result<Vec<ServerProfile>, String> {
    let rows = csv_records(text)?;
    let Some((head, body)) = rows.split_first() else { return Ok(Vec::new()) };
    let col = |names: &[&str]| {
        head.iter().position(|h| {
            let h = h.trim().to_ascii_lowercase().replace(['_', ' '], "");
            names.contains(&h.as_str())
        })
    };
    let (name, host, port, user) = (col(&["name"]), col(&["host", "hostname"]), col(&["port"]), col(&["user", "username"]));
    let (key, group) = (col(&["keypath", "identityfile"]), col(&["group"]));
    if host.is_none() || user.is_none() {
        return Err("CSV: the first row must be a header with at least host and user (name,host,port,user)".into());
    }
    let mut out = Vec::new();
    for (i, r) in body.iter().enumerate() {
        let get = |c: Option<usize>| c.and_then(|c| r.get(c)).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let mut p = build(&format!("CSV row {}", i + 2), get(name), get(host), get(port), get(user))?;
        p.key_path = get(key);
        p.group = get(group);
        out.push(p);
    }
    Ok(out)
}

fn export_json(list: &[ServerProfile]) -> Result<String, String> {
    let exported = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let doc = serde_json::json!({ "format": FORMAT, "version": 1, "exported": exported, "servers": list });
    serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())
}

/// A `Host` alias: the name with spaces and pattern characters replaced, unique.
fn aliases(list: &[ServerProfile]) -> HashMap<String, String> {
    let mut used = HashSet::new();
    let mut out = HashMap::new();
    for s in list {
        let base: String = s
            .name
            .trim()
            .chars()
            .map(|c| if c.is_whitespace() || "*?!,#\"'=\\".contains(c) || c.is_control() { '-' } else { c })
            .collect();
        let base = if base.trim_matches('-').is_empty() { s.host.clone() } else { base };
        let mut alias = base.clone();
        let mut n = 2;
        while !used.insert(alias.to_ascii_lowercase()) {
            alias = format!("{base}-{n}");
            n += 1;
        }
        out.insert(s.id.clone(), alias);
    }
    out
}

fn quote(v: &str) -> String {
    if v.contains(char::is_whitespace) { format!("\"{}\"", v.replace('"', "")) } else { v.to_string() }
}

/// `~/.ssh/config` Host blocks for the whole list.
pub fn ssh_config(list: &[ServerProfile]) -> String {
    let names = aliases(list);
    let mut out = String::from("# Exported from nanoTunnel. Paste into ~/.ssh/config.\n");
    for s in list {
        out.push('\n');
        if let Some(g) = s.group.as_deref().filter(|g| !g.is_empty()) {
            out.push_str(&format!("# group: {g}\n"));
        }
        out.push_str(&format!("Host {}\n", names[&s.id]));
        out.push_str(&format!("    HostName {}\n", s.host));
        out.push_str(&format!("    Port {}\n", s.port));
        out.push_str(&format!("    User {}\n", quote(&s.user)));
        if let Some(k) = s.key_path.as_deref().filter(|k| !k.is_empty()) {
            out.push_str(&format!("    IdentityFile {}\n", quote(k)));
        }
        if let Some(j) = s.jump_via.as_deref().and_then(|j| names.get(j)) {
            out.push_str(&format!("    ProxyJump {j}\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(id: &str, name: &str, host: &str) -> ServerProfile {
        serde_json::from_value(serde_json::json!({"id": id, "name": name, "host": host, "port": 22, "user": "root"})).unwrap()
    }

    #[test]
    fn json_bare_array() {
        let l = parse_servers(r#"[{"name":"web","host":"10.0.0.1","port":2222,"user":"deploy"},{"host":"db","port":"22","user":"pg"}]"#).unwrap();
        assert_eq!(l.len(), 2);
        assert_eq!((l[0].name.as_str(), l[0].host.as_str(), l[0].port, l[0].user.as_str()), ("web", "10.0.0.1", 2222, "deploy"));
        assert_eq!(l[1].name, "db");
        assert_eq!(l[1].port, 22);
        assert_ne!(l[0].id, l[1].id);
        assert_eq!(l[0].id.len(), 36);
    }

    #[test]
    fn json_export_round_trip_remaps_jump() {
        let mut b = server("old-b", "B", "b.example");
        b.jump_via = Some("old-a".into());
        b.key_path = Some("/k/id".into());
        let mut c = server("old-c", "C", "c.example");
        c.jump_via = Some("gone".into());
        let text = export_json(&[server("old-a", "A", "a.example"), b, c]).unwrap();
        let l = parse_servers(&text).unwrap();
        assert_eq!(l.len(), 3);
        assert_ne!(l[0].id, "old-a");
        assert_eq!(l[1].jump_via.as_deref(), Some(l[0].id.as_str()));
        assert_eq!(l[1].key_path.as_deref(), Some("/k/id"));
        assert_eq!(l[2].jump_via, None);
    }

    #[test]
    fn json_errors() {
        assert!(parse_servers(r#"[{"name":"x","user":"u"}]"#).unwrap_err().contains("no host"));
        assert!(parse_servers(r#"[{"host":"h","user":"u","port":70000}]"#).unwrap_err().contains("bad port"));
        assert!(parse_servers(r#"{"foo":1}"#).is_err());
        assert!(parse_servers("[]").is_err());
    }

    #[test]
    fn csv_quoted_bom_crlf() {
        let text = "\u{feff}name,host,port,user,keyPath,group\r\n\"web, prod\",10.0.0.1,2222,deploy,\"/home/me/My Keys/id\",prod\r\n\r\n\"say \"\"hi\"\"\",h2,,root,,\r\n";
        let l = parse_servers(text).unwrap();
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].name, "web, prod");
        assert_eq!(l[0].port, 2222);
        assert_eq!(l[0].key_path.as_deref(), Some("/home/me/My Keys/id"));
        assert_eq!(l[0].group.as_deref(), Some("prod"));
        assert_eq!(l[1].name, "say \"hi\"");
        assert_eq!(l[1].port, 22);
        assert_eq!(l[1].key_path, None);
    }

    #[test]
    fn csv_multiline_field_and_column_order() {
        let text = "user,Host,name\nroot,h1,\"two\nlines\"\nadmin,h2,n2";
        let l = parse_servers(text).unwrap();
        assert_eq!(l[0].name, "two\nlines");
        assert_eq!((l[1].host.as_str(), l[1].user.as_str()), ("h2", "admin"));
    }

    #[test]
    fn csv_errors() {
        assert!(parse_servers("name,port\nx,22").unwrap_err().contains("header"));
        assert!(parse_servers("host,user\n\"open,root").unwrap_err().contains("not closed"));
        assert!(parse_servers("host,user\n,root").unwrap_err().contains("row 2"));
    }

    #[test]
    fn duplicates() {
        let a = server("a", "A", "Example.com");
        let mut b = server("b", "B", "example.com");
        assert!(same_endpoint(&a, &b));
        b.port = 2222;
        assert!(!same_endpoint(&a, &b));
    }

    #[test]
    fn ssh_config_blocks() {
        let mut a = server("a", "Jump Box", "j.example");
        a.port = 2200;
        let mut b = server("b", "web", "10.0.0.5");
        b.jump_via = Some("a".into());
        b.key_path = Some("/home/me/My Keys/id_ed25519".into());
        b.group = Some("prod".into());
        let mut c = server("c", "web", "10.0.0.6");
        c.jump_via = Some("missing".into());
        let out = ssh_config(&[a, b, c]);
        assert!(out.contains("Host Jump-Box\n    HostName j.example\n    Port 2200\n    User root\n"));
        assert!(out.contains("# group: prod\nHost web\n    HostName 10.0.0.5\n"));
        assert!(out.contains("    IdentityFile \"/home/me/My Keys/id_ed25519\"\n    ProxyJump Jump-Box\n"));
        assert!(out.contains("Host web-2\n    HostName 10.0.0.6\n    Port 22\n    User root\n"));
        assert_eq!(out.matches("ProxyJump").count(), 1);
    }
}
