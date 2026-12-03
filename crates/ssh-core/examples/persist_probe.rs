//! Persistent shells (tmux / screen) against a real server.
//!
//!   cargo run -p ssh-core --example persist_probe -- <host> <port> <user> <password> [name]
//!
//! Without tmux or screen on the server: the attach command must print the
//! "never installs software" message and exit 127.
//! With one: open persistent terminal NAME (default nt-probe), start a marker
//! process in it, close the terminal AND disconnect, reconnect, check the list
//! shows NAME detached with the marker still running, reattach and see the
//! marker on screen, then kill NAME and check it and the marker are gone.

use std::sync::Arc;
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::persist::{self, PersistInfo};
use ssh_core::terminal::{Terminal, TerminalEvent};
use ssh_core::{Auth, ConnectOptions, SshSession};

type R<T> = Result<T, Box<dyn std::error::Error>>;

/// Reads output until `until` is seen in it (or the terminal exits / time runs out).
async fn read_until(t: &mut Terminal, until: &str, secs: u64) -> (String, Option<Option<u32>>) {
    let mut out = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        match tokio::time::timeout_at(deadline, t.events.recv()).await {
            Ok(Some(TerminalEvent::Output(b))) => {
                out.push_str(&String::from_utf8_lossy(&b));
                if !until.is_empty() && out.contains(until) {
                    return (out, None);
                }
            }
            Ok(Some(TerminalEvent::Exit(c))) => return (out, Some(c)),
            Ok(None) => return (out, Some(None)),
            Err(_) => return (out, None),
        }
    }
}

fn show(info: &PersistInfo) {
    println!("  tool: {:?}", info.tool);
    for s in &info.sessions {
        println!(
            "  - {:<16} attached {} windows {:?} created {:?} activity {:?}",
            s.name, s.attached, s.windows, s.created, s.activity
        );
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

#[tokio::main]
async fn main() -> R<()> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: persist_probe <host> <port> <user> <password> [name]");
        std::process::exit(2);
    }
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let name = a.get(5).cloned().unwrap_or_else(|| "nt-probe".into());
    let kh = std::env::temp_dir().join("nanotunnel-probe-known_hosts");
    let connect = || SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew));

    let s1 = connect().await?;
    println!("connected: {}", s1.label());
    let info = persist::list(&s1).await?;
    println!("list:");
    show(&info);

    check(persist::kill(&s1, "-bad").await.is_err(), "kill rejects an invalid name")?;

    // A plain (non-persistent) terminal: closing it must end its shell now,
    // not when the SSH connection ends.
    let mut plain = s1.open_terminal(80, 24).await?;
    plain.input.write(b"echo $$ > /tmp/nt-plain.pid; echo PLAIN-$((1+1))\r").await?;
    read_until(&mut plain, "PLAIN-2", 10).await;
    plain.input.close().await?;
    tokio::time::sleep(Duration::from_millis(700)).await;
    let (code, _) = s1.exec_capture("kill -0 $(cat /tmp/nt-plain.pid) 2>/dev/null; r=$?; rm -f /tmp/nt-plain.pid; exit $r").await?;
    check(code != Some(0), "plain terminal: shell ends on close")?;

    let Some(tool) = info.tool.clone() else {
        let mut t = s1.open_terminal_cmd(80, 24, Some(&persist::attach_command(&name, 80, 24))).await?;
        let (out, exit) = read_until(&mut t, "", 10).await;
        println!("attach output: {}", out.trim());
        check(out.contains("never installs software"), "no tool: clear message")?;
        check(exit == Some(Some(127)), &format!("no tool: exit 127 (got {exit:?})"))?;
        check(persist::kill(&s1, &name).await.is_err(), "no tool: kill errors")?;
        s1.disconnect().await?;
        return Ok(());
    };
    println!("tool: {tool}");
    check(!info.sessions.iter().any(|s| s.name == name), &format!("{name} does not exist yet"))?;
    check(persist::kill(&s1, &name).await.is_err(), "kill of a missing session errors")?;

    // 1. Open, start a marker, close + disconnect.
    let mut t = s1.open_terminal_cmd(100, 30, Some(&persist::attach_command(&name, 100, 30))).await?;
    let pidfile = format!("/tmp/{name}.pid");
    tokio::time::sleep(Duration::from_millis(800)).await;
    t.input.write(format!("echo $$ > {pidfile}; echo MARK-$((40+2)); sleep 600\r").as_bytes()).await?;
    let (_, exit) = read_until(&mut t, "MARK-42", 10).await;
    check(exit.is_none(), "terminal attached and marker printed")?;
    let during = persist::list(&s1).await?;
    show(&during);
    check(during.sessions.iter().any(|s| s.name == name && s.attached >= 1), "listed as attached while open")?;
    t.input.close().await?;
    let (_, exit) = read_until(&mut t, "", 5).await;
    check(exit == Some(None), "terminal events end right after a local close")?;
    s1.disconnect().await?;
    drop(t);
    tokio::time::sleep(Duration::from_secs(1)).await;

    // 2. Reconnect: detached, marker alive.
    let s2 = connect().await?;
    let after = persist::list(&s2).await?;
    show(&after);
    check(after.sessions.iter().any(|s| s.name == name && s.attached == 0), "survived disconnect, attached=0")?;
    let probe = format!("p=$(cat {pidfile}) && kill -0 $p && ps -o pid=,args= --ppid $p");
    let (code, out) = s2.exec_capture(&probe).await?;
    let ps = String::from_utf8_lossy(&out).to_string();
    println!("  marker: {}", ps.trim());
    check(code == Some(0) && ps.contains("sleep 600"), "marker (sleep 600) still running")?;
    if tool == "tmux" {
        let (_, o) = s2.exec_capture(&format!("tmux show-options -t '={name}:' mouse; tmux show-options -g mouse")).await?;
        let o = String::from_utf8_lossy(&o).to_string();
        println!("  options: {}", o.trim().replace('\n', " | "));
        check(o.starts_with("mouse on"), "tmux: mouse on for this session")?;
    }

    // 3. Reattach: the screen is redrawn with the marker.
    let mut t2 = s2.open_terminal_cmd(100, 30, Some(&persist::attach_command(&name, 100, 30))).await?;
    let (_, exit) = read_until(&mut t2, "MARK-42", 10).await;
    check(exit.is_none(), "reattached, marker visible")?;
    t2.input.close().await?;
    read_until(&mut t2, "", 5).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let again = persist::list(&s2).await?;
    check(again.sessions.iter().any(|s| s.name == name && s.attached == 0), "detached again after close")?;

    // 4. Kill: gone, marker gone.
    persist::kill(&s2, &name).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let gone = persist::list(&s2).await?;
    show(&gone);
    check(!gone.sessions.iter().any(|s| s.name == name), "killed: no longer listed")?;
    let (code, _) = s2.exec_capture(&format!("kill -0 $(cat {pidfile}) 2>/dev/null")).await?;
    check(code != Some(0), "killed: shell gone")?;
    let _ = s2.exec_capture(&format!("rm -f {pidfile}")).await;
    s2.disconnect().await?;
    println!("ALL PASS ({tool})");
    Ok(())
}
