//! nanoTunnel home (~/.nanotunnel) end to end against a real server.
//!
//!   cargo run -p ssh-core --example nthome_probe -- <host> <port> <user> <password> [--keep]
//!
//! status (removes a previous install first) → install shell (+ keeper when
//! built) → status → reinstall uploads nothing → styled PTY (prompt drawn by
//! oh-my-posh, zsh or the bash fallback answers) → persistent styled session
//! (nt-keeper, else tmux/screen) → nothing written outside ~/.nanotunnel →
//! remove → ~/.nanotunnel gone. Downloads go to ./.cache/nthome-probe-cache.

use std::sync::Arc;
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::nthome::{self, Arch, ShellConfig};
use ssh_core::persist;
use ssh_core::terminal::{Terminal, TerminalEvent};
use ssh_core::{Auth, ConnectOptions, SshSession};

type R<T> = Result<T, Box<dyn std::error::Error>>;

fn check(ok: bool, what: &str) -> R<()> {
    if ok {
        println!("PASS {what}");
        Ok(())
    } else {
        Err(format!("FAIL {what}").into())
    }
}

/// Reads output until `until` is seen (or the terminal exits / time runs out).
async fn read_until(t: &mut Terminal, until: &str, secs: u64) -> String {
    let mut out = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        match tokio::time::timeout_at(deadline, t.events.recv()).await {
            Ok(Some(TerminalEvent::Output(b))) => {
                out.push_str(&String::from_utf8_lossy(&b));
                if !until.is_empty() && out.contains(until) {
                    return out;
                }
            }
            Ok(Some(TerminalEvent::Exit(_))) | Ok(None) | Err(_) => return out,
        }
    }
}

fn visible(s: &str) -> String {
    s.chars().map(|c| if c == '\x1b' { '␛' } else { c }).collect::<String>().replace('\r', "")
}

/// Waits for the first prompt, checks it was drawn by oh-my-posh, then asks
/// which shell answered. Returns that answer line.
async fn styled_session(t: &mut Terminal, what: &str) -> R<String> {
    // night-owl's first segment starts with "╭─"; oh-my-posh paints with 24-bit colours.
    let first = read_until(t, "\u{256d}\u{2500}", 25).await;
    let prompt = read_until(t, "", 2).await;
    let all = format!("{first}{prompt}");
    println!("  {what} prompt: {}", visible(&all).chars().rev().take(300).collect::<String>().chars().rev().collect::<String>());
    check(all.contains("\u{256d}\u{2500}"), &format!("{what}: night-owl prompt glyphs"))?;
    check(all.contains("\x1b[38;2;") || all.contains("\x1b[48;2;"), &format!("{what}: truecolor escapes from oh-my-posh"))?;
    t.input.write(b"echo \"SH=${ZSH_VERSION:+zsh $ZSH_VERSION}${BASH_VERSION:+bash $BASH_VERSION} HIST=$HISTFILE\"\r").await?;
    // The echoed command line contains `SH=${...`; the answer is `SH=zsh …` / `SH=bash …`.
    let mut out = read_until(t, "HIST=/", 10).await;
    out.push_str(&read_until(t, "\n", 3).await);
    let line = out
        .match_indices("SH=")
        .map(|(i, _)| &out[i + 3..])
        .find(|r| r.starts_with("zsh ") || r.starts_with("bash "))
        .and_then(|r| r.lines().next())
        .unwrap_or("")
        .trim()
        .to_string();
    if line.is_empty() {
        println!("  raw: {}", visible(&out));
    }
    println!("  {what}: SH={line}");
    check(line.starts_with("zsh ") || line.starts_with("bash "), &format!("{what}: shell answers ({line})"))?;
    let startup_err = ["command not found", "no such file", "parse error", "permission denied"]
        .iter()
        .find(|e| all.to_lowercase().contains(*e));
    check(startup_err.is_none(), &format!("{what}: no startup errors ({startup_err:?})"))?;
    if line.starts_with("zsh ") {
        t.input.write(b"alias gst; print -r -- \"OMZ=$ZSH CACHE=$ZSH_CACHE_DIR\"\r").await?;
        let out = read_until(t, "CACHE=/", 10).await;
        let out = format!("{out}{}", read_until(t, "\n", 3).await);
        check(out.contains("gst='git status'"), &format!("{what}: oh-my-zsh git plugin loaded"))?;
        check(out.contains("OMZ=/") && out.contains("/.nanotunnel/oh-my-zsh CACHE=/") && out.contains("/.nanotunnel/cache/oh-my-zsh"), &format!("{what}: our oh-my-zsh + cache"))?;
        t.input.write(b"print -r -- \"AS=$+functions[_zsh_autosuggest_start] HL=$+functions[_zsh_highlight] CI=$+functions[compdef]\"\r").await?;
        let out = read_until(t, "CI=1\r", 10).await;
        check(out.contains("AS=1 HL=1 CI=1"), &format!("{what}: completion, autosuggestions and syntax highlighting loaded"))?;
        // Typing a command from history shows the rest in grey (autosuggestions) and
        // colours the command (syntax highlighting); → takes the suggestion.
        t.input.write(b"echo nt-suggest-probe\r").await?;
        read_until(t, "nt-suggest-probe\r\n", 10).await;
        read_until(t, "", 2).await;
        t.input.write(b"echo nt-sugg").await?;
        let out = read_until(t, "est-probe", 10).await;
        check(out.contains("\x1b[90mest-probe") || out.contains("\x1b[38;5;8mest-probe"), &format!("{what}: grey history suggestion"))?;
        check(out.contains("\x1b[32me"), &format!("{what}: command coloured"))?;
        t.input.write(b"\x1b[C\r").await?;
        let out = read_until(t, "nt-suggest-probe\r\n", 10).await;
        check(out.matches("nt-suggest-probe").count() >= 1, &format!("{what}: right arrow accepts the suggestion"))?;
        read_until(t, "", 2).await;
    }
    Ok(line)
}

#[tokio::main]
async fn main() -> R<()> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: nthome_probe <host> <port> <user> <password> [--keep]");
        std::process::exit(2);
    }
    let keep = a.iter().any(|x| x == "--keep");
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-nthome-kh"), Arc::new(AcceptNew)).await?;
    println!("connected: {}", s.label());
    let cache = std::path::PathBuf::from(".cache/nthome-probe-cache");

    let st = nthome::status(&s).await?;
    println!("status before: {st:?}");
    if st.installed || st.size_kb > 0 {
        println!("  (previous install found: removing it first)");
        nthome::remove(&s).await?;
        let st = nthome::status(&s).await?;
        check(!st.installed && st.size_kb == 0, "clean start")?;
    }
    check(st.supported, "server supported")?;
    let arch = Arch::from_uname_m(st.arch.as_deref().unwrap_or("")).ok_or("no arch")?;

    // Marker for "nothing written outside ~/.nanotunnel"; note which history files exist already.
    let (_, pre) = s
        // fixed name: a failed run leaves at most this one file behind, and the next run reuses it
        .exec_capture("sh -c 'm=/tmp/nthome-probe-marker.$(id -u); rm -f \"$m\"; : > \"$m\"; echo \"MARK=$m\"; for f in .zsh_history .bash_history; do [ -e \"$HOME/$f\" ] && echo \"HAS=$f\"; done; sleep 1'")
        .await?;
    let pre = String::from_utf8_lossy(&pre).to_string();
    let marker = pre.lines().find_map(|l| l.strip_prefix("MARK=")).ok_or("no marker")?.to_string();
    let had: Vec<String> = pre.lines().filter_map(|l| l.strip_prefix("HAS=")).map(str::to_string).collect();
    println!("  marker {marker}, existing history files {had:?}");

    let mut comps = vec!["shell".to_string()];
    let with_keeper = !arch.keeper().is_empty();
    if with_keeper {
        comps.push("keeper".into());
    } else {
        println!("  (nt-keeper not built: installing the shell only)");
    }
    let cfg = ShellConfig { style: "styled".into(), prefer: "zsh".into(), theme: "night-owl".into(), include_user_rc: true };
    let t0 = std::time::Instant::now();
    let mut steps: Vec<String> = Vec::new();
    let st = nthome::install(&s, &cache, &comps, Some(&cfg), |p| {
        if steps.last() != Some(&p.step) {
            println!("  [{:>5.1}s] {}", t0.elapsed().as_secs_f32(), p.step);
            steps.push(p.step.clone());
        }
        if p.total > 0 && p.done == p.total && p.total > 1 {
            println!("           {} done ({} bytes)", p.step, p.total);
        }
    })
    .await?;
    println!("status after install: {st:?}");
    check(st.installed && st.up_to_date && st.shell, "installed, up to date, shell present")?;
    check(st.keeper == with_keeper, "keeper present iff built")?;
    check(st.config.as_ref() == Some(&cfg), "config written")?;

    let st2 = nthome::status(&s).await?;
    check(st2.installed && st2.up_to_date, "status (one exec) agrees")?;

    let mut steps2: Vec<String> = Vec::new();
    nthome::install(&s, &cache, &comps, None, |p| {
        if steps2.last() != Some(&p.step) {
            steps2.push(p.step.clone());
        }
    })
    .await?;
    println!("  reinstall steps: {steps2:?}");
    check(!steps2.iter().any(|x| x.starts_with("Uploading") || x.starts_with("Downloading") || x.starts_with("Writing")), "reinstall uploads nothing")?;

    let (_, ls) = s
        .exec_capture("sh -c 'cd ~/.nanotunnel && stat -c \"%a %n\" . bin bin/* shell/start.sh shell/config manifest.json themes/night-owl.omp.json oh-my-zsh/oh-my-zsh.sh; cat manifest.json'")
        .await?;
    println!("{}", String::from_utf8_lossy(&ls));
    let ls = String::from_utf8_lossy(&ls).to_string();
    check(ls.lines().any(|l| l == "700 ."), "~/.nanotunnel is 0700")?;
    check(ls.lines().any(|l| l == "755 bin/oh-my-posh"), "oh-my-posh is 0755")?;

    // Styled terminal (no persistence).
    let mut t = s.open_terminal_cmd(120, 30, Some(&nthome::styled_shell_command())).await?;
    let line = styled_session(&mut t, "styled shell").await?;
    let zsh_here = line.starts_with("zsh ");
    t.input.write(b"exit\r").await?;
    read_until(&mut t, "", 3).await;
    let _ = t.input.close().await;

    // bash fallback explicitly (prefer=bash), via configure (SFTP only).
    nthome::configure(&s, &ShellConfig { prefer: "bash".into(), ..cfg.clone() }).await?;
    let mut t = s.open_terminal_cmd(120, 30, Some(&nthome::styled_shell_command())).await?;
    let line = styled_session(&mut t, "styled bash").await?;
    check(line.starts_with("bash "), "PREFER=bash gives bash")?;
    t.input.write(b"exit\r").await?;
    read_until(&mut t, "", 3).await;
    let _ = t.input.close().await;
    nthome::configure(&s, &cfg).await?;
    println!("  zsh on this server: {zsh_here}");

    // Persistent styled session.
    let info = persist::list(&s).await?;
    println!("  persist tool: {:?}", info.tool);
    if with_keeper {
        check(info.tool.as_deref() == Some("nanotunnel"), "persist list prefers nt-keeper")?;
    }
    if info.tool.is_some() {
        let mut t = s.open_terminal_cmd(120, 30, Some(&persist::attach_command_ex("nt-probe-styled", 120, 30, true))).await?;
        styled_session(&mut t, "persistent styled").await?;
        let _ = t.input.close().await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let info = persist::list(&s).await?;
        check(info.sessions.iter().any(|x| x.name == "nt-probe-styled"), "session listed after detach")?;
        let st = nthome::status(&s).await?;
        if with_keeper {
            check(st.sessions >= 1, "status counts keeper sessions")?;
        }
        if !with_keeper || keep {
            persist::kill(&s, "nt-probe-styled").await?;
        }
    } else {
        println!("  (no nt-keeper / tmux / screen: persistent session skipped)");
    }

    // Nothing outside ~/.nanotunnel (history files that existed before may change).
    let (_, found) = s
        .exec_capture(&format!(
            "sh -c 'find \"$HOME\" -mindepth 1 -newer {m} ! -path \"$HOME/.nanotunnel\" ! -path \"$HOME/.nanotunnel/*\" 2>/dev/null; rm -f {m}'",
            m = marker
        ))
        .await?;
    let found = String::from_utf8_lossy(&found).to_string();
    let outside: Vec<&str> = found
        .lines()
        .filter(|l| !had.iter().any(|h| l.ends_with(&format!("/{h}"))))
        .collect();
    println!("  newer than marker outside ~/.nanotunnel: {outside:?}");
    check(outside.is_empty(), "nothing written outside ~/.nanotunnel")?;

    if keep {
        println!("--keep: leaving ~/.nanotunnel installed");
        s.disconnect().await?;
        return Ok(());
    }
    nthome::remove(&s).await?;
    let st = nthome::status(&s).await?;
    println!("status after remove: {st:?}");
    let (_, gone) = s.exec_capture("sh -c 'test -e ~/.nanotunnel && echo PRESENT || echo GONE; for p in /proc/[0-9]*; do [ \"$(cat $p/comm 2>/dev/null)\" = nt-keeper ] && echo KEEPER-RUNNING; done; true'").await?;
    let gone = String::from_utf8_lossy(&gone).to_string();
    check(!st.installed && gone.contains("GONE"), "~/.nanotunnel removed")?;
    check(!gone.contains("KEEPER-RUNNING"), "no nt-keeper left running")?;
    s.disconnect().await?;
    println!("done");
    Ok(())
}
