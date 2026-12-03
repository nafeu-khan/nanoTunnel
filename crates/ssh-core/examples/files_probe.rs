//! End-to-end check of the SFTP file manager against a real server.
//!   cargo run -p ssh-core --example files_probe -- <host> <port> <user> <password>

use std::sync::Arc;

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
    let s = SshSession::connect(&opts, std::env::temp_dir().join("nanotunnel-files-kh"), Arc::new(AcceptNew)).await?;

    let home = s.list_dir("").await?;
    println!("home = {}", home.path);
    check!(home.path.starts_with('/'), "home resolves to an absolute path");

    let root = s.list_dir("/").await?;
    check!(root.entries.iter().any(|e| e.name == "etc"), "/ lists etc ({} entries)", root.entries.len());
    check!(root.entries.first().map(|e| e.kind) == Some(ssh_core::files::EntryKind::Dir), "directories sorted first");

    // Unique per run, so a folder left by an aborted run never breaks the next one.
    let dir_name = format!("nanotunnel-test-{}", std::process::id());
    let dir = s.mkdir(&home.path, &dir_name).await?;
    check!(s.is_dir(&dir).await?, "mkdir {dir}");
    check!(s.mkdir(&home.path, "../escape").await.is_err(), "mkdir rejects '../escape'");

    let f = format!("{dir}/note.txt");
    s.write_text(&f, "hello\nwörld\n").await?;
    check!(s.read_text(&f).await? == "hello\nwörld\n", "write_text/read_text round-trip (UTF-8)");
    s.write_text(&f, "v2\n").await?;
    check!(s.read_text(&f).await? == "v2\n", "write_text overwrites atomically");
    let l = s.list_dir(&dir).await?;
    check!(!l.entries.iter().any(|e| e.name.contains(".nanotunnel-")), "no temp file left behind");

    // Saving through a symlink must edit the target and keep the link a link.
    let link = format!("{dir}/link.txt");
    s.sftp().await?.symlink(f.as_str(), link.as_str()).await?;
    s.write_text(&link, "via link\n").await?;
    let sm = s.sftp().await?.symlink_metadata(link.as_str()).await?;
    check!(sm.is_symlink(), "saving through a symlink keeps it a symlink");
    check!(s.read_text(&f).await? == "via link\n", "...and updates the real file");
    // Opened via the link: saving through it with the real path works...
    let opened = s.open_text(&link).await?;
    check!(opened.real_path == f, "open_text resolves the link to {}", opened.real_path);
    s.save_text(&link, "v3\n", Some(&opened.real_path)).await?;
    check!(s.read_text(&f).await? == "v3\n", "save_text with the opened real path");
    // ...but if the link is re-pointed while the editor is open, the save is refused.
    let other = format!("{dir}/other.txt");
    s.write_text(&other, "other\n").await?;
    let sftp = s.sftp().await?;
    sftp.remove_file(link.as_str()).await?;
    sftp.symlink(other.as_str(), link.as_str()).await?;
    let r = s.save_text(&link, "attacker\n", Some(&opened.real_path)).await;
    check!(r.is_err() && s.read_text(&other).await? == "other\n", "save refused after the link was swapped: {:?}", r.err().map(|e| e.to_string()));
    s.remove(&other).await?;
    s.remove(&link).await?;

    // Special files are refused instead of hanging or eating memory.
    let zero = format!("{dir}/zero.txt");
    sftp.symlink("/dev/zero", zero.as_str()).await?;
    check!(s.read_text(&zero).await.is_err(), "editor refuses a link to /dev/zero");
    let r = s.download(&zero, &std::env::temp_dir().join("nanotunnel-zero"), |_, _| {}).await;
    check!(r.is_err(), "download refuses a link to /dev/zero: {:?}", r.err().map(|e| e.to_string()));
    s.remove(&zero).await?;

    check!(s.write_text("/etc/hostname", "x").await.map_err(|e| e.to_string()) == Err("Permission denied".into()),
        "unwritable file gives a clean 'Permission denied'");
    s.write_text(&f, "v2\n").await?;

    let renamed = s.rename(&f, "renamed.txt").await?;
    check!(s.read_text(&renamed).await? == "v2\n", "rename -> {renamed}");

    // Upload/download 3 MiB of binary data and compare.
    let tmp = std::env::temp_dir().join("nanotunnel-probe-data.bin");
    let data: Vec<u8> = (0..3 * 1024 * 1024u32).map(|i| (i * 7 % 251) as u8).collect();
    std::fs::write(&tmp, &data)?;
    let mut calls = 0;
    let remote = s.upload(&tmp, &dir, |_, _| calls += 1).await?;
    check!(calls > 1, "upload {remote} with {calls} progress updates");
    check!(s.upload(&tmp, &dir, |_, _| {}).await.is_err(), "upload refuses to overwrite");
    // A dangling symlink planted under the upload's name must not be followed.
    let planted_target = format!("{dir}/planted-target");
    let up2 = std::env::temp_dir().join("nanotunnel-probe-up2.bin");
    std::fs::write(&up2, b"x")?;
    sftp.symlink(planted_target.as_str(), format!("{dir}/nanotunnel-probe-up2.bin").as_str()).await?;
    check!(s.upload(&up2, &dir, |_, _| {}).await.is_err(), "upload refuses a planted dangling symlink");
    check!(!sftp.try_exists(planted_target.as_str()).await?, "...and did not create its target");
    s.remove(&format!("{dir}/nanotunnel-probe-up2.bin")).await?;
    std::fs::remove_file(&up2).ok();
    check!(s.read_text(&remote).await.is_err(), "editor refuses binary/large file");

    let back = std::env::temp_dir().join("nanotunnel-probe-back.bin");
    let n = s.download(&remote, &back, |_, _| {}).await?;
    check!(n == data.len() as u64 && std::fs::read(&back)? == data, "download matches upload ({n} bytes)");

    check!(s.remove(&dir).await.is_err(), "non-empty folder is NOT deleted");
    s.remove(&remote).await?;
    s.remove(&renamed).await?;
    s.remove(&dir).await?;
    check!(!s.list_dir(&home.path).await?.entries.iter().any(|e| e.name == dir_name), "cleanup removed files and folder");

    std::fs::remove_file(tmp).ok();
    std::fs::remove_file(back).ok();
    s.disconnect().await?;
    println!("all file-manager checks passed");
    Ok(())
}
