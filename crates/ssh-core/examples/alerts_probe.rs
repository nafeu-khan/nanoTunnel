//! End-to-end check of on-server alerts (status / test / install / uninstall).
//!   cargo run -p ssh-core --example alerts_probe -- <host> <port> <user> <password>
//! Install needs `crontab` on the server; without it the probe checks that
//! install fails cleanly and leaves no files behind.

use std::sync::Arc;

use ssh_core::alerts::{Channels, RuleCfg, ServerAlertConfig};
use ssh_core::hostkey::AcceptNew;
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
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-alerts-kh"), Arc::new(AcceptNew)).await?;
    let r = |t: f64, n: u32| RuleCfg { enabled: true, threshold: t, count: n };
    let cfg = ServerAlertConfig {
        server_name: "probe 'quoted' $(id)".into(),
        channels: Channels { webhook_url: "http://127.0.0.1:9/hook".into(), ..Default::default() },
        cpu: r(85.0, 3),
        mem: r(90.0, 3),
        swap: r(80.0, 3),
        load: r(2.0, 3),
        disk: r(85.0, 1),
        interval_min: 5,
        cooldown_min: 10,
    };

    let st = s.alerts_status().await?;
    println!("status before: {st:?}");

    let t = s.alerts_test(&cfg).await?;
    println!("test output:\n{}", t.output);
    check!(t.output.contains("test from probe 'quoted' $(id)"), "inline --test ran with quoted server name");
    check!(t.output.contains("webhook: FAILED"), "webhook failure reported");

    match s.alerts_install(&cfg).await {
        Ok(st) => {
            println!("installed: {st:?}");
            check!(st.installed && st.interval_min == Some(5), "cron line + script present");
            let sftp = s.sftp().await?;
            let conf = sftp.metadata(".nanotunnel/alerts/alert.conf").await?;
            check!(conf.permissions.unwrap_or(0) & 0o777 == 0o600, "alert.conf is 600");
            let sh = sftp.metadata(".nanotunnel/alerts/alert.sh").await?;
            check!(sh.permissions.unwrap_or(0) & 0o777 == 0o700, "alert.sh is 700");
            let (code, out) = s.exec_capture("$HOME/.nanotunnel/alerts/alert.sh; echo rc=$?; cat $HOME/.nanotunnel/alerts/alert-state/last-run").await?;
            println!("run: {code:?} {}", String::from_utf8_lossy(&out));
            check!(String::from_utf8_lossy(&out).contains("rc=0"), "installed script runs");
            // Reinstall must not duplicate the cron line.
            let st = s.alerts_install(&ServerAlertConfig { interval_min: 15, ..cfg.clone() }).await?;
            let (_, out) = s.exec_capture("crontab -l | grep -cE '# (nanotunnel|ops)-alert$'").await?;
            check!(String::from_utf8_lossy(&out).trim() == "1" && st.interval_min == Some(15), "reinstall replaces the line");
            s.alerts_uninstall().await?;
            let st = s.alerts_status().await?;
            check!(!st.installed && st.cron_line.is_none() && st.version.is_none(), "uninstalled");

            // A legacy install (older versions: ~/.ops, "# ops-alert") is detected as outdated,
            // and installing migrates it (legacy line + files gone, one current line).
            s.exec_capture("sh -c 'mkdir -p ~/.ops && printf \"#!/bin/sh\\necho 2\\n\" > ~/.ops/alert.sh && chmod 700 ~/.ops/alert.sh && (crontab -l 2>/dev/null; echo \"*/5 * * * * \\$HOME/.ops/alert.sh >/dev/null 2>&1 # ops-alert\") | crontab -'").await?;
            let st = s.alerts_status().await?;
            check!(st.installed && st.outdated && st.version.as_deref() == Some("2"), "legacy install detected as outdated: {st:?}");
            let st = s.alerts_install(&cfg).await?;
            let (_, out) = s.exec_capture("crontab -l | grep -cE '# (nanotunnel|ops)-alert$'; crontab -l | grep -c '# ops-alert$'; test -e ~/.ops && echo legacy-dir-left || echo legacy-dir-gone").await?;
            let out = String::from_utf8_lossy(&out);
            check!(st.installed && !st.outdated && out.split_whitespace().collect::<Vec<_>>() == ["1", "0", "legacy-dir-gone"], "legacy install migrated: {st:?} {out:?}");
            s.alerts_uninstall().await?;
            let st = s.alerts_status().await?;
            check!(!st.installed && st.cron_line.is_none(), "uninstalled again");
        }
        Err(e) => {
            println!("install failed (expected without crontab): {e}");
            let st = s.alerts_status().await?;
            check!(!st.crontab, "server really has no crontab");
            let sftp = s.sftp().await?;
            check!(!sftp.try_exists(".nanotunnel/alerts/alert.conf").await?, "no alert.conf left behind");
            s.alerts_uninstall().await?;
        }
    }
    println!("done");
    Ok(())
}
