//! nt-keeper (nanoTunnel's own session keeper) against a real server.
//!
//!   dev/build-keeper.sh
//!   NT_NET=host dev/run.sh cargo run -p ssh-core --example keeper_probe -- \
//!       <host> <port> <user> <password> [--keep] [--bin target/keeper/x86_64/nt-keeper]
//!
//! Uploads the binary to ~/.nanotunnel/bin/nt-keeper over SFTP, then: attach a
//! session running a tick loop, close the terminal AND disconnect, reconnect,
//! check it is listed with 0 clients and still ticking, reattach and check the
//! redraw holds the earlier ticks; resize (stty size); two clients at once;
//! a full-screen app (top, and a vi-like alt-screen page) detached and
//! reattached; exit status passthrough; kill; idle RSS/CPU of a daemon; no
//! leftover processes; nothing written outside ~/.nanotunnel. Removes
//! ~/.nanotunnel at the end unless --keep.

use std::sync::Arc;
use std::time::Duration;

use russh_sftp::protocol::{FileAttributes, OpenFlags};
use ssh_core::hostkey::AcceptNew;
use ssh_core::terminal::{Terminal, TerminalEvent};
use ssh_core::{Auth, ConnectOptions, SshSession};
use tokio::io::AsyncWriteExt;

type R<T> = Result<T, Box<dyn std::error::Error>>;

const K: &str = "~/.nanotunnel/bin/nt-keeper";

/// Reads output until `until` is seen (or the terminal exits / time runs out).
async fn read_until(t: &mut Terminal, until: &str, secs: f64) -> (String, Option<Option<u32>>) {
    let mut out = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs_f64(secs);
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

fn check(ok: bool, what: &str) -> R<()> {
    if ok {
        println!("PASS {what}");
        Ok(())
    } else {
        Err(format!("FAIL {what}").into())
    }
}

async fn sh(s: &SshSession, cmd: &str) -> R<(Option<u32>, String)> {
    let (code, out) = s.exec_capture(cmd).await?;
    Ok((code, String::from_utf8_lossy(&out).into_owned()))
}

async fn list(s: &SshSession) -> R<Vec<serde_json::Value>> {
    let (code, out) = sh(s, &format!("{K} list")).await?;
    if code != Some(0) {
        return Err(format!("list exit {code:?}: {out}").into());
    }
    println!("  list: {}", out.trim());
    Ok(serde_json::from_str(out.trim())?)
}

fn find<'a>(l: &'a [serde_json::Value], name: &str) -> Option<&'a serde_json::Value> {
    l.iter().find(|v| v["name"] == name)
}

fn attach_cmd(name: &str, cols: u32, rows: u32, cmd: &str) -> String {
    let tail = if cmd.is_empty() { String::new() } else { format!(" -- {cmd}") };
    format!("{K} attach {name} --cols {cols} --rows {rows}{tail}")
}

fn max_tick(s: &str) -> u32 {
    s.split("tick ").skip(1).filter_map(|r| r.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()).max().unwrap_or(0)
}

fn base64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut o = String::with_capacity(data.len() / 3 * 4 + 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            o.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    o
}

/// Servers without the sftp subsystem (nanotunnel-sshd-b runs with NO_SFTP=1):
/// base64 chunks through exec, each well under the 128 KB argument limit.
async fn upload_exec(s: &SshSession, data: &[u8]) -> R<()> {
    let (code, _) = sh(s, "umask 077 && mkdir -p ~/.nanotunnel/bin && chmod 700 ~/.nanotunnel ~/.nanotunnel/bin && : > ~/.nanotunnel/bin/nt-keeper.part").await?;
    check(code == Some(0), "exec upload: prepare ~/.nanotunnel/bin")?;
    for c in data.chunks(45 * 1024) {
        let (code, out) = sh(s, &format!("printf %s '{}' | base64 -d >> ~/.nanotunnel/bin/nt-keeper.part", base64(c))).await?;
        if code != Some(0) {
            return Err(format!("exec upload chunk failed: {out}").into());
        }
    }
    let (code, _) = sh(s, "cd ~/.nanotunnel/bin && chmod 755 nt-keeper.part && mv -f nt-keeper.part nt-keeper").await?;
    check(code == Some(0), "exec upload: install")?;
    Ok(())
}

async fn upload(s: &SshSession, local: &str) -> R<()> {
    let data = std::fs::read(local)?;
    let sftp = match tokio::time::timeout(Duration::from_secs(5), s.sftp()).await {
        Ok(Ok(sftp)) => sftp,
        _ => {
            println!("  no SFTP on this server: uploading through exec + base64");
            upload_exec(s, &data).await?;
            println!("uploaded {} bytes to ~/.nanotunnel/bin/nt-keeper", data.len());
            return Ok(());
        }
    };
    let mode = |m: u32| {
        let mut a = FileAttributes::empty();
        a.permissions = Some(m);
        a
    };
    for d in [".nanotunnel", ".nanotunnel/bin"] {
        if !sftp.try_exists(d).await? {
            sftp.create_dir(d).await?;
        }
        sftp.set_metadata(d, mode(0o700)).await?;
    }
    let (tmp, dst) = (".nanotunnel/bin/nt-keeper.part", ".nanotunnel/bin/nt-keeper");
    if sftp.try_exists(tmp).await? {
        sftp.remove_file(tmp).await?;
    }
    let mut f = sftp.open_with_flags_and_attributes(tmp, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE, mode(0o700)).await?;
    f.write_all(&data).await?;
    f.shutdown().await?;
    sftp.set_metadata(tmp, mode(0o755)).await?;
    if sftp.try_exists(dst).await? {
        sftp.remove_file(dst).await?;
    }
    sftp.rename(tmp, dst).await?;
    println!("uploaded {} bytes to ~/{dst}", data.len());
    Ok(())
}

#[tokio::main]
async fn main() -> R<()> {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 5 {
        eprintln!("usage: keeper_probe <host> <port> <user> <password> [--keep] [--bin PATH]");
        std::process::exit(2);
    }
    let keep = a.iter().any(|x| x == "--keep");
    let bin = a.iter().position(|x| x == "--bin").and_then(|i| a.get(i + 1)).cloned().unwrap_or_else(|| "target/keeper/x86_64/nt-keeper".into());
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-probe-known_hosts");
    let connect = || SshSession::connect(&opts, kh.clone(), Arc::new(AcceptNew));

    let s1 = connect().await?;
    println!("connected: {}", s1.label());
    let (_, tools) = sh(&s1, "for t in tmux screen; do command -v $t; done; true").await?;
    println!("  tmux/screen on server: {}", if tools.trim().is_empty() { "none".to_string() } else { tools.trim().replace('\n', " ") });
    // Marker for the "nothing written outside ~/.nanotunnel" check.
    let (_, marker) = sh(&s1, "m=$(mktemp /tmp/nt-probe-marker.XXXXXX) && echo $m").await?;
    let marker = marker.trim().to_string();
    tokio::time::sleep(Duration::from_millis(1100)).await; // mtime granularity
    upload(&s1, &bin).await?;
    let (code, v) = sh(&s1, &format!("{K} version")).await?;
    check(code == Some(0) && v.trim() == "0.2.0", &format!("version prints 0.2.0 (got {:?})", v.trim()))?;
    let (code, _) = sh(&s1, &format!("{K} attach bad.name")).await?;
    check(code == Some(2), "invalid name: exit 2")?;
    let (code, msg) = sh(&s1, &format!("{K} kill nt-probe 2>&1")).await?;
    check(code == Some(1) && msg.contains("no session"), "kill of a missing session: exit 1 + message")?;
    check(list(&s1).await?.is_empty(), "list is [] initially")?;

    // 1. Attach, check size, start a tick loop.
    let mut t = s1.open_terminal_cmd(100, 30, Some(&attach_cmd("nt-probe", 100, 30, ""))).await?;
    tokio::time::sleep(Duration::from_millis(800)).await;
    t.input.write(b"stty size; echo NT=$NT_SESSION TERM=$TERM CT=$COLORTERM; tty\r").await?;
    let (out, exit) = read_until(&mut t, "CT=truecolor", 10.0).await;
    check(exit.is_none() && out.contains("30 100"), "attach 100x30: stty size → 30 100")?;
    check(out.contains("NT=nt-probe TERM=xterm-256color CT=truecolor"), "env NT_SESSION/TERM/COLORTERM set")?;
    t.input
        .write(b"echo $$ > /tmp/nt-probe.pid; for i in $(seq 1000); do echo tick $i; sleep 1; done\r")
        .await?;
    let (out, _) = read_until(&mut t, "tick 3", 10.0).await;
    let left_at = max_tick(&out);
    check(left_at >= 3, &format!("tick loop running (tick {left_at})"))?;
    let l = list(&s1).await?;
    check(find(&l, "nt-probe").is_some_and(|v| v["clients"] == 1), "listed with 1 client while attached")?;
    check(find(&l, "nt-probe").is_some_and(|v| v["cmd"] == "-bash"), "runs the login shell as -bash")?;

    // 2. Close the terminal AND disconnect.
    t.input.close().await?;
    s1.disconnect().await?;
    drop(t);
    println!("closed terminal + disconnected; waiting 4 s");
    tokio::time::sleep(Duration::from_secs(4)).await;

    // 3. Reconnect: listed with 0 clients, shell alive and ticking.
    let s2 = connect().await?;
    let l = list(&s2).await?;
    let e = find(&l, "nt-probe").ok_or("FAIL nt-probe not listed after reconnect")?;
    check(e["clients"] == 0, "survived disconnect: clients 0")?;
    let (_, pid) = sh(&s2, "cat /tmp/nt-probe.pid").await?;
    check(e["pid"] == pid.trim().parse::<u64>().unwrap_or(0), "listed pid is the shell's pid")?;
    let (code, ps) = sh(&s2, &format!("kill -0 {p} && ps -o pid=,args= --ppid {p}", p = pid.trim())).await?;
    check(code == Some(0) && ps.contains("sleep 1"), &format!("shell alive and looping ({})", ps.trim()))?;

    // 4. Reattach: the redraw holds the earlier ticks, and new ones keep coming.
    let mut t2 = s2.open_terminal_cmd(100, 30, Some(&attach_cmd("nt-probe", 100, 30, ""))).await?;
    let (out, exit) = read_until(&mut t2, "", 1.5).await;
    check(exit.is_none() && out.starts_with("\x1bc"), "reattach starts with the redraw (RIS)")?;
    check(out.contains("tick 1\r\n") && out.contains("tick 2\r\n"), "redraw contains the early tick lines")?;
    let now_tick = max_tick(&out);
    check(now_tick >= left_at + 3, &format!("kept ticking while detached ({left_at} → {now_tick})"))?;

    // 5. Two clients at once; resize follows the latest client.
    let mut t3 = s2.open_terminal_cmd(120, 40, Some(&attach_cmd("nt-probe", 120, 40, ""))).await?;
    read_until(&mut t3, "", 1.0).await;
    let l = list(&s2).await?;
    check(find(&l, "nt-probe").is_some_and(|v| v["clients"] == 2), "two clients attached")?;
    t3.input.write(b"\x03").await?; // stop the loop
    tokio::time::sleep(Duration::from_millis(300)).await;
    t3.input.write(b"stty size; echo MULTI-$((2+3))\r").await?;
    let (o3, _) = read_until(&mut t3, "MULTI-5", 5.0).await;
    let (o2, _) = read_until(&mut t2, "MULTI-5", 5.0).await;
    check(o3.contains("40 120"), "latest client's size applies (40 120)")?;
    check(o2.contains("MULTI-5"), "output reaches both clients")?;
    t3.input.close().await?;
    read_until(&mut t3, "", 2.0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    t2.input.write(b"stty size\r").await?;
    let (o2, _) = read_until(&mut t2, "30 100", 5.0).await;
    check(o2.contains("30 100"), "after the 2nd client leaves, the remaining client's size is back (30 100)")?;
    t2.input.resize(132, 43).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    t2.input.write(b"stty size\r").await?;
    let (o2, _) = read_until(&mut t2, "43 132", 5.0).await;
    check(o2.contains("43 132"), "SIGWINCH resize propagates (43 132)")?;
    t2.input.resize(100, 30).await?;

    // 6. Full-screen apps: top (refreshing only every 60 s), then a vi-like
    // alternate-screen page (static). Neither repaints during the reattach, so
    // whatever shows up is the daemon's redraw.
    t2.input.write(b"top -d 60\r").await?;
    let (o, _) = read_until(&mut t2, "PID", 8.0).await;
    check(o.contains("Tasks:"), "top runs")?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    t2.input.close().await?;
    read_until(&mut t2, "", 1.0).await;
    let mut t4 = s2.open_terminal_cmd(100, 30, Some(&attach_cmd("nt-probe", 100, 30, ""))).await?;
    let (o, _) = read_until(&mut t4, "", 1.5).await;
    println!("  top redraw: {} bytes, alt screen: {}, head: {:?}", o.len(), o.contains("\x1b[?1049h"), o.chars().take(200).collect::<String>());
    check(o.contains("Tasks:") && o.contains("PID"), "top: redraw on reattach shows its screen")?;
    t4.input.write(b"q").await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    t4.input
        .write(b"printf '\\033[?1049h\\033[H\\033[2J\\033[1mVIFAKE\\033[m buffer'; for i in $(seq 2 29); do printf '\\033[%d;1H\\033[34m~\\033[m' $i; done; printf '\\033[30;1H-- INSERT --\\033[1;7H'; sleep 600\r")
        .await?;
    read_until(&mut t4, "-- INSERT --", 5.0).await;
    t4.input.close().await?;
    read_until(&mut t4, "", 1.0).await;
    let mut t5 = s2.open_terminal_cmd(100, 30, Some(&attach_cmd("nt-probe", 100, 30, ""))).await?;
    let (o, _) = read_until(&mut t5, "", 1.5).await;
    let tildes = o.matches('~').count();
    println!("  vi-like redraw: {} bytes, alt screen: {}, text: {:?}", o.len(), o.contains("\x1b[?1049h"), o.chars().take(400).collect::<String>());
    check(o.contains("\x1b[?1049h") && o.contains("VIFAKE") && o.contains("-- INSERT --") && tildes >= 28, &format!("vi-like page: redraw has alt screen, text and {tildes} '~' lines"))?;
    check(o.ends_with("\x1b[1;7H") || o.contains("\x1b[1;7H"), "cursor restored to 1;7")?;
    t5.input.write(b"\x03printf '\\033[?1049l'; clear\r").await?;
    tokio::time::sleep(Duration::from_millis(500)).await;

    // 7. Exit status of the session's process reaches the client.
    let mut te = s2.open_terminal_cmd(80, 24, Some(&attach_cmd("nt-exit", 80, 24, "sh -c 'echo bye-$((3+4)); exit 7'"))).await?;
    let (o, exit) = read_until(&mut te, "", 5.0).await;
    check(o.contains("bye-7") && exit == Some(Some(7)), &format!("custom CMD output + exit status 7 (got {exit:?})"))?;
    check(find(&list(&s2).await?, "nt-exit").is_none(), "ended session is gone from list")?;

    // 8. Idle cost of a detached daemon.
    let mut ti = s2.open_terminal_cmd(80, 24, Some(&attach_cmd("nt-idle", 80, 24, ""))).await?;
    read_until(&mut ti, "$ ", 3.0).await;
    ti.input.close().await?;
    read_until(&mut ti, "", 1.0).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // The daemon is the parent of the session's shell.
    let shell_pid = find(&list(&s2).await?, "nt-idle").ok_or("FAIL nt-idle not listed")?["pid"].to_string();
    let (_, dpid) = sh(&s2, &format!("ps -o ppid= -p {shell_pid}")).await?;
    let dpid = dpid.trim().to_string();
    let (_, comm) = sh(&s2, &format!("ps -o args= -p {dpid}")).await?;
    check(comm.contains("nt-keeper attach nt-idle"), &format!("daemon pid {dpid}: {}", comm.trim()))?;
    let stat = format!(
        "p={dpid}; echo rss_kb=$(awk '/VmRSS/{{print $2}}' /proc/$p/status) \
         cpu_ticks=$(awk '{{print $14+$15}}' /proc/$p/stat) \
         wakeups=$(awk '/^voluntary_ctxt/{{v=$2}} /^nonvoluntary_ctxt/{{n=$2}} END{{print v+n}}' /proc/$p/status) \
         wchan=$(cat /proc/$p/wchan)"
    );
    let (_, before) = sh(&s2, &stat).await?;
    println!("  idle daemon pid {dpid}: {}", before.trim());
    println!("  measuring 30 s...");
    tokio::time::sleep(Duration::from_secs(30)).await;
    let (_, after) = sh(&s2, &stat).await?;
    println!("  after 30 s:            {}", after.trim());
    let field = |s: &str, k: &str| -> i64 {
        s.split_whitespace().find_map(|w| w.strip_prefix(&format!("{k}="))?.parse().ok()).unwrap_or(-1)
    };
    check(field(&after, "cpu_ticks") == field(&before, "cpu_ticks"), "idle: 0 CPU ticks in 30 s")?;
    check(field(&after, "wakeups") == field(&before, "wakeups"), "idle: 0 wake-ups (context switches) in 30 s")?;
    let (_, ps) = sh(&s2, &format!("ps -o rss=,vsz=,time=,args= -p {dpid}")).await?;
    println!("  ps: {}", ps.trim());
    // Full scrollback: RSS after a lot of output.
    let mut tf = s2.open_terminal_cmd(80, 24, Some(&attach_cmd("nt-idle", 80, 24, ""))).await?;
    read_until(&mut tf, "", 1.0).await;
    tf.input.write(b"seq -f 'line %g of a long-ish output to fill the scrollback buffer' 1 50000; echo SEQ-$((1+1))-DONE\r").await?;
    let (o, _) = read_until(&mut tf, "SEQ-2-DONE", 60.0).await;
    check(o.contains("SEQ-2-DONE"), "50k lines of output streamed through")?;
    tf.input.close().await?;
    read_until(&mut tf, "", 1.0).await;
    let (_, full) = sh(&s2, &stat).await?;
    println!("  after 50k lines (scrollback full): {}", full.trim());

    // 9. Kill: gone from list, shell and loop gone, attached clients told.
    let (_, pid) = sh(&s2, "cat /tmp/nt-probe.pid").await?;
    let (code, _) = sh(&s2, &format!("{K} kill nt-probe")).await?;
    check(code == Some(0), "kill nt-probe: exit 0")?;
    let (_, exit) = read_until(&mut t5, "", 4.0).await;
    check(exit.is_some(), &format!("attached client ends when the session is killed ({exit:?})"))?;
    check(find(&list(&s2).await?, "nt-probe").is_none(), "killed: not listed")?;
    let (code, _) = sh(&s2, &format!("kill -0 {} 2>/dev/null", pid.trim())).await?;
    check(code != Some(0), "killed: shell gone")?;
    let (code, _) = sh(&s2, &format!("{K} kill nt-idle")).await?;
    check(code == Some(0), "kill nt-idle")?;

    // 10. Stale socket cleanup: SIGKILL a daemon, its socket stays behind.
    let mut ts = s2.open_terminal_cmd(80, 24, Some(&attach_cmd("nt-stale", 80, 24, ""))).await?;
    read_until(&mut ts, "$ ", 3.0).await;
    ts.input.close().await?;
    read_until(&mut ts, "", 1.0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    sh(&s2, "pkill -KILL -u $(id -u) -f 'nt-keeper attach nt-stale'").await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, before) = sh(&s2, "ls -A ~/.nanotunnel/run").await?;
    check(before.contains("nt-stale.sock"), "SIGKILLed daemon left its socket")?;
    check(find(&list(&s2).await?, "nt-stale").is_none(), "stale session not listed")?;
    let (_, socks) = sh(&s2, "ls -A ~/.nanotunnel/run").await?;
    check(socks.trim().is_empty(), "stale socket removed; run/ is empty")?;

    // 11. Leftovers + files outside ~/.nanotunnel. Allowed: what the shell and
    // the apps we ran write themselves (bash history, top's ~/.config/procps,
    // pam_motd's stamp), and ~ itself (its mtime changes when .nanotunnel is made).
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (_, procs) = sh(&s2, "ps -u $(id -u) -o pid=,args= | grep -v -e 'sshd' -e 'ps -u' -e 'grep -v' -e 'sh -c' || true").await?;
    println!("  user processes left: {:?}", procs.trim());
    check(!procs.contains("nt-keeper") && !procs.contains("sleep") && !procs.contains("top") && !procs.contains("-bash"), "no leftover processes")?;
    let (_, written) = sh(
        &s2,
        &format!("find ~ -path ~/.nanotunnel -prune -o -newer {marker} -print 2>/dev/null | grep -v -x -e ~ -e ~/.bash_history -e ~/.cache -e ~/.cache/motd.legal-displayed -e ~/.config -e ~/.config/procps || true"),
    )
    .await?;
    check(written.trim().is_empty(), &format!("nothing written outside ~/.nanotunnel (bash history / top config / motd excepted) {:?}", written.trim()))?;
    let (_, tree) = sh(&s2, "cd ~/.nanotunnel && find . -printf '%M %s %p\\n' | sort -k3; tail -n 30 log/keeper.log").await?;
    println!("  ~/.nanotunnel:\n{}", tree.trim_end());

    sh(&s2, &format!("rm -f {marker} /tmp/nt-probe.pid")).await?;
    if keep {
        println!("--keep: leaving ~/.nanotunnel in place");
    } else {
        sh(&s2, "rm -rf ~/.nanotunnel").await?;
        println!("removed ~/.nanotunnel");
    }
    s2.disconnect().await?;
    println!("ALL PASS");
    Ok(())
}
