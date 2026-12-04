//! End-to-end check of sudo + server administration against a real server.
//!   cargo run -p ssh-core --example sudo_probe -- <host> <port> <user> <password> [sudo-password]
//! Without a sudo password it only checks the mode (root / NOPASSWD / password / missing).

use std::sync::Arc;

use ssh_core::admin::{ServiceAction, UpdateTask};
use ssh_core::hostkey::AcceptNew;
use ssh_core::sudo::SudoError;
use ssh_core::{Auth, ConnectOptions, SshSession};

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
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-sudo-kh"), Arc::new(AcceptNew)).await?;

    let st = s.sudo_status().await?;
    println!("sudo status: {st:?}");

    match s.exec_sudo("id -un").await {
        Ok(o) => println!("exec_sudo without password -> {:?} {:?}", o.code, o.stdout.trim()),
        Err(e) => println!("exec_sudo without password -> error {e}"),
    }

    if let Some(pw) = a.get(5) {
        let wrong = s.sudo_set_password("definitely-wrong".into()).await;
        println!("set wrong password -> {:?}", wrong.as_ref().err().map(|e| e.to_string()));
        assert!(st.mode != ssh_core::sudo::SudoMode::Password || matches!(wrong, Err(SudoError::WrongPassword)));
        println!("status after wrong: {:?}", s.sudo_status().await?);

        s.sudo_set_password(pw.clone()).await?;
        println!("status after right: {:?}", s.sudo_status().await?);
        let o = s.exec_sudo("id -un; printf '%s\\n' \"it's\" '$HOME'; cat").await?;
        println!("exec_sudo -> code {:?} stdout {:?} stderr {:?}", o.code, o.stdout, o.stderr);
        assert_eq!(o.stdout, "root\nit's\n$HOME\n", "password must not leak into the command's stdin");

        let o = s.exec_sudo("exit 7").await?;
        println!("exit 7 -> {:?}", o.code);

        let r = s.service_action("nanotunnel-nonexistent", ServiceAction::Restart).await;
        println!("service restart (missing unit) -> {r:?}");
        println!("bad unit -> {:?}", s.service_action("x;id", ServiceAction::Stop).await.err().map(|e| e.to_string()));

        let du = s.disk_usage("/root", false).await;
        println!("du /root as user -> {:?}", du.map(|r| (r.total_kb, r.entries.len(), r.unreadable)).map_err(|e| e.to_string()));
        let du = s.disk_usage("/var", true).await?;
        println!("du /var with sudo -> total {} KiB, unreadable {}, top {:?}", du.total_kb, du.unreadable, du.entries.iter().take(4).map(|e| (&e.name, e.kb)).collect::<Vec<_>>());

        let fw = s.firewall_status().await?;
        println!("firewall -> tool {:?} active {:?} rules {:?}", fw.tool, fw.active, fw.rules);

        if a.iter().any(|x| x == "--refresh") {
            let mut n = 0usize;
            let mut cb = |b: &[u8]| n += b.len();
            let o = s.updates_run("apt", UpdateTask::Refresh, &mut cb).await?;
            println!("apt-get update -> code {:?}, streamed {n} bytes", o.code);
        }
    }

    let du = s.disk_usage("/usr", false).await?;
    println!("du /usr -> total {} KiB, {} folders, unreadable {}, timed out {}", du.total_kb, du.entries.len(), du.unreadable, du.timed_out);
    let up = s.updates_check().await?;
    println!(
        "updates -> manager {:?}, {} pending, security {:?}, reboot {}, lists age {:?}",
        up.manager,
        up.updates.len(),
        up.security,
        up.reboot_required,
        up.lists_age_secs
    );
    for u in up.updates.iter().take(5) {
        println!("  {u:?}");
    }

    s.disconnect().await?;
    Ok(())
}
