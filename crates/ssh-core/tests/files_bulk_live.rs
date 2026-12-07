//! Bulk file actions against a real sshd: recursive delete (SFTP walk, the
//! `rm -rf` exec path, and the no-SFTP fallback), refused targets, move and
//! multi-download. Works only inside a fresh temp folder under /tmp. Skipped
//! unless NT_TEST_SSH is set (comma-separated host:port, user dev, password dev;
//! see dev/sshd/run.sh). :2222 has SFTP, :2223 has not (exec fallback only):
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222,127.0.0.1:2223" \
//!     dev/run.sh cargo test -p ssh-core --test files_bulk_live

use std::sync::Arc;

use ssh_core::hostkey::AcceptNew;
use ssh_core::sudo::{sh_quote, wrap_command};
use ssh_core::{Auth, ConnectOptions, SshSession};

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
    let kh = std::env::temp_dir().join("nanotunnel-files-bulk-kh");
    SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await.expect("connect")
}

async fn sh(s: &SshSession, script: &str) -> String {
    let (code, out) = s.exec_capture(&wrap_command(script, None, false)).await.expect("exec");
    let out = String::from_utf8_lossy(&out).to_string();
    assert_eq!(code, Some(0), "{script}: {out}");
    out
}

async fn exists(s: &SshSession, p: &str) -> bool {
    sh(s, &format!("if [ -e {0} ] || [ -L {0} ]; then echo y; else echo n; fi", sh_quote(p))).await.trim() == "y"
}

/// base/outside/keep.txt, and base/tree with nested folders, an odd name and a
/// link to base/outside (which must survive the delete).
async fn make_tree(s: &SshSession, base: &str) -> String {
    let b = sh_quote(base);
    sh(
        s,
        &format!(
            "set -e; mkdir -p {b}/outside {b}/tree/a/b/c {b}/tree/empty; echo keep > {b}/outside/keep.txt; \
             echo 1 > {b}/tree/a/b/c/deep.txt; echo 2 > {b}/tree/a/f2; echo 3 > {b}/tree/\"it's here\"; \
             ln -s {b}/outside {b}/tree/a/link-to-outside; ln -s {b}/outside/keep.txt {b}/tree/file-link"
        ),
    )
    .await;
    format!("{base}/tree")
}

async fn check_deleted(s: &SshSession, base: &str) {
    assert!(!exists(s, &format!("{base}/tree")).await, "tree removed");
    assert!(exists(s, &format!("{base}/outside/keep.txt")).await, "symlink target survives");
}

#[tokio::test]
async fn bulk_actions() {
    let Ok(targets) = std::env::var("NT_TEST_SSH") else { return eprintln!("NT_TEST_SSH not set: skipped") };
    for target in targets.split(',').filter(|t| !t.is_empty()) {
        let s = connect(target).await;
        let base = sh(&s, "mktemp -d /tmp/nt-bulk.XXXXXX").await.trim().to_string();
        assert!(base.starts_with("/tmp/nt-bulk."));
        let has_sftp = s.sftp().await.is_ok();
        eprintln!("{target}: sftp={has_sftp} base={base}");

        // Refused targets never reach the server.
        let home = sh(&s, "cd && pwd -P").await.trim().to_string();
        let parent_of_home = home.rsplit_once('/').map(|(p, _)| p.to_string()).unwrap();
        let bad = vec!["/".to_string(), home.clone(), format!("{home}/"), format!("{base}/../etc"), "relative".into(), parent_of_home];
        let r = s.remove_many(&bad, |_, _| {}).await.unwrap();
        assert_eq!((r.done, r.failed as usize), (0, bad.len()), "{r:?}");
        assert!(exists(&s, &home).await);

        if has_sftp {
            // 1. Entry by entry over SFTP.
            let tree = make_tree(&s, &base).await;
            let mut last = (0, 0);
            let r = s.remove_many_with(std::slice::from_ref(&tree), usize::MAX, |d, t| last = (d, t)).await.unwrap();
            assert_eq!(r.failed, 0, "{r:?}");
            assert!(!r.used_exec);
            // tree, a, b, c, empty + deep.txt, f2, odd name, 2 links
            assert_eq!(r.done, 10, "{r:?}");
            assert_eq!(last, (10, 10));
            check_deleted(&s, &base).await;

            // 2. Large-tree path: one rm -rf exec.
            let tree = make_tree(&s, &base).await;
            let r = s.remove_many_with(std::slice::from_ref(&tree), 0, |_, _| {}).await.unwrap();
            assert!(r.used_exec && r.failed == 0, "{r:?}");
            check_deleted(&s, &base).await;

            // 3. A link to a folder as the target itself: only the link goes.
            sh(&s, &format!("ln -s {0}/outside {0}/lnk", sh_quote(&base))).await;
            let r = s.remove_many(&[format!("{base}/lnk")], |_, _| {}).await.unwrap();
            assert_eq!((r.done, r.failed), (1, 0), "{r:?}");
            assert!(!exists(&s, &format!("{base}/lnk")).await);
            assert!(exists(&s, &format!("{base}/outside/keep.txt")).await);

            // Move: two items into a folder; existing name and folder-into-itself refused.
            sh(&s, &format!("cd {} && mkdir dest && echo a > m1 && mkdir m2 && echo x > dest/m1", sh_quote(&base))).await;
            let r = s.move_many(&[format!("{base}/m1"), format!("{base}/m2"), format!("{base}/dest")], &format!("{base}/dest")).await.unwrap();
            assert_eq!((r.done, r.failed), (1, 2), "{r:?}");
            assert!(exists(&s, &format!("{base}/dest/m2")).await && exists(&s, &format!("{base}/m1")).await);

            // Download: a folder (recursive, link to a folder skipped) and a file.
            let tree = make_tree(&s, &base).await;
            let local = std::env::temp_dir().join(format!("nt-bulk-dl-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&local);
            std::fs::create_dir_all(&local).unwrap();
            let r = s.download_many(&[tree.clone(), format!("{base}/outside/keep.txt")], &local, |_, _| {}).await.unwrap();
            assert_eq!(r.failed, 0, "{r:?}");
            assert_eq!(r.done, 5, "{r:?}"); // deep.txt, f2, odd name, file-link (content), keep.txt
            assert_eq!(r.skipped.len(), 1, "{r:?}"); // link-to-outside
            assert_eq!(std::fs::read_to_string(local.join("tree/a/b/c/deep.txt")).unwrap(), "1\n");
            assert_eq!(std::fs::read_to_string(local.join("tree/file-link")).unwrap(), "keep\n");
            assert!(local.join("tree/empty").is_dir());
            // Never overwrites.
            let r = s.download_many(&[format!("{base}/outside/keep.txt")], &local, |_, _| {}).await.unwrap();
            assert_eq!((r.done, r.failed), (0, 1), "{r:?}");

            // Upload: a local folder (recursive, links skipped) and a file.
            let up = local.join("up");
            std::fs::create_dir_all(up.join("site/css")).unwrap();
            std::fs::create_dir_all(up.join("site/empty")).unwrap();
            std::fs::write(up.join("site/index.html"), "<p>hi</p>").unwrap();
            std::fs::write(up.join("site/css/a.css"), "a{}").unwrap();
            std::fs::write(up.join("one.txt"), "one").unwrap();
            std::os::unix::fs::symlink(&up, up.join("site/loop")).unwrap();
            let mut prog = (0, 0);
            let r = s.upload_many(&[up.join("site"), up.join("one.txt")], &base, |d, t| prog = (d, t)).await.unwrap();
            assert_eq!((r.done, r.failed, r.skipped.len()), (3, 0, 1), "{r:?}");
            assert_eq!(prog, (r.bytes, r.bytes));
            assert_eq!(sh(&s, &format!("cat {}", sh_quote(&format!("{base}/site/css/a.css")))).await, "a{}");
            assert!(exists(&s, &format!("{base}/site/empty")).await);
            assert!(!exists(&s, &format!("{base}/site/loop")).await);
            // Again into the existing folder: merged, existing files are errors, new ones go up.
            std::fs::write(up.join("site/css/new.css"), "b{}").unwrap();
            let r = s.upload_many(&[up.join("site")], &base, |_, _| {}).await.unwrap();
            assert_eq!((r.done, r.failed), (1, 2), "{r:?}");
            assert!(exists(&s, &format!("{base}/site/css/new.css")).await);
            sh(&s, &format!("rm -rf -- {}", sh_quote(&format!("{base}/site")))).await;
            std::fs::remove_dir_all(&local).unwrap();
            let r = s.remove_many(&[tree], |_, _| {}).await.unwrap();
            assert_eq!(r.failed, 0, "{r:?}");
            check_deleted(&s, &base).await;
        } else {
            // No SFTP: the exec fallback.
            let tree = make_tree(&s, &base).await;
            let r = s.remove_many(&[tree], |_, _| {}).await.unwrap();
            assert!(r.used_exec && r.failed == 0 && r.done == 1, "{r:?}");
            check_deleted(&s, &base).await;
        }

        sh(&s, &format!("rm -rf -- {}", sh_quote(&base))).await;
    }
}
