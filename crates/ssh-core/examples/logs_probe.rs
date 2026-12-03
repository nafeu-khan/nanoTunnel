//! End-to-end check of the log viewer against a real server.
//!   cargo run -p ssh-core --example logs_probe -- <host> <port> <user> <password>

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ssh_core::hostkey::AcceptNew;
use ssh_core::logs::FollowEvent;
use ssh_core::{Auth, ConnectOptions, SshSession};

macro_rules! check {
    ($cond:expr, $($msg:tt)*) => {
        if $cond { println!("  ok   {}", format!($($msg)*)); } else { println!("  FAIL {}", format!($($msg)*)); std::process::exit(1); }
    };
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-logs-kh"), Arc::new(AcceptNew)).await?;

    let d = s.logs_discover().await?;
    println!("discovered {} sources, journal={}, denied={:?}", d.sources.len(), d.journal, d.denied);
    for src in d.sources.iter().take(12) {
        println!("    {:?} {} ({} B, rotated={}, compressed={})", src.group, src.name, src.size, src.rotated, src.compressed);
    }

    // A test log in the home directory.
    let (_, home) = s.exec_capture("echo $HOME").await?;
    let home = String::from_utf8_lossy(&home).trim().to_string();
    let path = format!("{home}/nanotunnel-logs-test-{}.log", std::process::id());
    s.exec_capture(&format!("seq 1 100000 | sed 's/^/line /' > {path}")).await?;

    let t = s.log_tail(&path, 200).await?;
    check!(t.lines.len() == 200, "tail 200 → {} lines", t.lines.len());
    check!(t.lines.first().map(String::as_str) == Some("line 99801") && t.lines.last().map(String::as_str) == Some("line 100000"), "tail content right");
    let t5 = s.log_tail(&path, 5000).await?;
    check!(t5.lines.len() == 5000 && t5.lines[0] == "line 95001", "tail 5000 across chunks");
    check!(s.log_tail("/dev/zero", 10).await.is_err(), "refuses /dev/zero");

    let events = Arc::new(Mutex::new(Vec::<FollowEvent>::new()));
    let (stop, rx) = tokio::sync::oneshot::channel();
    let ev = events.clone();
    let s2 = s.clone();
    let p2 = path.clone();
    let from = t.size;
    let task = tokio::spawn(async move {
        s2.log_follow(&p2, from, rx, move |e| {
            ev.lock().unwrap().push(e);
            true
        })
        .await
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    s.exec_capture(&format!("printf 'new A\\nnew B\\npart' >> {path}")).await?;
    tokio::time::sleep(Duration::from_millis(2000)).await;
    s.exec_capture(&format!("printf 'ial\\n' >> {path}")).await?;
    tokio::time::sleep(Duration::from_millis(2000)).await;
    s.exec_capture(&format!(": > {path}; echo after-truncate >> {path}")).await?;
    tokio::time::sleep(Duration::from_millis(2000)).await;
    // Rotation by rename + new file.
    s.exec_capture(&format!("mv {path} {path}.1; echo rotated-new >> {path}")).await?;
    tokio::time::sleep(Duration::from_millis(7000)).await;
    let _ = stop.send(());
    task.await?;
    let got = events.lock().unwrap().clone();
    let lines: Vec<String> = got.iter().flat_map(|e| if let FollowEvent::Lines { lines } = e { lines.clone() } else { vec![] }).collect();
    println!("follow events: {got:?}");
    check!(lines.starts_with(&["new A".into(), "new B".into(), "partial".into()]), "follow appended lines (partial joined)");
    check!(got.iter().filter(|e| matches!(e, FollowEvent::Rotated)).count() >= 2, "truncate + rotation detected");
    check!(lines.contains(&"after-truncate".into()) && lines.contains(&"rotated-new".into()), "reads after truncate and rotation");
    check!(matches!(got.last(), Some(FollowEvent::Ended)), "ended after stop");

    let dl = std::env::temp_dir().join("nanotunnel-logs-dl.txt");
    let r = s.log_download(&format!("{path}.1"), &dl).await?;
    check!(r.bytes > 0 && !r.truncated, "download {} bytes", r.bytes);

    if d.journal {
        let v = s.journal_view(&Default::default(), 20).await?;
        println!("journal: {} lines, warning={:?}", v.lines.len(), v.warning);
    }
    let _ = s.exec_capture(&format!("rm -f {path} {path}.1")).await;
    println!("all good");
    Ok(())
}
