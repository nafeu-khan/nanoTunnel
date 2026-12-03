//! Persistent shells: a terminal tab that runs inside a tmux session (GNU
//! screen as fallback) on the server, so closing the tab, disconnecting or
//! quitting the app only detaches the client and the work keeps running.
//!
//! When nanoTunnel's own session keeper is installed (`~/.nanotunnel/bin/nt-keeper`,
//! see nthome.rs) it is preferred: no tmux/screen needed. Otherwise only the
//! user's own tmux/screen is used, with no change to ~/.tmux.conf, ~/.screenrc
//! or tmux global options; if neither exists the attach script prints a clear
//! message and exits 127.

use serde::Serialize;

use crate::sysinfo::sh_quote;
use crate::{Error, Result, SshSession};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct PersistInfo {
    /// "nanotunnel" (nt-keeper), "tmux", "screen", or None when none is available.
    pub tool: Option<String>,
    pub sessions: Vec<PersistSession>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PersistSession {
    pub name: String,
    /// Number of attached clients (screen: 0 or 1).
    pub attached: u32,
    /// tmux only.
    pub windows: Option<u32>,
    /// Unix seconds, tmux and nt-keeper.
    pub created: Option<i64>,
    /// Unix seconds of the last activity, tmux and nt-keeper.
    pub activity: Option<i64>,
}

const NO_TOOL_MSG: &str = "nanoTunnel: persistent shells need tmux or screen on this server \
(nanoTunnel never installs software). Install one, e.g. sudo apt install tmux";

/// 1..=48 chars of `[A-Za-z0-9_.-]`, not starting with '-' or '.'.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 48
        && !name.starts_with(['-', '.'])
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// tmux turns '.' (and ':') in session names into '_' (older versions refuse
/// them), so a valid name with a dot is addressed by its tmux spelling.
fn tmux_name(name: &str) -> String {
    name.replace('.', "_")
}

/// `=NAME` is tmux's exact-match target (no prefix or pattern matching).
fn tmux_target(name: &str) -> String {
    sh_quote(&format!("={}", tmux_name(name)))
}

/// `set-option -t` takes a *pane* target, where a bare `=NAME` is looked up as
/// a window and fails; `=NAME:` is session NAME (exactly), current window.
fn tmux_option_target(name: &str) -> String {
    sh_quote(&format!("={}:", tmux_name(name)))
}

/// Sets `$id` to `PID.NAME` of the live screen session named exactly NAME
/// (empty if none). screen's own `-x NAME` / `-S NAME` match prefixes, so the
/// pid-qualified id is what makes it exact.
fn screen_find(name: &str) -> String {
    format!(
        "id=$(screen -ls 2>/dev/null | while read -r f rest; do \
         case \"$f\" in [0-9]*.?*) ;; *) continue ;; esac; \
         [ \"${{f#*.}}\" = {q} ] || continue; \
         case \"$rest\" in *[Dd]ead*) continue ;; esac; \
         echo \"$f\"; break; done)",
        q = sh_quote(name)
    )
}

/// Runs a POSIX script through `sh -c`, so the user's login shell (fish,
/// csh, ...) does not matter.
fn sh(script: &str) -> String {
    format!("sh -c {}", sh_quote(script))
}

/// nt-keeper accepts `[A-Za-z0-9_-]{1,48}` (no dots).
pub fn valid_keeper_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 48 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A valid name in nt-keeper's spelling ('.' becomes '_', as with tmux).
fn keeper_name(name: &str) -> String {
    name.replace('.', "_")
}

/// Shell fragment: `$k` = nanoTunnel's keeper binary.
const KEEPER: &str = "k=\"$HOME/.nanotunnel/bin/nt-keeper\"";
/// The styled-shell launcher (nthome.rs).
const START_SH: &str = "$HOME/.nanotunnel/shell/start.sh";

fn attach_script(name: &str, cols: u32, rows: u32) -> String {
    attach_script_ex(name, cols, rows, false)
}

/// `styled`: new sessions run the styled shell (`start.sh`) when it is installed.
fn attach_script_ex(name: &str, cols: u32, rows: u32, styled: bool) -> String {
    let cols = cols.clamp(2, 10_000);
    let rows = rows.clamp(2, 10_000);
    let t = tmux_target(name);
    let kn = sh_quote(&keeper_name(name));
    // Optional command for a NEW session (existing sessions keep their shell).
    let (keeper_cmd, tmux_cmd, screen_cmd) = if styled {
        (
            format!("if [ -r \"{START_SH}\" ]; then exec \"$k\" attach {kn} --cols {cols} --rows {rows} -- sh \"{START_SH}\"; fi\n  "),
            format!("$( [ -r \"{START_SH}\" ] && echo \"sh {START_SH}\" )"),
            " $( [ -r \"$s\" ] && echo sh \"$s\" )".to_string(),
        )
    } else {
        (String::new(), String::new(), String::new())
    };
    let tmux_new = if styled {
        format!("tmux new-session -d -s {tn} -x {cols} -y {rows} {tmux_cmd}", tn = sh_quote(&tmux_name(name)))
    } else {
        format!("tmux new-session -d -s {tn} -x {cols} -y {rows}", tn = sh_quote(&tmux_name(name)))
    };
    let screen_new = if styled { format!("s=\"{START_SH}\"; exec screen -S {}{screen_cmd}", sh_quote(name)) } else { format!("exec screen -S {}", sh_quote(name)) };
    format!(
        "unset TMUX STY\n\
         {KEEPER}\n\
         if [ -x \"$k\" ]; then\n\
         \x20 {keeper_cmd}exec \"$k\" attach {kn} --cols {cols} --rows {rows}\n\
         fi\n\
         if command -v tmux >/dev/null 2>&1; then\n\
         \x20 tmux has-session -t {t} 2>/dev/null || {tmux_new}\n\
         \x20 tmux set-option -t {ot} mouse on >/dev/null 2>&1\n\
         \x20 exec tmux attach-session -t {t}\n\
         elif command -v screen >/dev/null 2>&1; then\n\
         \x20 {find}\n\
         \x20 if [ -n \"$id\" ]; then exec screen -x \"$id\"; fi\n\
         \x20 {screen_new}\n\
         else\n\
         \x20 echo {msg} >&2\n\
         \x20 exit 127\n\
         fi\n",
        ot = tmux_option_target(name),
        find = screen_find(name),
        msg = sh_quote(NO_TOOL_MSG),
    )
}

/// The command to run as the PTY's exec request: attaches to session `name`
/// (creating it detached at `cols`x`rows` first if needed) with tmux, else
/// screen, else prints why it cannot and exits 127. `name` must pass
/// [`valid_name`]; it is shell-quoted regardless.
pub fn attach_command(name: &str, cols: u32, rows: u32) -> String {
    sh(&attach_script(name, cols, rows))
}

/// Like [`attach_command`]; with `styled`, a newly created session runs the
/// styled shell (`~/.nanotunnel/shell/start.sh`) when it is installed.
/// nt-keeper (if installed) is tried first, then tmux, then screen, all in
/// the same single `sh -c` (no extra exec).
pub fn attach_command_ex(name: &str, cols: u32, rows: u32, styled: bool) -> String {
    sh(&attach_script_ex(name, cols, rows, styled))
}

const LIST_SCRIPT: &str = "k=\"$HOME/.nanotunnel/bin/nt-keeper\"\n\
if [ -x \"$k\" ]; then\n\
  echo 'tool nanotunnel'\n\
  \"$k\" list 2>/dev/null\n\
elif command -v tmux >/dev/null 2>&1; then\n\
  echo 'tool tmux'\n\
  tmux list-sessions -F 's\t#{session_attached}\t#{session_windows}\t#{session_created}\t#{session_activity}\t#{session_name}' 2>/dev/null\n\
elif command -v screen >/dev/null 2>&1; then\n\
  echo 'tool screen'\n\
  screen -ls 2>/dev/null\n\
else\n\
  echo 'tool none'\n\
fi\n\
exit 0\n";

/// One exec: which tool the server has and all its sessions (not only ones
/// this app created). Sorted by last activity (newest first), then name.
pub async fn list(session: &SshSession) -> Result<PersistInfo> {
    let (_, out) = session.exec_capture(&sh(LIST_SCRIPT)).await?;
    Ok(parse_list(&String::from_utf8_lossy(&out)))
}

/// Ends session `name` and everything running in it.
pub async fn kill(session: &SshSession, name: &str) -> Result<()> {
    if !valid_name(name) {
        return Err(other("invalid session name"));
    }
    let script = format!(
        "{KEEPER}\n\
         if [ -x \"$k\" ]; then\n\
         \x20 \"$k\" kill {kn} 2>/dev/null || exit 3\n\
         elif command -v tmux >/dev/null 2>&1; then\n\
         \x20 tmux kill-session -t {t} 2>/dev/null || exit 3\n\
         elif command -v screen >/dev/null 2>&1; then\n\
         \x20 {find}\n\
         \x20 [ -n \"$id\" ] || exit 3\n\
         \x20 screen -S \"$id\" -X quit || exit 4\n\
         else\n\
         \x20 exit 127\n\
         fi\n\
         exit 0\n",
        t = tmux_target(name),
        kn = sh_quote(&keeper_name(name)),
        find = screen_find(name),
    );
    let (code, _) = session.exec_capture(&sh(&script)).await?;
    match code {
        Some(0) => Ok(()),
        Some(3) => Err(other(format!("no persistent session named {name}"))),
        Some(127) => Err(other("neither tmux nor screen is installed on this server")),
        c => Err(other(format!(
            "could not end session {name} (exit {})",
            c.map_or("unknown".into(), |c| c.to_string())
        ))),
    }
}

fn other(msg: impl Into<String>) -> Error {
    Error::Io(std::io::Error::other(msg.into()))
}

/// Parses the output of [`LIST_SCRIPT`].
pub fn parse_list(out: &str) -> PersistInfo {
    let tool = out.lines().find_map(|l| l.trim().strip_prefix("tool ")).map(str::to_string);
    let (tool, mut sessions) = match tool.as_deref() {
        Some("nanotunnel") => {
            let json = out.lines().skip_while(|l| l.trim() != "tool nanotunnel").skip(1).collect::<Vec<_>>().join("\n");
            (tool, parse_keeper_list(&json))
        }
        Some("tmux") => (tool, parse_tmux(out)),
        Some("screen") => (tool, parse_screen_ls(out)),
        _ => (None, Vec::new()),
    };
    sessions.sort_by(|a, b| match (a.activity, b.activity) {
        (Some(x), Some(y)) => y.cmp(&x).then_with(|| a.name.cmp(&b.name)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.name.cmp(&b.name),
    });
    PersistInfo { tool, sessions }
}

/// `nt-keeper list`: a JSON array of `{"name","pid","clients","created","activity","cmd"}`.
/// Anything unreadable counts as no sessions.
pub fn parse_keeper_list(json: &str) -> Vec<PersistSession> {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(json.trim()) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|v| {
            let name = v.get("name")?.as_str()?.to_string();
            if name.is_empty() {
                return None;
            }
            Some(PersistSession {
                name,
                attached: v.get("clients").and_then(|c| c.as_u64()).unwrap_or(0) as u32,
                windows: None,
                created: v.get("created").and_then(|c| c.as_i64()),
                activity: v.get("activity").and_then(|c| c.as_i64()),
            })
        })
        .collect()
}

/// Lines `s\tATTACHED\tWINDOWS\tCREATED\tACTIVITY\tNAME` (name last, so any
/// character in it survives). Empty output ("no server running") = no sessions.
pub fn parse_tmux(out: &str) -> Vec<PersistSession> {
    out.lines()
        .filter_map(|l| {
            let rest = l.strip_prefix("s\t")?;
            let f: Vec<&str> = rest.splitn(5, '\t').collect();
            if f.len() != 5 || f[4].is_empty() {
                return None;
            }
            Some(PersistSession {
                name: f[4].to_string(),
                attached: f[0].trim().parse().unwrap_or(0),
                windows: f[1].trim().parse().ok(),
                created: f[2].trim().parse().ok(),
                activity: f[3].trim().parse().ok(),
            })
        })
        .collect()
}

/// `screen -ls`: session lines look like
/// `\t12345.name\t(11/30/2026 10:00:00 AM)\t(Detached)`; the date is optional
/// and locale-formatted, so it is not used. Dead sessions are skipped.
pub fn parse_screen_ls(out: &str) -> Vec<PersistSession> {
    out.lines()
        .filter_map(|l| {
            let first = l.split_whitespace().next()?;
            let (pid, name) = first.split_once('.')?;
            if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) || name.is_empty() {
                return None;
            }
            let status = l.rsplit_once('(').map(|(_, s)| s.trim_end().trim_end_matches(')').to_ascii_lowercase())?;
            if status.contains("dead") {
                return None;
            }
            let attached = u32::from(status.ends_with("attached") && !status.ends_with("detached"));
            Some(PersistSession { name: name.to_string(), attached, windows: None, created: None, activity: None })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for ok in ["nt-1", "a", "work.db", "A_b-9", &"x".repeat(48)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "-x", ".x", "a b", "a:b", "x'y", "a;b", "a$b", "é", &"x".repeat(49), "a/b"] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn tmux_output() {
        let out = "tool tmux\n\
                   s\t1\t3\t1764500000\t1764503000\tnt-1\n\
                   s\t0\t1\t1764400000\t1764509000\tnt-10\n\
                   s\t2\t2\t1764300000\t\tweird name: x\n";
        let info = parse_list(out);
        assert_eq!(info.tool.as_deref(), Some("tmux"));
        let names: Vec<_> = info.sessions.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["nt-10", "nt-1", "weird name: x"]);
        assert_eq!(
            info.sessions[1],
            PersistSession { name: "nt-1".into(), attached: 1, windows: Some(3), created: Some(1764500000), activity: Some(1764503000) }
        );
        assert_eq!(info.sessions[2].activity, None);
        assert_eq!(info.sessions[2].attached, 2);
    }

    #[test]
    fn tmux_no_server() {
        let info = parse_list("tool tmux\n");
        assert_eq!(info, PersistInfo { tool: Some("tmux".into()), sessions: vec![] });
    }

    #[test]
    fn no_tool() {
        assert_eq!(parse_list("tool none\n"), PersistInfo { tool: None, sessions: vec![] });
        assert_eq!(parse_list(""), PersistInfo { tool: None, sessions: vec![] });
    }

    #[test]
    fn screen_output() {
        let out = "tool screen\n\
                   There are screens on:\n\
                   \t4242.nt-1\t(11/30/2026 10:00:00 AM)\t(Detached)\n\
                   \t4243.nt-10\t(Attached)\n\
                   \t4244.pts-0.host.example\t(11/30/2026 09:00:00 AM)\t(Multi, attached)\n\
                   \t4245.gone\t(Dead ???)\n\
                   \t4246.old\t(Remote or dead)\n\
                   \t4247.mx\t(Multi, detached)\n\
                   6 Sockets in /run/screen/S-dev.\n";
        let info = parse_list(out);
        assert_eq!(info.tool.as_deref(), Some("screen"));
        let got: Vec<_> = info.sessions.iter().map(|s| (s.name.as_str(), s.attached)).collect();
        assert_eq!(got, [("mx", 0), ("nt-1", 0), ("nt-10", 1), ("pts-0.host.example", 1)]);
        assert!(info.sessions.iter().all(|s| s.windows.is_none() && s.created.is_none() && s.activity.is_none()));
    }

    #[test]
    fn screen_none() {
        let out = "tool screen\nNo Sockets found in /run/screen/S-dev.\n\n";
        assert_eq!(parse_list(out), PersistInfo { tool: Some("screen".into()), sessions: vec![] });
        let one = "There is a screen on:\n\t77.solo\t(Detached)\n1 Socket in /run/screen/S-dev.\n";
        assert_eq!(parse_screen_ls(one).len(), 1);
    }

    /// Every occurrence of the name is inside single quotes.
    fn assert_quoted(script: &str, name: &str) {
        let stripped = script
            .replace(&format!("'={}'", tmux_name(name)), "")
            .replace(&format!("'={}:'", tmux_name(name)), "")
            .replace(&format!("'{}'", tmux_name(name)), "")
            .replace(&format!("'{name}'"), "");
        assert!(!stripped.contains(name), "unquoted name in:\n{script}");
    }

    #[test]
    fn attach_script_quotes_and_tools() {
        for name in ["nt-probe", "work.db"] {
            let s = attach_script(name, 120, 40);
            assert_quoted(&s, name);
            let tn = tmux_name(name);
            assert!(s.contains(&format!("tmux has-session -t '={tn}'")));
            assert!(s.contains(&format!("tmux new-session -d -s '{tn}' -x 120 -y 40")));
            assert!(s.contains(&format!("tmux set-option -t '={tn}:' mouse on")));
            assert!(s.contains(&format!("exec tmux attach-session -t '={tn}'")));
            assert!(!s.contains("set-option -g") && !s.contains(".tmux.conf"));
            assert!(s.contains("screen -ls"));
            assert!(s.contains("exec screen -x \"$id\""));
            assert!(s.contains(&format!("exec screen -S '{name}'")));
            assert!(s.contains("exit 127"));
            assert!(s.contains("never installs software"));
        }
        let cmd = attach_command("nt-1", 80, 24);
        assert!(cmd.starts_with("sh -c '"));
    }

    #[test]
    fn keeper_output() {
        let out = "tool nanotunnel\n[{\"name\":\"nt-1\",\"pid\":42,\"clients\":1,\"created\":1764500000,\"activity\":1764503000,\"cmd\":\"-bash\"},\
                   {\"name\":\"nt-2\",\"pid\":43,\"clients\":0,\"created\":1764500001,\"activity\":1764509000,\"cmd\":\"sh\"}]\n";
        let info = parse_list(out);
        assert_eq!(info.tool.as_deref(), Some("nanotunnel"));
        assert_eq!(
            info.sessions,
            vec![
                PersistSession { name: "nt-2".into(), attached: 0, windows: None, created: Some(1764500001), activity: Some(1764509000) },
                PersistSession { name: "nt-1".into(), attached: 1, windows: None, created: Some(1764500000), activity: Some(1764503000) },
            ]
        );
        assert_eq!(parse_list("tool nanotunnel\n[]\n").sessions, vec![]);
        assert_eq!(parse_list("tool nanotunnel\n").sessions, vec![]);
        assert!(parse_keeper_list("garbage").is_empty());
        assert!(valid_keeper_name("nt-1") && !valid_keeper_name("a.b") && !valid_keeper_name("x'y"));
    }

    #[test]
    fn keeper_first_and_styled() {
        let s = attach_script_ex("work.db", 100, 30, true);
        assert_quoted(&s, "work.db");
        let k = s.find("\"$k\" attach 'work_db' --cols 100 --rows 30 -- sh \"$HOME/.nanotunnel/shell/start.sh\"").expect("styled keeper attach");
        assert!(k < s.find("command -v tmux").unwrap(), "keeper before tmux");
        assert!(s.contains("exec \"$k\" attach 'work_db' --cols 100 --rows 30\n"), "plain keeper fallback");
        assert!(s.contains("tmux new-session -d -s 'work_db' -x 100 -y 30 $( [ -r"));
        let plain = attach_script("nt-1", 80, 24);
        assert!(!plain.contains("start.sh") && plain.contains("exec \"$k\" attach 'nt-1' --cols 80 --rows 24\n"));
        for st in [true, false] {
            let o = std::process::Command::new("sh").args(["-n", "-c", &attach_script_ex("nt-1", 80, 24, st)]).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        }
        let o = std::process::Command::new("sh").args(["-n", "-c", LIST_SCRIPT]).output().unwrap();
        assert!(o.status.success());
    }

    #[test]
    fn tmux_names() {
        assert_eq!(tmux_name("work.db"), "work_db");
        assert_eq!(tmux_target("nt-1"), "'=nt-1'");
    }

    /// The screen lookup must not match a session whose name merely starts
    /// with (or contains) the wanted name. Runs the real snippet under sh.
    #[test]
    fn screen_find_exact() {
        let fake = "There are screens on:\n\t10.nt-10\t(Detached)\n\t11.xnt-1\t(Detached)\n\t12.nt-1.x\t(Detached)\n\
                    \t13.nt-1\t(Dead ???)\n\t14.nt-1\t(Attached)\n3 Sockets in /tmp.\n";
        let script = format!(
            "screen() {{ printf '%s' {}; }}\n{}\necho \"[$id]\"",
            sh_quote(fake),
            screen_find("nt-1")
        );
        let out = std::process::Command::new("sh").arg("-c").arg(&script).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "[14.nt-1]");
        let script = format!("screen() {{ printf '%s' {}; }}\n{}\necho \"[$id]\"", sh_quote(fake), screen_find("nt"));
        let out = std::process::Command::new("sh").arg("-c").arg(&script).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "[]");
    }
}
