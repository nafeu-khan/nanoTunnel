//! FTP / FTPS against the throwaway vsftpd from dev/ftpd/run.sh (user dev, password dev):
//! list, upload, download, rename, mkdir, move, recursive delete, editor load/save, chmod,
//! resumed transfers, and the certificate trust flow for explicit and implicit FTPS.
//! Skipped unless NT_TEST_FTP is set to the host (ports 2121 and 2990):
//!   dev/ftpd/run.sh
//!   NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_FTP=127.0.0.1" dev/run.sh cargo test -p ssh-core --test ftp_live
//!   docker rm -f nanotunnel-ftpd

use std::path::PathBuf;
use std::sync::Arc;

use ssh_core::files::EntryKind;
use ssh_core::ftp::{CertTrust, FtpConfig, FtpSession, Security};
use ssh_core::Error;

fn host() -> Option<String> {
    std::env::var("NT_TEST_FTP").ok().filter(|h| !h.is_empty())
}

fn cfg(host: &str, port: u16, security: Security) -> FtpConfig {
    FtpConfig { host: host.into(), port, user: "dev".into(), password: "dev".into(), security, passive: true }
}

fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("nt-ftp-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Expects the untrusted-certificate error, trusts the fingerprint (once), connects.
async fn connect_tls(host: &str, port: u16, security: Security, trust: Arc<CertTrust>) -> FtpSession {
    let err = FtpSession::connect(cfg(host, port, security), trust.clone()).await.err().expect("self-signed cert must not be accepted silently");
    let Error::CertUntrusted { fingerprint, changed, .. } = err else { panic!("expected CertUntrusted, got {err}") };
    assert_eq!(fingerprint.len(), 95, "SHA-256 as AA:BB:…");
    assert!(!changed);
    trust.trust(host, port, &fingerprint, false).unwrap();
    FtpSession::connect(cfg(host, port, security), trust).await.expect("connect after trusting")
}

async fn exercise(s: &FtpSession, tag: &str) {
    let local = tmpdir(tag);
    let home = s.list_dir("").await.expect("list home").path;
    let base = s.mkdir(&home, &format!("t-{tag}-{}", std::process::id())).await.expect("mkdir");

    // Upload a binary-ish file (CR/LF must survive: binary mode).
    let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).chain(*b"a\r\nb\n").collect();
    let src = local.join("up file.bin");
    std::fs::write(&src, &data).unwrap();
    let mut last = (0, 0);
    let remote = s.upload(&src, &base, |d, t| last = (d, t)).await.expect("upload");
    assert_eq!(remote, format!("{base}/up file.bin"));
    assert_eq!(last, (data.len() as u64, data.len() as u64));
    assert!(matches!(s.upload(&src, &base, |_, _| {}).await, Err(Error::Exists(_))), "never overwrites");

    let l = s.list_dir(&base).await.expect("list");
    assert_eq!(l.path, base);
    let e = l.entries.iter().find(|e| e.name == "up file.bin").expect("uploaded file listed");
    assert_eq!((e.kind, e.size), (EntryKind::File, data.len() as u64));
    assert!(!l.entries.iter().any(|e| e.name.ends_with(".nanotunnel-part")), "part file renamed into place");

    // Download.
    let dst = local.join("down.bin");
    let n = s.download(&remote, &dst, |_, _| {}).await.expect("download");
    assert_eq!(n, data.len() as u64);
    assert_eq!(std::fs::read(&dst).unwrap(), data);

    // Resumed download: a part file with the first half is continued (REST).
    let dst2 = local.join("resume.bin");
    std::fs::write(local.join("resume.bin.nanotunnel-part"), &data[..100_000]).unwrap();
    let mut first = None;
    s.download(&remote, &dst2, |d, _| { first.get_or_insert(d); }).await.expect("resumed download");
    assert_eq!(std::fs::read(&dst2).unwrap(), data);
    assert!(first.unwrap() > 100_000, "continued at the offset, not from 0");

    // Resumed upload: a part file on the server with the first half is continued.
    let src2 = local.join("half.txt");
    let text = "0123456789".repeat(5000);
    std::fs::write(&src2, &text).unwrap();
    s.save_text(&format!("{base}/half.txt.nanotunnel-part"), &text[..20_000]).await.expect("seed part");
    let mut first = None;
    s.upload(&src2, &base, |d, _| { first.get_or_insert(d); }).await.expect("resumed upload");
    assert!(first.unwrap() > 20_000);
    assert_eq!(s.open_text(&format!("{base}/half.txt")).await.unwrap().content, text);

    // Editor.
    let note = format!("{base}/note.txt");
    s.save_text(&note, "hello\nwörld\n").await.expect("save");
    assert_eq!(s.open_text(&note).await.unwrap().content, "hello\nwörld\n");
    assert!(matches!(s.open_text(&remote).await, Err(Error::NotText)));

    // Rename (also to a name with spaces) and the existing-target check.
    let renamed = s.rename(&note, "my note .txt").await.expect("rename");
    assert_eq!(renamed, format!("{base}/my note .txt"));
    assert!(matches!(s.rename(&renamed, "half.txt").await, Err(Error::Exists(_))));
    assert!(s.list_dir(&base).await.unwrap().entries.iter().any(|e| e.name == "my note .txt"));

    // chmod via SITE CHMOD.
    s.chmod(&renamed, "600").await.expect("chmod");
    let e = s.list_dir(&base).await.unwrap().entries.into_iter().find(|e| e.name == "my note .txt").unwrap();
    assert_eq!(e.mode, "rw-------");

    // A tree: base/tree/a b/c/deep.txt, base/tree/top.txt, an empty folder.
    let tree = s.mkdir(&base, "tree").await.unwrap();
    let ab = s.mkdir(&tree, "a b").await.unwrap();
    let c = s.mkdir(&ab, "c").await.unwrap();
    s.mkdir(&tree, "empty").await.unwrap();
    s.save_text(&format!("{c}/deep.txt"), "deep").await.unwrap();
    s.save_text(&format!("{tree}/top.txt"), "top").await.unwrap();
    assert!(s.is_dir(&ab).await.unwrap());
    assert!(!s.is_dir(&format!("{tree}/top.txt")).await.unwrap());

    // Download a folder recursively, plus a file.
    let into = local.join("many");
    std::fs::create_dir_all(&into).unwrap();
    let r = s.download_many(&[tree.clone(), renamed.clone()], &into, |_, _| {}).await.expect("download_many");
    assert_eq!((r.done, r.failed), (3, 0), "{:?}", r.errors);
    assert_eq!(std::fs::read_to_string(into.join("tree/a b/c/deep.txt")).unwrap(), "deep");
    assert!(into.join("tree/empty").is_dir());
    assert!(into.join("my note .txt").is_file());
    let again = s.download_many(std::slice::from_ref(&renamed), &into, |_, _| {}).await.unwrap();
    assert_eq!(again.failed, 1, "never overwrites local files");

    // Upload a local folder (recursive, links skipped) and a file; again = merge.
    let up = local.join("up");
    std::fs::create_dir_all(up.join("site/css")).unwrap();
    std::fs::create_dir_all(up.join("site/empty")).unwrap();
    std::fs::write(up.join("site/index.html"), "<p>hi</p>").unwrap();
    std::fs::write(up.join("site/css/a.css"), "a{}").unwrap();
    std::fs::write(up.join("one.txt"), "one").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&up, up.join("site/loop")).unwrap();
    let mut prog = (0, 0);
    let r = s.upload_many(&[up.join("site"), up.join("one.txt")], &base, |d, t| prog = (d, t)).await.expect("upload_many");
    assert_eq!((r.done, r.failed), (3, 0), "{:?}", r.errors);
    assert_eq!(prog, (r.bytes, r.bytes));
    assert_eq!(s.open_text(&format!("{base}/site/css/a.css")).await.unwrap().content, "a{}");
    assert!(s.is_dir(&format!("{base}/site/empty")).await.unwrap());
    std::fs::write(up.join("site/css/new.css"), "b{}").unwrap();
    let r = s.upload_many(&[up.join("site")], &base, |_, _| {}).await.unwrap();
    assert_eq!((r.done, r.failed), (1, 2), "{:?}", r.errors);
    let r = s.remove_many(&[format!("{base}/site"), format!("{base}/one.txt")], |_, _| {}).await.unwrap();
    assert_eq!(r.failed, 0, "{:?}", r.errors);

    // Move into a sub folder, and refuse moving a folder into itself.
    let r = s.move_many(std::slice::from_ref(&renamed), &ab).await.unwrap();
    assert_eq!((r.done, r.failed), (1, 0));
    let r = s.move_many(std::slice::from_ref(&tree), &c).await.unwrap();
    assert_eq!(r.failed, 1);

    // Recursive delete; refused targets.
    let r = s.remove_many(&["/".into(), home.clone()], |_, _| {}).await.unwrap();
    assert_eq!((r.done, r.failed), (0, 2));
    let mut prog = (0, 0);
    let r = s.remove_many(std::slice::from_ref(&tree), |d, t| prog = (d, t)).await.expect("remove_many");
    assert_eq!((r.done, r.failed), (7, 0), "{:?}", r.errors);
    assert_eq!(prog, (7, 7));
    assert!(!s.list_dir(&base).await.unwrap().entries.iter().any(|e| e.name == "tree"));

    let r = s.remove_many(std::slice::from_ref(&base), |_, _| {}).await.unwrap();
    assert_eq!(r.failed, 0, "{:?}", r.errors);
    s.disconnect().await;
    let _ = std::fs::remove_dir_all(&local);
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_ftp() {
    let Some(h) = host() else { return eprintln!("NT_TEST_FTP not set: skipped") };
    let s = FtpSession::connect(cfg(&h, 2121, Security::Plain), Arc::new(CertTrust::new(None))).await.expect("connect");
    exercise(&s, "plain").await;
    // After disconnect (or a server-side idle timeout) the next action logs in again.
    assert!(!s.list_dir("").await.unwrap().path.is_empty());

    let mut bad = cfg(&h, 2121, Security::Plain);
    bad.password = "wrong".into();
    let err = FtpSession::connect(bad, Arc::new(CertTrust::new(None))).await.err().unwrap();
    assert!(err.to_string().contains("authentication failed"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn explicit_ftps() {
    let Some(h) = host() else { return eprintln!("NT_TEST_FTP not set: skipped") };
    let dir = tmpdir("trust");
    let file = dir.join("ftps_trusted");
    let trust = Arc::new(CertTrust::new(Some(file.clone())));
    let s = connect_tls(&h, 2121, Security::Explicit, trust.clone()).await;
    exercise(&s, "explicit").await;

    // "Trust once" is not written to disk; "always" is, and a new app run accepts it.
    assert!(!file.exists());
    let fp = trust.trusted(&h, 2121).pop().unwrap();
    trust.trust(&h, 2121, &fp, true).unwrap();
    let fresh = Arc::new(CertTrust::new(Some(file)));
    FtpSession::connect(cfg(&h, 2121, Security::Explicit), fresh.clone()).await.expect("permanently trusted");
    // The trust is per host:port: the same cert elsewhere still asks.
    assert!(fresh.trusted(&h, 2990).is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn implicit_ftps() {
    let Some(h) = host() else { return eprintln!("NT_TEST_FTP not set: skipped") };
    let s = connect_tls(&h, 2990, Security::Implicit, Arc::new(CertTrust::new(None))).await;
    exercise(&s, "implicit").await;
}

/// SITE CHMOD into a folder, and transfers stopped with a cancel flag: no part file
/// stays, and the control connection still works afterwards (ABOR).
#[tokio::test(flavor = "multi_thread")]
async fn plain_ftp_chmod_and_cancel() {
    use ssh_core::files::{Cancel, ChmodScope};
    let Some(h) = host() else { return eprintln!("NT_TEST_FTP not set: skipped") };
    let s = FtpSession::connect(cfg(&h, 2121, Security::Plain), Arc::new(CertTrust::new(None))).await.expect("connect");
    let local = tmpdir("cancel");
    let home = s.list_dir("").await.unwrap().path;
    let base = s.mkdir(&home, &format!("c-{}", std::process::id())).await.unwrap();
    let sub = s.mkdir(&base, "sub").await.unwrap();
    std::fs::write(local.join("a.txt"), "a").unwrap();
    s.upload(&local.join("a.txt"), &sub, |_, _| {}).await.unwrap();

    let mode_of = |l: &ssh_core::files::Listing, n: &str| l.entries.iter().find(|e| e.name == n).map(|e| e.mode.clone()).unwrap();
    let r = s.chmod_many(&base, "750", ChmodScope::Dirs, |_, _| {}).await.expect("chmod dirs");
    assert_eq!((r.done, r.failed), (2, 0), "{r:?}");
    let r = s.chmod_many(&base, "600", ChmodScope::Files, |_, _| {}).await.expect("chmod files");
    assert_eq!((r.done, r.failed), (1, 0), "{r:?}");
    assert_eq!(mode_of(&s.list_dir(&base).await.unwrap(), "sub"), "rwxr-x---");
    assert_eq!(mode_of(&s.list_dir(&sub).await.unwrap(), "a.txt"), "rw-------");

    // Upload stopped after the first chunk: neither the file nor its part file stays.
    let big = local.join("big.bin");
    std::fs::write(&big, vec![3u8; 3 << 20]).unwrap();
    let c = Cancel::default();
    let r = s.upload_with_cancel(&big, &base, &c, |d, _| if d > 0 { c.cancel() }).await;
    assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    let names: Vec<String> = s.list_dir(&base).await.expect("connection still usable").entries.into_iter().map(|e| e.name).collect();
    assert_eq!(names, ["sub"], "no partial upload left");

    // Download stopped after the first chunk.
    s.upload(&big, &base, |_, _| {}).await.unwrap();
    let c = Cancel::default();
    let dst = local.join("back.bin");
    let r = s.download_with_cancel(&format!("{base}/big.bin"), &dst, &c, |d, _| if d > 0 { c.cancel() }).await;
    assert!(matches!(r, Err(Error::Cancelled)), "{r:?}");
    assert!(!dst.exists() && !local.join("back.bin.nanotunnel-part").exists());
    assert_eq!(s.download(&format!("{base}/big.bin"), &dst, |_, _| {}).await.expect("works after a cancel"), 3 << 20);

    let r = s.remove_many(std::slice::from_ref(&base), |_, _| {}).await.unwrap();
    assert_eq!(r.failed, 0, "{:?}", r.errors);
    s.disconnect().await;
    let _ = std::fs::remove_dir_all(&local);
}
