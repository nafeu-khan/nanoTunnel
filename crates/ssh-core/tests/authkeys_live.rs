//! Key manager against a real sshd: install (twice), list, log in with the new
//! key, refuse removing the session's own key, remove. Only touches the lines it
//! adds. Skipped unless NT_TEST_SSH is set (comma-separated host:port, user dev,
//! password dev; see dev/sshd/run.sh), e.g. both dev servers (SFTP and exec path):
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222,127.0.0.1:2223" \
//!     dev/run.sh cargo test -p ssh-core --test authkeys_live

use std::sync::Arc;

use ssh_core::authkeys;
use ssh_core::hostkey::AcceptNew;
use ssh_core::{Auth, ConnectOptions, SshSession};

async fn connect(target: &str, auth: Auth) -> ssh_core::Result<SshSession> {
    let (host, port) = target.rsplit_once(':').expect("host:port");
    let opts = ConnectOptions {
        host: host.into(),
        port: port.parse().unwrap(),
        user: "dev".into(),
        auth,
        connect_timeout_secs: 10,
        keepalive_secs: 45,
    };
    let kh = std::env::temp_dir().join("nanotunnel-authkeys-kh");
    SshSession::connect(&opts, kh, Arc::new(AcceptNew)).await
}

fn password() -> Auth {
    Auth::Password { password: "dev".into() }
}

async fn run_one(target: &str) {
    let s = connect(target, password()).await.expect("password login");
    let before = authkeys::list(&s).await.expect("list");
    assert_eq!(before.session_key, None, "password login has no session key");

    let tag = format!("nt-test-{}-{}", std::process::id(), target.replace([':', '.'], "-"));
    let (k1_priv, k1_pub) = authkeys::generate_ed25519(&format!("{tag}-1"), None).unwrap();
    let (_, k2_pub) = authkeys::generate_ed25519(&format!("{tag}-2"), None).unwrap();

    assert!(authkeys::install(&s, &k1_pub).await.expect("install k1"));
    assert!(!authkeys::install(&s, &k1_pub).await.expect("install k1 again"), "second install must be a no-op");
    assert!(authkeys::install(&s, &k2_pub).await.expect("install k2"));

    let (_, modes) = s
        .exec_capture("sh -c 'stat -c %a \"$HOME/.ssh\" \"$HOME/.ssh/authorized_keys\"'")
        .await
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&modes).split_whitespace().collect::<Vec<_>>(), ["700", "600"]);

    let mid = authkeys::list(&s).await.unwrap();
    assert_eq!(mid.entries.len(), before.entries.len() + 2);
    let k1 = mid.entries.iter().find(|e| e.comment == format!("{tag}-1")).expect("k1 listed").clone();
    assert!(!k1.current);

    // Log in with the new key: it is now the session's key and cannot be removed through it.
    let ks = connect(target, Auth::KeyPem { pem: k1_priv, passphrase: None }).await.expect("key login");
    let as_key = authkeys::list(&ks).await.unwrap();
    assert_eq!(as_key.session_key, k1.fingerprint);
    assert!(as_key.entries.iter().any(|e| e.current && e.comment == format!("{tag}-1")));
    let err = authkeys::remove(&ks, k1.line, &k1.raw).await.expect_err("own key must be refused");
    assert!(err.to_string().contains("current session"), "{err}");

    // A stale line number/content is refused.
    assert!(authkeys::remove(&s, k1.line, "ssh-ed25519 AAAA stale").await.is_err());

    // Remove both through the password session; everything else is untouched.
    for c in [format!("{tag}-2"), format!("{tag}-1")] {
        let l = authkeys::list(&s).await.unwrap();
        let e = l.entries.iter().find(|e| e.comment == c).unwrap();
        authkeys::remove(&s, e.line, &e.raw).await.expect("remove");
    }
    let after = authkeys::list(&s).await.unwrap();
    assert_eq!(after.entries.iter().map(|e| &e.raw).collect::<Vec<_>>(), before.entries.iter().map(|e| &e.raw).collect::<Vec<_>>());
    let _ = ks.disconnect().await;
    let _ = s.disconnect().await;
}

#[tokio::test]
async fn install_list_remove() {
    let Ok(targets) = std::env::var("NT_TEST_SSH") else { return eprintln!("NT_TEST_SSH not set: skipped") };
    for t in targets.split(',').filter(|t| !t.is_empty()) {
        eprintln!("authkeys live test on {t}");
        run_one(t).await;
    }
}
