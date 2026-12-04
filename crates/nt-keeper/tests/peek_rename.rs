//! Runs the real binary against a private $NT_HOME: start a session (stdin at
//! EOF, so the client detaches at once and the daemon keeps running), peek,
//! rename, peek under the new name, then kill.
#![cfg(target_os = "linux")]

use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

fn keeper(home: &std::path::Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nt-keeper"))
        .args(args)
        .env("NT_HOME", home)
        .stdin(Stdio::null())
        .output()
        .expect("run nt-keeper")
}

fn text(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).into_owned()
}

/// Peeks until `want` shows up (the shell needs a moment to print).
fn peek_until(home: &std::path::Path, name: &str, want: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let o = keeper(home, &["peek", name, "--lines", "15"]);
        let t = text(&o);
        if (o.status.success() && t.contains(want)) || Instant::now() > deadline {
            return t;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn peek_rename_kill() {
    let home = std::env::temp_dir().join(format!("nt-keeper-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    let script = "printf '\\033[31mred\\033[m line\\n'; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo row-$i; done; exec sleep 60";
    let o = keeper(&home, &["attach", "t-one", "--cols", "60", "--rows", "30", "--", "sh", "-c", script]);
    assert!(o.status.success(), "attach: {o:?}");

    let t = peek_until(&home, "t-one", "row-20");
    assert!(t.ends_with("row-20\n"), "{t:?}");
    assert_eq!(t.lines().count(), 15, "{t:?}");
    assert!(!t.contains('\x1b'), "plain text only: {t:?}");
    let all = text(&keeper(&home, &["peek", "t-one"]));
    assert!(all.starts_with("red line\n"), "{all:?}");

    // Peeking is not attaching: the session still has no clients.
    let list = text(&keeper(&home, &["list"]));
    assert!(list.contains("\"name\":\"t-one\"") && list.contains("\"clients\":0"), "{list}");

    // A second session blocks renaming onto its name.
    assert!(keeper(&home, &["attach", "t-two", "--", "sh", "-c", "exec sleep 60"]).status.success());
    assert_eq!(keeper(&home, &["rename", "t-one", "t-two"]).status.code(), Some(3));
    assert_eq!(keeper(&home, &["rename", "nope", "t-new"]).status.code(), Some(1));
    assert_eq!(keeper(&home, &["peek", "nope"]).status.code(), Some(1));

    let o = keeper(&home, &["rename", "t-one", "t-new"]);
    assert!(o.status.success(), "rename: {o:?}");
    assert!(!home.join("run/t-one.sock").exists() && home.join("run/t-new.sock").exists());
    let list = text(&keeper(&home, &["list"]));
    assert!(list.contains("\"name\":\"t-new\"") && !list.contains("t-one"), "{list}");
    assert!(peek_until(&home, "t-new", "row-20").contains("row-20"));
    assert_eq!(keeper(&home, &["peek", "t-one"]).status.code(), Some(1));

    assert!(keeper(&home, &["kill", "t-new"]).status.success());
    assert!(keeper(&home, &["kill", "t-two"]).status.success());
    assert_eq!(text(&keeper(&home, &["list"])).trim(), "[]");
    let _ = std::fs::remove_dir_all(&home);
}
