//! End-to-end check of the cron feature against a real server.
//!   cargo run -p ssh-core --example cron_probe -- <host> <port> <user> <password> [--fake]
//! `--fake` installs a stand-in `crontab` script for the user (for test servers
//! without cron) via ~/.bashrc and removes it again at the end.

use std::sync::Arc;

use ssh_core::cron::{CronChange, JobSpec, CHANGED_MSG};
use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

macro_rules! check {
    ($cond:expr, $($msg:tt)*) => {
        if $cond { println!("  ok   {}", format!($($msg)*)); } else { println!("  FAIL {}", format!($($msg)*)); std::process::exit(1); }
    };
}

const FAKE: &str = r#"mkdir -p ~/.nanotunnel-fakebin && cat > ~/.nanotunnel-fakebin/crontab <<'EOF'
#!/bin/sh
f="$HOME/.nanotunnel-fakecrontab"
case "$1" in
  -l) if [ -f "$f" ]; then cat "$f"; else echo "no crontab for $(id -un)" >&2; exit 1; fi ;;
  -) t=$(mktemp); cat > "$t"
     if grep -q '^61 ' "$t"; then echo '"-":1: bad minute' >&2; echo "errors in crontab file, can't install." >&2; rm -f "$t"; exit 1; fi
     mv "$t" "$f" ;;
esac
EOF
chmod +x ~/.nanotunnel-fakebin/crontab; rm -f ~/.nanotunnel-fakecrontab; sed -i '/nanotunnel-cron-probe/d' ~/.bashrc; sed -i '1i export PATH=$HOME/.nanotunnel-fakebin:$PATH # nanotunnel-cron-probe' ~/.bashrc"#;
const UNFAKE: &str = "sed -i '/nanotunnel-cron-probe/d' ~/.bashrc; rm -rf ~/.nanotunnel-fakebin ~/.nanotunnel-fakecrontab ~/.nanotunnel/cron-backups/crontab.bak.*; rmdir ~/.nanotunnel/cron-backups ~/.nanotunnel 2>/dev/null; true";

fn spec(name: Option<&str>, s: &str, c: &str) -> JobSpec {
    JobSpec { name: name.map(String::from), schedule: s.into(), command: c.into(), paused: false }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let a: Vec<String> = std::env::args().collect();
    let fake = a.iter().any(|x| x == "--fake");
    let opts = ConnectOptions {
        host: a[1].clone(),
        port: a[2].parse()?,
        user: a[3].clone(),
        auth: Auth::Password { password: a[4].clone() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-cron-kh"), Arc::new(AcceptNew)).await?;
    if fake {
        s.exec_capture(&format!("sh -c {}", ssh_core::cron::sh_quote(FAKE))).await?;
    }
    let result = run(&s).await;
    if fake {
        s.exec_capture(&format!("sh -c {}", ssh_core::cron::sh_quote(UNFAKE))).await?;
    }
    result
}

async fn run(s: &SshSession) -> Result<(), Box<dyn std::error::Error>> {
    let o = s.cron_load().await?;
    let u = o.user;
    println!("user={} now={} tz={} {} has_crontab={} jobs={}", u.user, u.now, u.tz_offset, u.tz, u.has_crontab, u.parsed.jobs.len());
    println!("system: {} jobs, run-parts {:?}, errors {:?}", o.system.jobs.len(), o.system.run_parts.iter().map(|r| (&r.period, r.scripts.len())).collect::<Vec<_>>(), o.system.errors);
    check!(u.now > 1_700_000_000, "server clock read");

    // Add two jobs (one named), plus a managed alert line written by "someone else".
    let mut base = u.text.clone();
    let u = s.cron_save(&base, &CronChange::Add { job: spec(Some("Probe job"), "*/5 * * * *", "echo hello") }).await?;
    check!(u.parsed.jobs.iter().any(|j| j.name.as_deref() == Some("Probe job")), "add named job");
    base = u.text.clone();
    let u = s.cron_save(&base, &CronChange::Add { job: spec(None, "0 3 * * *", "echo two") }).await?;
    check!(u.parsed.jobs.len() >= 2, "add second job ({} jobs)", u.parsed.jobs.len());

    // Stale base is refused.
    let stale = s.cron_save(&base, &CronChange::Add { job: spec(None, "@daily", "true") }).await;
    check!(stale.as_ref().err().map(|e| e.to_string()) == Some(CHANGED_MSG.to_string()), "stale base refused: {:?}", stale.err().map(|e| e.to_string()));

    // crontab rejects → stderr surfaced (fake script rejects minute 61, but our validator catches it first).
    let bad = s.cron_save(&u.text, &CronChange::Add { job: spec(None, "61 * * * *", "x") }).await;
    check!(bad.as_ref().err().map(|e| e.to_string()).unwrap_or_default().contains("bad minute"), "invalid schedule refused: {:?}", bad.err().map(|e| e.to_string()));

    let probe = u.parsed.jobs.iter().find(|j| j.name.as_deref() == Some("Probe job")).unwrap().clone();
    let u = s.cron_save(&u.text, &CronChange::SetPaused { lines: vec![probe.line], paused: true }).await?;
    check!(u.parsed.jobs.iter().any(|j| j.paused && j.command == "echo hello"), "pause");
    check!(u.text.contains("#nanotunnel-paused# */5 * * * * echo hello"), "paused marker in crontab");
    let probe = u.parsed.jobs.iter().find(|j| j.command == "echo hello").unwrap().clone();
    let u = s.cron_save(&u.text, &CronChange::Duplicate { line: probe.line }).await?;
    check!(u.parsed.jobs.iter().filter(|j| j.command == "echo hello").count() == 2, "duplicate");
    let dup = u.parsed.jobs.iter().find(|j| j.name.as_deref() == Some("Probe job (copy)")).unwrap().clone();
    let u = s.cron_save(&u.text, &CronChange::Delete { line: dup.line }).await?;
    check!(u.parsed.jobs.iter().filter(|j| j.command == "echo hello").count() == 1, "delete");

    // Lines written by older versions (legacy `# ops-name:` / `#ops-paused# `) are still understood.
    s.exec_capture("sh -c '(crontab -l; printf \"# ops-name: Legacy job\\n#ops-paused# 0 4 * * * echo legacy\\n\") | crontab -'").await?;
    let u = s.cron_user().await?;
    let legacy = u.parsed.jobs.iter().find(|j| j.command == "echo legacy").cloned();
    check!(legacy.as_ref().is_some_and(|j| j.paused && j.name.as_deref() == Some("Legacy job")), "legacy name + paused markers parsed: {legacy:?}");
    let u = s.cron_save(&u.text, &CronChange::SetPaused { lines: vec![legacy.unwrap().line], paused: false }).await?;
    check!(u.text.contains("# ops-name: Legacy job\n0 4 * * * echo legacy\n"), "legacy job resumed, untouched name line kept byte for byte");
    let j = u.parsed.jobs.iter().find(|j| j.command == "echo legacy").unwrap().clone();
    let u = s.cron_save(&u.text, &CronChange::Update { line: j.line, job: spec(Some("Legacy job"), "0 4 * * *", "echo legacy") }).await?;
    check!(u.text.contains("# nanotunnel-name: Legacy job\n0 4 * * * echo legacy\n") && !u.text.contains("ops-name"), "edited legacy job converted to the new marker");

    // Backups
    let (_, ls) = s.exec_capture("sh -c 'stat -c %a ~/.nanotunnel/cron-backups; ls ~/.nanotunnel/cron-backups | grep -c crontab.bak'").await?;
    let ls = String::from_utf8_lossy(&ls);
    println!("  backups: {}", ls.replace('\n', " "));
    check!(ls.starts_with("700"), "~/.nanotunnel/cron-backups is mode 700");

    // Run now (with % → stdin) and env from the crontab
    let env = vec![ssh_core::cron::EnvVar { name: "FOO".into(), value: "it's set".into() }];
    let r = s.cron_run("echo \"$FOO\"; cat; echo err >&2; exit 3%line one%line two", &env).await?;
    println!("  run: {:?}", r);
    check!(r.exit_code == Some(3) && r.stdout == "it's set\nline one\nline two\n" && r.stderr == "err\n", "run now: exit, stdout (env + %stdin), stderr");

    match s.cron_timers().await {
        Ok(t) => println!("  timers: {} ({:?})", t.len(), t.first()),
        Err(e) => println!("  timers unavailable (expected without systemd): {e}"),
    }

    // Clean up our jobs.
    let mut u = s.cron_user().await?;
    while let Some(j) = u.parsed.jobs.iter().find(|j| j.command == "echo hello" || j.command == "echo two" || j.command == "echo legacy").cloned() {
        u = s.cron_save(&u.text, &CronChange::Delete { line: j.line }).await?;
    }
    check!(!u.parsed.jobs.iter().any(|j| j.command.starts_with("echo ")), "cleanup");
    println!("all good");
    Ok(())
}
