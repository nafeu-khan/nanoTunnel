//! Permission changes (SFTP setstat, recursive scopes, links never followed) and
//! cancelled transfers (single upload/download and a folder upload stopped between
//! files; no partial file may stay). Works only inside a fresh temp folder under /tmp.
//! Skipped unless NT_TEST_SSH is set (host:port with SFTP, user dev, password dev):
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222" \
//!     dev/run.sh cargo test -p ssh-core --test files_perm_cancel_live

use std::sync::Arc;

use ssh_core::files::{Cancel, ChmodScope};
use ssh_core::hostkey::AcceptNew;
use ssh_core::sudo::{sh_quote, wrap_command};
use ssh_core::{Auth, ConnectOptions, Error, SshSession};

async fn connect(target: &str) -> SshSession {
    let (host, port) = target.rsplit_once(':').expect("host:port");
    let opts = ConnectOptions {
        host: host.into(),
        port: port.parse().unwrap(),
        user: "dev".into(),
        auth: Auth::Password { password: "dev".into() },
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-perm-cancel-kh");
    SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await.expect("connect")
}

async fn sh(s: &SshSession, script: &str) -> String {
    let (code, out) = s.exec_capture(&wrap_command(script, None, false)).await.expect("exec");
    let out = String::from_utf8_lossy(&out).to_string();
    assert_eq!(code, Some(0), "{script}: {out}");
    out
}

async fn mode(s: &SshSession, p: &str) -> String {
    sh(s, &format!("stat -c %a {}", sh_quote(p))).await.trim().to_string()
}

#[tokio::test]
async fn chmod_and_cancel() {
    let Ok(targets) = std::env::var("NT_TEST_SSH") else { return eprintln!("NT_TEST_SSH not set: skipped") };
    let Some(target) = targets.split(',').find(|t| !t.is_empty()) else { return };
    let s = connect(target).await;
    if s.sftp().await.is_err() {
        return eprintln!("{target}: no SFTP, skipped");
    }
    let base = sh(&s, "mktemp -d /tmp/nt-perm.XXXXXX").await.trim().to_string();
    let b = sh_quote(&base);
    sh(
        &s,
        &format!(
            "set -e; umask 022; mkdir -p {b}/t/sub; echo 1 > {b}/t/f1; echo 2 > {b}/t/sub/f2; echo o > {b}/outside.txt; \
             ln -s {b}/outside.txt {b}/t/lnk; ln -s {b} {b}/t/sub/up"
        ),
    )
    .await;
    let t = format!("{base}/t");

    // ── permissions ──
    let r = s.chmod(&format!("{t}/f1"), "600", ChmodScope::This, |_, _| {}).await.unwrap();
    assert_eq!((r.done, r.failed), (1, 0));
    assert_eq!(mode(&s, &format!("{t}/f1")).await, "600");

    // Folders only: t and t/sub; files untouched; the link to `base` is not walked.
    let r = s.chmod(&t, "750", ChmodScope::Dirs, |_, _| {}).await.unwrap();
    assert_eq!((r.done, r.failed), (2, 0), "{r:?}");
    assert_eq!(mode(&s, &t).await, "750");
    assert_eq!(mode(&s, &format!("{t}/sub")).await, "750");
    assert_eq!(mode(&s, &format!("{t}/f1")).await, "600");
    assert_eq!(mode(&s, &base).await, "700", "link target folder untouched");

    // Files only: f1 and f2; the link's target stays 644, the folder stays 750.
    let mut prog = (0, 0);
    let r = s.chmod(&t, "640", ChmodScope::Files, |d, n| prog = (d, n)).await.unwrap();
    assert_eq!((r.done, r.failed), (2, 0), "{r:?}");
    assert_eq!(prog, (2, 2));
    assert_eq!(mode(&s, &format!("{t}/sub/f2")).await, "640");
    assert_eq!(mode(&s, &format!("{base}/outside.txt")).await, "644");
    assert_eq!(mode(&s, &t).await, "750");

    // Special bits, and the listing shows them ls-style.
    s.chmod(&format!("{t}/sub"), "1777", ChmodScope::This, |_, _| {}).await.unwrap();
    assert_eq!(mode(&s, &format!("{t}/sub")).await, "1777");
    let l = s.list_dir(&t).await.unwrap();
    assert_eq!(l.entries.iter().find(|e| e.name == "sub").unwrap().mode, "rwxrwxrwt");

    // Everything, then refusals.
    let r = s.chmod(&t, "755", ChmodScope::All, |_, _| {}).await.unwrap();
    assert_eq!((r.done, r.failed), (4, 0), "{r:?}");
    assert_eq!(mode(&s, &format!("{t}/sub/f2")).await, "755");
    assert!(s.chmod(&format!("{t}/lnk"), "777", ChmodScope::This, |_, _| {}).await.is_err(), "links are refused");
    assert_eq!(mode(&s, &format!("{base}/outside.txt")).await, "644");
    assert!(s.chmod(&format!("{t}/f1"), "9z", ChmodScope::This, |_, _| {}).await.is_err());

    // ── cancel ──
    let local = std::env::temp_dir().join(format!("nt-cancel-{}", std::process::id()));
    std::fs::create_dir_all(local.join("dir")).unwrap();
    let big = local.join("big.bin");
    std::fs::write(&big, vec![7u8; 4 << 20]).unwrap();

    // Upload stopped after the first chunk: no remote file left.
    let c = Cancel::default();
    let r = s.upload_with_cancel(&big, &base, &c, |d, _| if d > 0 { c.cancel() }).await;
    assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    assert_eq!(sh(&s, &format!("ls -A {b} | grep -c big || true")).await.trim(), "0", "partial upload removed");

    // Download stopped after the first chunk: neither the file nor the part file stays.
    sh(&s, &format!("head -c 4194304 /dev/zero > {b}/big.bin")).await;
    let c = Cancel::default();
    let dst = local.join("back.bin");
    let r = s.download_with_cancel(&format!("{base}/big.bin"), &dst, &c, |d, _| if d > 0 { c.cancel() }).await;
    assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    assert!(!dst.exists() && !local.join("back.bin.nanotunnel-part").exists(), "partial download removed");

    // Already cancelled: nothing happens at all.
    let r = s.download_with_cancel(&format!("{base}/big.bin"), &dst, &c, |_, _| {}).await;
    assert!(matches!(r, Err(Error::Cancelled)));
    assert!(!dst.exists());

    // Folder upload stopped between files: finished files stay whole, the rest never starts.
    for i in 0..4 {
        std::fs::write(local.join(format!("dir/f{i}")), vec![1u8; 300 * 1024]).unwrap();
    }
    let c = Cancel::default();
    let r = s
        .upload_many_with_cancel(&[local.join("dir")], &base, &c, |_, _| {
            if c.files().0 >= 1 {
                c.cancel()
            }
        })
        .await;
    assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    let (done, planned) = c.files();
    assert_eq!(planned, 4);
    assert!(done < 4, "stopped early ({done}/4)");
    let sizes = sh(&s, &format!("cd {b}/dir && for f in *; do [ -e \"$f\" ] && stat -c %s \"$f\"; done; true")).await;
    let sizes: Vec<&str> = sizes.lines().collect();
    assert!(!sizes.is_empty() && sizes.len() < 4, "{sizes:?}");
    assert!(sizes.iter().all(|n| *n == "307200"), "only whole files stay: {sizes:?}");

    // Downloads of a folder report their file counts too, and finish when not cancelled.
    let c = Cancel::default();
    let into = local.join("into");
    std::fs::create_dir_all(&into).unwrap();
    let r = s.download_many_with_cancel(&[format!("{base}/dir")], &into, &c, |_, _| {}).await.unwrap();
    assert_eq!((r.failed, c.files()), (0, (r.done, r.done)));

    std::fs::remove_dir_all(&local).ok();
    sh(&s, &format!("chmod -R u+rwx {b}; rm -rf -- {b}")).await;
}
