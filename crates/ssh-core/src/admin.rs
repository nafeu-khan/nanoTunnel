//! Server administration for the System view: systemd unit control, disk
//! usage, pending package updates and firewall status.
//!
//! Every function here is ONE exec started by a click; nothing is polled.
//! Root-only work goes through [`crate::sudo`] (password in memory only).

use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::sudo::{sh_quote, ExecOpts, SudoError, SudoOutput, SudoResult};
use crate::sysinfo::valid_unit;
use crate::SshSession;

fn other(msg: impl Into<String>) -> SudoError {
    SudoError::Other(msg.into())
}

// ------------------------------------------------------------------ services

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceAction {
    Start,
    Stop,
    Restart,
    Reload,
    Enable,
    Disable,
}

impl ServiceAction {
    fn verb(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Reload => "reload",
            Self::Enable => "enable",
            Self::Disable => "disable",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceActionResult {
    pub ok: bool,
    /// systemctl's own output (errors, "Created symlink …").
    pub message: String,
    /// `systemctl is-active` / `is-enabled` right after the action.
    pub active: String,
    pub enabled: String,
}

/// Script for one action plus the unit's state afterwards (one exec).
/// `unit` must already be validated.
pub fn service_script(unit: &str, action: ServiceAction) -> String {
    let u = sh_quote(unit);
    format!(
        "SYSTEMD_COLORS=0 systemctl {} -- {u} 2>&1; rc=$?; echo '#nt-state'; \
         systemctl is-active -- {u} 2>/dev/null; systemctl is-enabled -- {u} 2>/dev/null; exit $rc",
        action.verb()
    )
}

/// Unit names for actions: the `valid_unit` rule plus a known unit suffix
/// (`.service`, `.socket`, `.timer`, …); a bare name gets `.service`.
pub fn normalize_unit(unit: &str) -> Option<String> {
    const SUFFIXES: [&str; 9] = [".service", ".socket", ".timer", ".target", ".mount", ".path", ".slice", ".scope", ".swap"];
    if !valid_unit(unit) || unit.contains('\\') {
        return None;
    }
    if SUFFIXES.iter().any(|s| unit.ends_with(s) && unit.len() > s.len()) {
        return Some(unit.to_string());
    }
    if unit.contains('.') {
        return None;
    }
    Some(format!("{unit}.service"))
}

fn parse_service_output(o: &SudoOutput) -> ServiceActionResult {
    let (msg, state) = o.stdout.split_once("#nt-state\n").unwrap_or((&o.stdout, ""));
    let mut st = state.lines();
    ServiceActionResult {
        ok: o.code == Some(0),
        message: format!("{}{}", msg.trim(), if o.stderr.trim().is_empty() { String::new() } else { format!("\n{}", o.stderr.trim()) })
            .trim()
            .to_string(),
        active: st.next().unwrap_or("").trim().to_string(),
        enabled: st.next().unwrap_or("").trim().to_string(),
    }
}

// ---------------------------------------------------------------- disk usage

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DuEntry {
    pub name: String,
    pub path: String,
    pub kb: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuResult {
    pub path: String,
    /// Size of `path` itself (all of it, on this filesystem).
    pub total_kb: u64,
    /// Sub-folders, biggest first.
    pub entries: Vec<DuEntry>,
    /// Folders du could not read (permission denied etc.).
    pub unreadable: u32,
    /// The time limit hit: numbers are incomplete.
    pub timed_out: bool,
    pub sudo: bool,
}

pub const DU_TIMEOUT_SECS: u64 = 90;

pub fn valid_path(p: &str) -> bool {
    p.starts_with('/') && p.len() <= 4096 && !p.contains(['\n', '\r', '\0'])
}

/// `du -x -d1 -k` at idle CPU/IO priority with a time limit (each wrapper only if present).
pub fn du_script(path: &str) -> String {
    format!(
        "p={}; w=''; command -v timeout >/dev/null 2>&1 && w='timeout {DU_TIMEOUT_SECS}'; \
         command -v nice >/dev/null 2>&1 && w=\"$w nice -n 19\"; \
         command -v ionice >/dev/null 2>&1 && ionice -c3 true 2>/dev/null && w=\"$w ionice -c3\"; \
         exec $w du -x -d1 -k -- \"$p\"",
        sh_quote(path)
    )
}

pub fn parse_du(path: &str, out: &str) -> DuResult {
    let base = if path.len() > 1 { path.trim_end_matches('/') } else { path };
    let mut r = DuResult { path: base.to_string(), ..Default::default() };
    for line in out.lines() {
        let Some((kb, p)) = line.split_once('\t') else { continue };
        let Ok(kb) = kb.trim().parse::<u64>() else { continue };
        let p = if p.len() > 1 { p.trim_end_matches('/') } else { p };
        if p == base {
            r.total_kb = kb;
            continue;
        }
        let rel = if base == "/" { p.strip_prefix('/') } else { p.strip_prefix(base).and_then(|x| x.strip_prefix('/')) };
        match rel {
            Some(name) if !name.is_empty() && !name.contains('/') => {
                r.entries.push(DuEntry { name: name.to_string(), path: p.to_string(), kb })
            }
            _ => {}
        }
    }
    r.entries.sort_by(|a, b| b.kb.cmp(&a.kb).then_with(|| a.name.cmp(&b.name)));
    r
}

// ------------------------------------------------------------------- updates

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingUpdate {
    pub name: String,
    pub current: Option<String>,
    pub available: String,
    pub origin: Option<String>,
    pub security: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatesInfo {
    /// apt, dnf, yum, apk, pacman; None when no known package manager.
    pub manager: Option<String>,
    pub updates: Vec<PendingUpdate>,
    /// Security updates when the manager tells us (apt origins), else None.
    pub security: Option<u32>,
    pub reboot_required: bool,
    pub reboot_packages: Vec<String>,
    /// Age of the package lists in seconds, when known (apt).
    pub lists_age_secs: Option<i64>,
    pub message: Option<String>,
}

/// Read-only and as the login user: no `apt update` here (that needs root and
/// the network; the UI has a separate "Refresh package lists").
pub const UPDATES_CHECK: &str = "export LC_ALL=C; \
    if command -v apt >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then echo '#nt-mgr apt'; apt list --upgradable 2>/dev/null; \
    elif command -v dnf >/dev/null 2>&1; then echo '#nt-mgr dnf'; dnf -q -C check-update 2>/dev/null; [ $? = 1 ] && dnf -q check-update 2>/dev/null; \
    elif command -v yum >/dev/null 2>&1; then echo '#nt-mgr yum'; yum -q -C check-update 2>/dev/null; [ $? = 1 ] && yum -q check-update 2>/dev/null; \
    elif command -v apk >/dev/null 2>&1; then echo '#nt-mgr apk'; apk version -l '<' 2>/dev/null; \
    elif command -v pacman >/dev/null 2>&1; then echo '#nt-mgr pacman'; pacman -Qu 2>/dev/null; \
    else echo '#nt-mgr none'; fi; \
    echo '#nt-reboot'; if [ -f /var/run/reboot-required ]; then echo yes; cat /var/run/reboot-required.pkgs 2>/dev/null; fi; \
    echo '#nt-age'; for f in /var/lib/apt/periodic/update-success-stamp /var/lib/apt/lists/partial /var/cache/apt/pkgcache.bin; do \
      [ -e \"$f\" ] && { stat -c %Y \"$f\" 2>/dev/null; break; }; done; date +%s; exit 0";

/// `openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]`
fn parse_apt_line(l: &str) -> Option<PendingUpdate> {
    let (name, rest) = l.split_once('/')?;
    let mut it = rest.split_whitespace();
    let origin = it.next()?.to_string();
    let available = it.next()?.to_string();
    let current = l.split_once("[upgradable from: ").and_then(|(_, c)| c.strip_suffix(']')).map(str::to_string);
    let security = origin.split(',').any(|o| o.ends_with("-security") || o.contains("security"));
    Some(PendingUpdate { name: name.to_string(), current, available, origin: Some(origin), security })
}

/// `bash.x86_64   5.2.26-3.fc40   updates`
fn parse_dnf_line(l: &str) -> Option<PendingUpdate> {
    let f: Vec<&str> = l.split_whitespace().collect();
    if f.len() != 3 || !f[0].contains('.') || l.starts_with(' ') {
        return None;
    }
    Some(PendingUpdate { name: f[0].to_string(), current: None, available: f[1].to_string(), origin: Some(f[2].to_string()), security: false })
}

/// `busybox-1.36.1-r15   < 1.36.1-r19`
fn parse_apk_line(l: &str) -> Option<PendingUpdate> {
    let (pkg, avail) = l.split_once('<')?;
    let pkg = pkg.trim();
    // name-version-rN: the version starts at the first "-<digit>".
    let b = pkg.as_bytes();
    let cut = (0..b.len().saturating_sub(1)).find(|&i| b[i] == b'-' && b[i + 1].is_ascii_digit())?;
    Some(PendingUpdate {
        name: pkg[..cut].to_string(),
        current: Some(pkg[cut + 1..].to_string()),
        available: avail.trim().to_string(),
        origin: None,
        security: false,
    })
}

/// `linux 6.9.1.arch1-1 -> 6.9.3.arch1-1`
fn parse_pacman_line(l: &str) -> Option<PendingUpdate> {
    let f: Vec<&str> = l.split_whitespace().collect();
    if f.len() < 4 || f[2] != "->" {
        return None;
    }
    Some(PendingUpdate { name: f[0].into(), current: Some(f[1].into()), available: f[3].into(), origin: None, security: false })
}

pub fn parse_updates(out: &str) -> UpdatesInfo {
    let mut info = UpdatesInfo::default();
    let mut section = "";
    let mut age: Vec<i64> = Vec::new();
    for line in out.lines() {
        if let Some(m) = line.strip_prefix("#nt-mgr ") {
            section = "pkgs";
            info.manager = Some(m.trim().to_string()).filter(|m| m != "none");
            continue;
        }
        match line {
            "#nt-reboot" => { section = "reboot"; continue; }
            "#nt-age" => { section = "age"; continue; }
            _ => {}
        }
        match section {
            "pkgs" => {
                let p = match info.manager.as_deref() {
                    Some("apt") => parse_apt_line(line),
                    Some("dnf") | Some("yum") => {
                        // Stop at "Obsoleting Packages": those lines are not upgrades.
                        if line.starts_with("Obsoleting") { section = "skip"; }
                        parse_dnf_line(line)
                    }
                    Some("apk") => parse_apk_line(line),
                    Some("pacman") => parse_pacman_line(line),
                    _ => None,
                };
                info.updates.extend(p);
            }
            "reboot" if line == "yes" => info.reboot_required = true,
            "reboot" if !line.trim().is_empty() => {
                if !info.reboot_packages.iter().any(|p| p == line.trim()) {
                    info.reboot_packages.push(line.trim().to_string());
                }
            }
            "age" => age.extend(line.trim().parse::<i64>().ok()),
            _ => {}
        }
    }
    if info.manager.as_deref() == Some("apt") {
        info.security = Some(info.updates.iter().filter(|u| u.security).count() as u32);
        if age.len() == 2 {
            info.lists_age_secs = Some((age[1] - age[0]).max(0));
        }
    }
    if info.manager.is_none() {
        info.message = Some("no supported package manager found (apt, dnf, yum, apk, pacman)".into());
    }
    info.updates.sort_by(|a, b| b.security.cmp(&a.security).then_with(|| a.name.cmp(&b.name)));
    info
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateTask {
    /// apt-get update / dnf makecache / apk update.
    Refresh,
    /// Install all pending updates.
    Apply,
}

/// Root command for `task` with `manager`, output merged into stdout for the log box.
pub fn update_script(manager: &str, task: UpdateTask) -> Option<&'static str> {
    use UpdateTask::*;
    Some(match (manager, task) {
        ("apt", Refresh) => "export LC_ALL=C DEBIAN_FRONTEND=noninteractive; apt-get update 2>&1",
        ("apt", Apply) => {
            "export LC_ALL=C DEBIAN_FRONTEND=noninteractive; apt-get -y -o Dpkg::Options::=--force-confdef \
             -o Dpkg::Options::=--force-confold upgrade 2>&1"
        }
        ("dnf", Refresh) => "dnf -y makecache 2>&1",
        ("dnf", Apply) => "dnf -y upgrade 2>&1",
        ("yum", Refresh) => "yum -y makecache 2>&1",
        ("yum", Apply) => "yum -y update 2>&1",
        ("apk", Refresh) => "apk update 2>&1",
        ("apk", Apply) => "apk upgrade 2>&1",
        // Refreshing the sync db alone (-Sy) invites partial upgrades: only the full -Syu.
        ("pacman", Apply) => "pacman -Syu --noconfirm 2>&1",
        _ => return None,
    })
}

pub const UPDATE_TIMEOUT: Duration = Duration::from_secs(3600);

// ------------------------------------------------------------------ firewall

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirewallInfo {
    /// ufw, firewalld, nftables, iptables; None when none was found.
    pub tool: Option<String>,
    pub active: Option<bool>,
    pub rules: Option<u32>,
    /// Raw status text (capped), for the details box.
    pub details: String,
}

pub const FIREWALL_SCRIPT: &str = "export LC_ALL=C; PATH=\"$PATH:/usr/sbin:/sbin\"; \
    if command -v ufw >/dev/null 2>&1; then echo '#nt-fw ufw'; ufw status verbose 2>&1; \
    elif command -v firewall-cmd >/dev/null 2>&1; then echo '#nt-fw firewalld'; firewall-cmd --state 2>&1; firewall-cmd --list-all 2>&1; \
    elif command -v nft >/dev/null 2>&1; then echo '#nt-fw nftables'; nft list ruleset 2>&1; \
    elif command -v iptables >/dev/null 2>&1; then echo '#nt-fw iptables'; iptables -S 2>&1; \
    else echo '#nt-fw none'; fi; exit 0";

pub fn parse_firewall(out: &str) -> FirewallInfo {
    let mut info = FirewallInfo::default();
    let Some((head, body)) = out.split_once('\n').or(Some((out, ""))) else { return info };
    let tool = head.strip_prefix("#nt-fw ").unwrap_or("none").trim();
    info.tool = Some(tool.to_string()).filter(|t| t != "none");
    info.details = body.chars().take(64 * 1024).collect();
    match tool {
        "ufw" => {
            info.active = if body.contains("Status: active") { Some(true) } else if body.contains("Status: inactive") { Some(false) } else { None };
            // Rule lines follow the "To  Action  From" header and its dashes.
            let rules = body.lines().skip_while(|l| !l.starts_with("--")).skip(1).filter(|l| !l.trim().is_empty()).count();
            info.rules = Some(rules as u32);
        }
        "firewalld" => {
            let first = body.lines().next().unwrap_or("").trim();
            info.active = match first { "running" => Some(true), "not running" => Some(false), _ => None };
        }
        "nftables" => {
            let n = body
                .lines()
                .map(str::trim)
                .filter(|l| {
                    !l.is_empty()
                        && !l.ends_with('{')
                        && *l != "}"
                        && !l.starts_with("type ")
                        && !l.starts_with("policy ")
                        && !l.starts_with('#')
                        && !l.starts_with("elements")
                })
                .count();
            info.rules = Some(n as u32);
            info.active = Some(n > 0);
        }
        "iptables" => {
            let n = body.lines().filter(|l| l.starts_with("-A ")).count();
            let restrictive = body.lines().any(|l| l.starts_with("-P ") && (l.ends_with("DROP") || l.ends_with("REJECT")));
            info.rules = Some(n as u32);
            info.active = Some(n > 0 || restrictive);
        }
        _ => {}
    }
    info
}

// ------------------------------------------------------------------- remote

impl SshSession {
    /// `systemctl <action> -- <unit>` as root, then the unit's state. One exec.
    pub async fn service_action(&self, unit: &str, action: ServiceAction) -> SudoResult<ServiceActionResult> {
        let unit = normalize_unit(unit).ok_or_else(|| other(format!("invalid unit name {unit:?}")))?;
        let o = self.exec_as(&service_script(&unit, action), ExecOpts { timeout: Duration::from_secs(100), ..Default::default() }).await?;
        if o.timed_out {
            return Err(other(format!("systemctl {} {unit} did not finish within 100 s", action.verb())));
        }
        Ok(parse_service_output(&o))
    }

    /// Folder sizes one level below `path` (same filesystem), idle priority, time-limited.
    pub async fn disk_usage(&self, path: &str, sudo: bool) -> SudoResult<DuResult> {
        if !valid_path(path) {
            return Err(other(format!("invalid path {path:?}")));
        }
        let o = self
            .exec_as(&du_script(path), ExecOpts { sudo, timeout: Duration::from_secs(DU_TIMEOUT_SECS + 10), ..Default::default() })
            .await?;
        let mut r = parse_du(path, &o.stdout);
        // One "du: cannot read directory '…': Permission denied" line per folder.
        r.unreadable = o.stderr.lines().filter(|l| l.starts_with("du:")).count() as u32;
        r.sudo = sudo;
        r.timed_out = o.timed_out || o.code == Some(124);
        if r.total_kb == 0 && r.entries.is_empty() && !r.timed_out {
            let e = o.stderr.trim();
            return Err(other(if e.is_empty() { format!("du could not read {path}") } else { e.to_string() }));
        }
        Ok(r)
    }

    /// Pending updates (read-only, as the login user) + reboot-required flag.
    pub async fn updates_check(&self) -> SudoResult<UpdatesInfo> {
        let o = self.exec_as(UPDATES_CHECK, ExecOpts { sudo: false, timeout: Duration::from_secs(120), ..Default::default() }).await?;
        if o.timed_out {
            return Err(other("checking for updates took longer than 2 minutes"));
        }
        Ok(parse_updates(&o.stdout))
    }

    /// Refresh lists / apply updates as root, streaming output to `on_output`.
    pub async fn updates_run(
        &self,
        manager: &str,
        task: UpdateTask,
        on_output: &mut (dyn FnMut(&[u8]) + Send),
    ) -> SudoResult<SudoOutput> {
        let script = update_script(manager, task)
            .ok_or_else(|| other(format!("not supported for {manager}{}", if manager == "pacman" { " (use Apply: pacman -Syu)" } else { "" })))?;
        self.exec_as(script, ExecOpts { sudo: true, stdin: None, timeout: UPDATE_TIMEOUT, on_output: Some(on_output) }).await
    }

    /// Firewall status (read-only, as root because ufw/nft/iptables need it).
    pub async fn firewall_status(&self) -> SudoResult<FirewallInfo> {
        let o = self.exec_as(FIREWALL_SCRIPT, ExecOpts { timeout: Duration::from_secs(30), ..Default::default() }).await?;
        Ok(parse_firewall(&o.stdout))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unit_names() {
        assert_eq!(normalize_unit("nginx").as_deref(), Some("nginx.service"));
        assert_eq!(normalize_unit("ssh.service").as_deref(), Some("ssh.service"));
        assert_eq!(normalize_unit("getty@tty1.service").as_deref(), Some("getty@tty1.service"));
        assert_eq!(normalize_unit("apt-daily.timer").as_deref(), Some("apt-daily.timer"));
        for bad in ["", "-x", "a b", "x;id", "x$(id)", "x`id`", "a'b", "../x", "x.conf", ".service", "a\\x2d.service", "a\nb"] {
            assert_eq!(normalize_unit(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn service_script_quotes_unit() {
        let s = service_script("nginx.service", ServiceAction::Restart);
        assert!(s.contains("systemctl restart -- 'nginx.service' 2>&1"), "{s}");
        assert!(s.contains("is-enabled -- 'nginx.service'"));
    }

    #[test]
    fn service_output() {
        let o = SudoOutput { code: Some(0), stdout: "#nt-state\nactive\nenabled\n".into(), ..Default::default() };
        let r = parse_service_output(&o);
        assert!(r.ok);
        assert_eq!((r.active.as_str(), r.enabled.as_str(), r.message.as_str()), ("active", "enabled", ""));
        let o = SudoOutput { code: Some(5), stdout: "Failed to start x.service: Unit x.service not found.\n#nt-state\ninactive\n".into(), ..Default::default() };
        let r = parse_service_output(&o);
        assert!(!r.ok);
        assert!(r.message.starts_with("Failed to start"));
        assert_eq!(r.enabled, "");
    }

    #[test]
    fn du_parse() {
        let out = "12\t/var/log/apt\n4\t/var/log/private\n900\t/var/log/journal\n1000\t/var/log\n";
        let r = parse_du("/var/log/", out);
        assert_eq!(r.path, "/var/log");
        assert_eq!(r.total_kb, 1000);
        assert_eq!(r.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["journal", "apt", "private"]);
        let r = parse_du("/", "5\t/boot\n7\t/usr\n20\t/\n");
        assert_eq!(r.total_kb, 20);
        assert_eq!(r.entries[0].path, "/usr");
        assert_eq!(r.entries[1].name, "boot");
        // A sibling with the same prefix is not a child.
        let r = parse_du("/srv/a", "3\t/srv/ab\n4\t/srv/a/x\n9\t/srv/a\n");
        assert_eq!(r.entries.len(), 1);
    }

    #[test]
    fn du_script_quotes_path() {
        let s = du_script("/tmp/it's $(id)");
        assert!(s.starts_with(r"p='/tmp/it'\''s $(id)';"), "{s}");
        assert!(s.contains("du -x -d1 -k -- \"$p\""));
        assert!(valid_path("/a b"));
        assert!(!valid_path("rel"));
        assert!(!valid_path("/a\nb"));
    }

    #[test]
    fn updates_apt() {
        let out = "#nt-mgr apt\nListing...\n\
            openssl/noble-updates,noble-security 3.0.13-0ubuntu3.5 amd64 [upgradable from: 3.0.13-0ubuntu3.4]\n\
            curl/noble-updates 8.5.0-2ubuntu10.6 amd64 [upgradable from: 8.5.0-2ubuntu10.5]\n\
            #nt-reboot\nyes\nlinux-image-6.8.0-50-generic\n#nt-age\n1000\n4600\n";
        let i = parse_updates(out);
        assert_eq!(i.manager.as_deref(), Some("apt"));
        assert_eq!(i.updates.len(), 2);
        assert_eq!(i.security, Some(1));
        assert_eq!(i.updates[0].name, "openssl");
        assert!(i.updates[0].security);
        assert_eq!(i.updates[1].current.as_deref(), Some("8.5.0-2ubuntu10.5"));
        assert!(i.reboot_required);
        assert_eq!(i.reboot_packages, ["linux-image-6.8.0-50-generic"]);
        assert_eq!(i.lists_age_secs, Some(3600));
    }

    #[test]
    fn updates_others() {
        let i = parse_updates("#nt-mgr dnf\n\nbash.x86_64   5.2.26-3.fc40   updates\nObsoleting Packages\ngrub2.noarch  1:2.06-1  updates\n    grub2-tools.x86_64 1 @x\n#nt-reboot\n#nt-age\n5\n");
        assert_eq!(i.updates.len(), 1);
        assert_eq!(i.security, None);
        assert_eq!(i.lists_age_secs, None);
        let i = parse_updates("#nt-mgr apk\nInstalled:                                Available:\nbusybox-1.36.1-r15   < 1.36.1-r19\n#nt-reboot\n#nt-age\n");
        assert_eq!(i.updates[0].name, "busybox");
        assert_eq!(i.updates[0].current.as_deref(), Some("1.36.1-r15"));
        assert_eq!(i.updates[0].available, "1.36.1-r19");
        let i = parse_updates("#nt-mgr pacman\nlinux 6.9.1.arch1-1 -> 6.9.3.arch1-1\n#nt-reboot\n#nt-age\n");
        assert_eq!(i.updates[0].available, "6.9.3.arch1-1");
        let i = parse_updates("#nt-mgr none\n#nt-reboot\n#nt-age\n");
        assert!(i.manager.is_none() && i.message.is_some());
        assert!(update_script("pacman", UpdateTask::Refresh).is_none());
        assert!(update_script("apt", UpdateTask::Apply).unwrap().contains("upgrade"));
    }

    #[test]
    fn firewall() {
        let f = parse_firewall("#nt-fw ufw\nStatus: active\nLogging: on (low)\n\nTo                         Action      From\n--                         ------      ----\n22/tcp                     ALLOW IN    Anywhere\n80/tcp                     ALLOW IN    Anywhere\n\n");
        assert_eq!((f.tool.as_deref(), f.active, f.rules), (Some("ufw"), Some(true), Some(2)));
        let f = parse_firewall("#nt-fw ufw\nStatus: inactive\n");
        assert_eq!((f.active, f.rules), (Some(false), Some(0)));
        let f = parse_firewall("#nt-fw firewalld\nnot running\n");
        assert_eq!(f.active, Some(false));
        let f = parse_firewall("#nt-fw nftables\ntable inet filter {\n\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n\t\tct state established accept\n\t\ttcp dport 22 accept\n\t}\n}\n");
        assert_eq!((f.rules, f.active), (Some(2), Some(true)));
        let f = parse_firewall("#nt-fw iptables\n-P INPUT ACCEPT\n-P FORWARD ACCEPT\n-P OUTPUT ACCEPT\n");
        assert_eq!((f.rules, f.active), (Some(0), Some(false)));
        let f = parse_firewall("#nt-fw none\n");
        assert!(f.tool.is_none());
    }
}
