//! Files → Extract against a real sshd: tar.gz into a new folder, the "exists"
//! answer and overwrite, a single .gz, an archive whose member tries to escape
//! with `../`, and the message for a format the server has no program for.
//! Works only inside a fresh temp folder under /tmp. Skipped unless NT_TEST_SSH
//! is set (host:port, user dev, password dev; see dev/sshd/run.sh):
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222" \
//!     dev/run.sh cargo test -p ssh-core --test archive_live

use std::process::Command;
use std::sync::Arc;

use ssh_core::archive::ExtractOutcome;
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
    let kh = std::env::temp_dir().join("nanotunnel-archive-kh");
    SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await.expect("connect")
}

async fn sh(s: &SshSession, script: &str) -> String {
    let (code, out) = s.exec_capture(&wrap_command(script, None, false)).await.expect("exec");
    let out = String::from_utf8_lossy(&out).to_string();
    assert_eq!(code, Some(0), "{script}: {out}");
    out
}

/// Builds a tar locally (GNU tar) and writes it to `remote` through base64.
async fn put_local_tar(s: &SshSession, remote: &str, build: &str) {
    let dir = std::env::temp_dir().join(format!("nt-archive-live-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("w")).unwrap();
    let st = Command::new("sh").args(["-c", build]).current_dir(dir.join("w")).status().unwrap();
    assert!(st.success(), "{build}");
    let bytes = std::fs::read(dir.join("w/out.tar")).unwrap();
    let b64 = base64_encode(&bytes);
    sh(s, &format!("printf %s {} | base64 -d > {}", sh_quote(&b64), sh_quote(remote))).await;
    std::fs::remove_dir_all(&dir).ok();
}

fn base64_encode(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut o = String::new();
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            o.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    o
}

#[tokio::test]
async fn extract_on_a_real_server() {
    let Ok(target) = std::env::var("NT_TEST_SSH") else {
        eprintln!("skipped: set NT_TEST_SSH=127.0.0.1:2222");
        return;
    };
    let s = connect(target.split(',').next().unwrap()).await;
    let base = sh(&s, "mktemp -d /tmp/nt-archive.XXXXXX").await.trim().to_string();
    let b = sh_quote(&base);

    // tar.gz made on the server → new folder; second run says "exists"; overwrite works.
    sh(&s, &format!("set -e; cd {b}; mkdir -p src/sub; echo hi > src/sub/a.txt; tar -czf site.tar.gz -C src .")).await;
    let dest = format!("{base}/site");
    let r = s.extract(&format!("{base}/site.tar.gz"), &dest, false).await.unwrap();
    assert!(matches!(r, ExtractOutcome::Done { .. }), "{r:?}");
    assert_eq!(sh(&s, &format!("cat {}/sub/a.txt", sh_quote(&dest))).await.trim(), "hi");
    let r = s.extract(&format!("{base}/site.tar.gz"), &dest, false).await.unwrap();
    assert!(matches!(r, ExtractOutcome::Exists { .. }), "{r:?}");
    let r = s.extract(&format!("{base}/site.tar.gz"), &dest, true).await.unwrap();
    assert!(matches!(r, ExtractOutcome::Done { .. }), "{r:?}");

    // A single .gz decompresses to a file.
    sh(&s, &format!("set -e; cd {b}; echo 'select 1;' > dump.sql; gzip dump.sql")).await;
    s.extract(&format!("{base}/dump.sql.gz"), &format!("{base}/dump.sql"), false).await.unwrap();
    assert_eq!(sh(&s, &format!("cat {b}/dump.sql")).await.trim(), "select 1;");

    // Member "../evil.txt" must not land outside the destination.
    put_local_tar(&s, &format!("{base}/evil.tar"), "mkdir d && echo x > evil.txt && cd d && tar -cf ../out.tar -P ../evil.txt").await;
    let r = s.extract(&format!("{base}/evil.tar"), &format!("{base}/inner/evil"), false).await;
    let escaped = sh(&s, &format!("[ -e {b}/inner/evil.txt ] && echo yes || echo no")).await;
    assert_eq!(escaped.trim(), "no", "archive member escaped the destination ({r:?})");

    // No unzip/bsdtar/7z/python3 on this test server → a clear message naming them.
    sh(&s, &format!("printf 'PK\\005\\006' > {b}/x.zip")).await;
    match s.extract(&format!("{base}/x.zip"), &format!("{base}/x"), false).await {
        Err(e) => {
            let m = e.to_string();
            if m.contains("no program") {
                assert!(m.contains("unzip") && m.contains("doesn't install"), "{m}");
                assert_eq!(sh(&s, &format!("[ -e {b}/x ] && echo yes || echo no")).await.trim(), "no", "empty folder removed");
            }
        }
        Ok(r) => eprintln!("server can extract zip: {r:?}"),
    }

    sh(&s, &format!("rm -rf {b}")).await;
}
