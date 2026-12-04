//! Rename + preview of persistent sessions against a real server.
//!
//!   cargo run -p ssh-core --example persist_rename_probe -- <host> <port> <user> <password> [--expect TOOL]
//!
//! Uses whatever the server has (nt-keeper in ~/.nanotunnel/bin, else tmux,
//! else screen; `--expect` fails the run if it is another one). Creates
//! session nt-rp1, prints a marker, peeks (marker visible, session still not
//! resized), renames it to nt-rp2 WHILE a terminal is attached, types into that
//! terminal again, peeks the new name (new marker visible), checks the old name
//! is gone, then kills nt-rp2.

use std::sync::Arc;
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::persist;
use ssh_core::terminal::{Terminal, TerminalEvent};
use ssh_core::{Auth, ConnectOptions, SshSession};

type R<T> = Result<T, Box<dyn std::error::Error>>;

async fn read_until(t: &mut Terminal, until: &str, secs: u64) -> bool {
    let mut out = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        match tokio::time::timeout_at(deadline, t.events.recv()).await {
            Ok(Some(TerminalEvent::Output(b))) => {
                out.push_str(&String::from_utf8_lossy(&b));
                if out.contains(until) {
                    return true;
                }
            }
            _ => return false,
        }
    }
}

fn check(ok: bool, what: &str) -> R<()> {
    if ok {
        println!("PASS {what}");
        Ok(())
    } else {
        Err(format!("FAIL {what}").into())
    }
}

/// Peeks until `want` is in the preview (the shell may still be printing).
async fn peek_until(s: &SshSession, name: &str, want: &str) -> R<String> {
    let mut last = String::new();
    for _ in 0..20 {
        last = persist::peek(s, name, persist::PEEK_LINES).await?;
        if last.contains(want) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(last)
}

#[tokio::main]
async fn main() -> R<()> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: persist_rename_probe <host> <port> <user> <password> [--expect TOOL]");
        std::process::exit(2);
    }
    let expect = a.iter().position(|x| x == "--expect").and_then(|i| a.get(i + 1)).cloned();
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-probe-known_hosts");
    let s = SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await?;
    let info = persist::list(&s).await?;
    let tool = info.tool.clone().ok_or("no persistent-session tool on this server")?;
    println!("connected: {} (tool {tool})", s.label());
    if let Some(e) = &expect {
        check(&tool == e, &format!("tool is {e}"))?;
    }
    let (old, new) = ("nt-rp1", "nt-rp2");
    for n in [old, new] {
        let _ = persist::kill(&s, n).await;
    }
    check(persist::rename(&s, old, "bad name").await.is_err(), "rename rejects an invalid new name")?;
    check(persist::peek(&s, "-x", 15).await.is_err(), "peek rejects an invalid name")?;
    let e = persist::peek(&s, old, 15).await.unwrap_err().to_string();
    check(e.contains("no persistent session"), &format!("peek of a missing session errors ({e})"))?;

    // Create, print a marker; keep the terminal attached.
    let mut t = s.open_terminal_cmd(90, 28, Some(&persist::attach_command(old, 90, 28))).await?;
    tokio::time::sleep(Duration::from_millis(800)).await;
    t.input.write(b"clear; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo row-$i; done; echo PEEK-$((40+2))\r").await?;
    check(read_until(&mut t, "PEEK-42", 10).await, "marker printed in the attached terminal")?;

    let p = peek_until(&s, old, "PEEK-42").await?;
    println!("--- peek {old} ---\n{p}\n---");
    check(p.contains("PEEK-42"), "peek shows the marker")?;
    check(p.lines().count() <= persist::PEEK_LINES as usize, "peek is at most 15 lines")?;
    check(!p.contains('\x1b'), "peek is plain text")?;
    check(!p.contains("row-1\n"), "peek keeps the LAST lines")?;

    // A second session blocks the target name.
    let blocker = s.open_terminal_cmd(80, 24, Some(&persist::attach_command(new, 80, 24))).await?;
    tokio::time::sleep(Duration::from_millis(800)).await;
    blocker.input.close().await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let e = persist::rename(&s, old, new).await.unwrap_err().to_string();
    check(e.contains("already exists"), &format!("rename onto a running session is refused ({e})"))?;
    persist::kill(&s, new).await?;

    persist::rename(&s, old, new).await?;
    let l = persist::list(&s).await?;
    let names: Vec<_> = l.sessions.iter().map(|x| x.name.as_str()).collect();
    println!("  sessions after rename: {names:?}");
    check(names.contains(&new) && !names.contains(&old), "list shows only the new name")?;
    check(l.sessions.iter().any(|x| x.name == new && x.attached >= 1), "the attached terminal is still attached")?;

    // The open terminal keeps working under the new name.
    t.input.write(b"echo AFTER-$((6*7))\r").await?;
    check(read_until(&mut t, "AFTER-42", 10).await, "attached terminal still works after rename")?;
    let p = peek_until(&s, new, "AFTER-42").await?;
    println!("--- peek {new} ---\n{p}\n---");
    check(p.contains("AFTER-42"), "peek under the new name shows new output")?;
    let e = persist::peek(&s, old, 15).await.unwrap_err().to_string();
    check(e.contains("no persistent session"), "old name is gone")?;

    t.input.close().await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    persist::kill(&s, new).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let gone = persist::list(&s).await?;
    check(!gone.sessions.iter().any(|x| x.name == new || x.name == old), "killed")?;
    let (_, ls) = s.exec_capture("ls -A ~/.nanotunnel/run 2>/dev/null | grep -c peek-; true").await?;
    check(String::from_utf8_lossy(&ls).trim() == "0", "no preview temp files left")?;
    s.disconnect().await?;
    println!("ALL PASS ({tool})");
    Ok(())
}
