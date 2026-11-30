//! Minimal OpenSSH client config reader, used to import existing hosts.
//!
//! Supports `Host` blocks with HostName, User, Port and IdentityFile, plus
//! defaults from `Host *`. Wildcard patterns (other than as defaults) and
//! `Match` blocks are skipped: they describe rules, not concrete servers.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedHost {
    /// The alias after `Host`.
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: Option<String>,
    pub identity_file: Option<String>,
}

#[derive(Default, Clone)]
struct Fields {
    host: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    identity: Option<String>,
}

impl Fields {
    // OpenSSH semantics: the first value obtained for a key wins.
    fn set(&mut self, key: &str, val: &str) {
        match key {
            "hostname" => {
                self.host.get_or_insert_with(|| val.to_string());
            }
            "port" => {
                if self.port.is_none() {
                    self.port = val.parse().ok();
                }
            }
            "user" => {
                self.user.get_or_insert_with(|| val.to_string());
            }
            "identityfile" => {
                self.identity.get_or_insert_with(|| val.to_string());
            }
            _ => {}
        }
    }
}

fn split_kv(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    // "Key value", "Key=value" and "Key = value" are all valid.
    let idx = line.find(|c: char| c.is_whitespace() || c == '=')?;
    let key = line[..idx].to_ascii_lowercase();
    let val = line[idx..].trim_start_matches(|c: char| c.is_whitespace() || c == '=').trim();
    let val = val.trim_matches('"').to_string();
    Some((key, val))
}

fn is_pattern(name: &str) -> bool {
    name.contains(['*', '?', '!'])
}

pub fn parse(text: &str) -> Vec<ImportedHost> {
    // Each block: (aliases, fields). `None` aliases = global section before any Host.
    let mut blocks: Vec<(Vec<String>, Fields)> = vec![(Vec::new(), Fields::default())];
    let mut in_match = false;
    for line in text.lines() {
        let Some((key, val)) = split_kv(line) else { continue };
        match key.as_str() {
            "host" => {
                in_match = false;
                blocks.push((val.split_whitespace().map(str::to_string).collect(), Fields::default()));
            }
            "match" => in_match = true,
            _ if !in_match => blocks.last_mut().unwrap().1.set(&key, &val),
            _ => {}
        }
    }

    // Defaults: the global section and every block whose patterns are all wildcards (e.g. `Host *`).
    let mut defaults = Fields::default();
    for (aliases, f) in &blocks {
        if aliases.is_empty() || aliases.iter().all(|a| a == "*") {
            for (k, v) in [("hostname", &f.host), ("user", &f.user), ("identityfile", &f.identity)] {
                if let Some(v) = v {
                    defaults.set(k, v);
                }
            }
            if let Some(p) = f.port {
                defaults.set("port", &p.to_string());
            }
        }
    }

    let mut out: Vec<ImportedHost> = Vec::new();
    for (aliases, f) in &blocks {
        for alias in aliases.iter().filter(|a| !is_pattern(a)) {
            if out.iter().any(|h| &h.name == alias) {
                continue; // first definition wins
            }
            out.push(ImportedHost {
                name: alias.clone(),
                host: f.host.clone().unwrap_or_else(|| alias.clone()),
                port: f.port.or(defaults.port).unwrap_or(22),
                user: f.user.clone().or_else(|| defaults.user.clone()),
                identity_file: f.identity.clone().or_else(|| defaults.identity.clone()),
            });
        }
    }
    out
}

/// Reads `~/.ssh/config` (HOME, or USERPROFILE on Windows). Missing file → empty list.
pub fn read_user_config() -> std::io::Result<Vec<ImportedHost>> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Ok(Vec::new());
    };
    match std::fs::read_to_string(std::path::Path::new(&home).join(".ssh").join("config")) {
        Ok(s) => Ok(parse(&s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hosts_defaults_and_skips_patterns() {
        let cfg = r#"
# comment
User globaluser

Host web prod-web
    HostName 10.0.0.5
    Port=2200
    IdentityFile "~/.ssh/web key"

Host db
  hostname db.internal
  user postgres

Host *.internal !bastion
  User ignored

Match host foo
  User nope

Host *
  IdentityFile ~/.ssh/id_ed25519
  Port 2222
"#;
        let h = parse(cfg);
        assert_eq!(h.len(), 3);
        assert_eq!(h[0], ImportedHost {
            name: "web".into(), host: "10.0.0.5".into(), port: 2200,
            user: Some("globaluser".into()), identity_file: Some("~/.ssh/web key".into()),
        });
        assert_eq!(h[1].name, "prod-web");
        assert_eq!(h[2], ImportedHost {
            name: "db".into(), host: "db.internal".into(), port: 2222,
            user: Some("postgres".into()), identity_file: Some("~/.ssh/id_ed25519".into()),
        });
    }

    #[test]
    fn alias_without_hostname_uses_alias() {
        let h = parse("Host example.com\n  User me\n");
        assert_eq!(h[0].host, "example.com");
        assert_eq!(h[0].port, 22);
    }
}
