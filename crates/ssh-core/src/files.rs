//! Remote file manager over the session's shared SFTP channel.
//! Transfers stream in chunks (constant memory) and report progress.

use std::path::Path;

use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::{Error, Result, SshSession};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    /// Unix seconds.
    pub modified: Option<u32>,
    /// e.g. `rwxr-xr-x`
    pub mode: String,
    pub owner: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Dir,
    File,
    Symlink,
    Other,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    /// Canonical absolute path of the listed directory.
    pub path: String,
    pub entries: Vec<RemoteEntry>,
}

/// A file loaded into the editor.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub content: String,
    /// Canonical path (symlinks resolved) at load time; pass back when saving.
    pub real_path: String,
}

/// Unpredictable enough for temp-file names (std's per-process random hash
/// keys); EXCLUDE on create is what actually prevents planted files.
fn random_u64() -> u64 {
    use std::hash::{BuildHasher, RandomState};
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    RandomState::new().hash_one(nanos)
}

const CHUNK: usize = 256 * 1024;
/// Files larger than this are not opened in the built-in editor.
pub const MAX_EDIT_BYTES: u64 = 2 * 1024 * 1024;

pub fn mode_string(perm: u32) -> String {
    let bits = [(0o400, 'r'), (0o200, 'w'), (0o100, 'x'), (0o040, 'r'), (0o020, 'w'), (0o010, 'x'), (0o004, 'r'), (0o002, 'w'), (0o001, 'x')];
    bits.iter().map(|(b, c)| if perm & b != 0 { *c } else { '-' }).collect()
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

/// Rejects names that would escape the target directory or are not names at all.
fn check_name(name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(Error::InvalidName(name.to_string()));
    }
    Ok(())
}

impl SshSession {
    /// `path` may be empty or `~`-prefixed; it is resolved on the server.
    pub async fn list_dir(&self, path: &str) -> Result<Listing> {
        let sftp = self.sftp().await?;
        let path = if path.is_empty() || path == "~" { "." } else { path };
        let abs = sftp.canonicalize(path).await?.to_string();
        let users = self.user_names().await;
        let mut entries: Vec<RemoteEntry> = sftp
            .read_dir(abs.as_str())
            .await?
            .map(|e| {
                let md = e.metadata();
                let ft = e.file_type();
                let kind = if ft.is_dir() {
                    EntryKind::Dir
                } else if ft.is_symlink() {
                    EntryKind::Symlink
                } else if ft.is_file() {
                    EntryKind::File
                } else {
                    EntryKind::Other
                };
                let name = e.file_name().to_string();
                RemoteEntry {
                    path: join(&abs, &name),
                    name,
                    kind,
                    size: md.size.unwrap_or(0),
                    modified: md.mtime,
                    mode: md.permissions.map(mode_string).unwrap_or_default(),
                    owner: md.user.clone().or_else(|| md.uid.map(|u| users.get(&u).cloned().unwrap_or_else(|| u.to_string()))),
                }
            })
            .collect();
        // Directories first, then case-insensitive by name.
        entries.sort_by(|a, b| {
            (a.kind != EntryKind::Dir, a.name.to_lowercase()).cmp(&(b.kind != EntryKind::Dir, b.name.to_lowercase()))
        });
        Ok(Listing { path: abs, entries })
    }

    /// Follows a symlink to tell whether it points at a directory.
    pub async fn is_dir(&self, path: &str) -> Result<bool> {
        Ok(self.sftp().await?.metadata(path).await?.is_dir())
    }

    pub async fn mkdir(&self, dir: &str, name: &str) -> Result<String> {
        check_name(name)?;
        let p = join(dir, name);
        self.sftp().await?.create_dir(p.as_str()).await?;
        Ok(p)
    }

    pub async fn rename(&self, from: &str, new_name: &str) -> Result<String> {
        check_name(new_name)?;
        let parent = from.rsplit_once('/').map(|(p, _)| if p.is_empty() { "/" } else { p }).unwrap_or(".");
        let to = join(parent, new_name);
        self.sftp().await?.rename(from, to.as_str()).await?;
        Ok(to)
    }

    /// Deletes a file, symlink or **empty** directory. Recursive delete is
    /// deliberately not offered: one mis-click must not wipe a tree.
    pub async fn remove(&self, path: &str) -> Result<()> {
        let sftp = self.sftp().await?;
        if sftp.symlink_metadata(path).await?.is_dir() {
            sftp.remove_dir(path).await?;
        } else {
            sftp.remove_file(path).await?;
        }
        Ok(())
    }

    pub async fn read_text(&self, path: &str) -> Result<String> {
        Ok(self.open_text(path).await?.content)
    }

    /// Loads a file for the editor. `real_path` (symlinks resolved) must be
    /// handed back to [`save_text`](Self::save_text) so a link swapped in while
    /// the editor is open cannot redirect the save.
    pub async fn open_text(&self, path: &str) -> Result<TextFile> {
        let sftp = self.sftp().await?;
        let real = sftp.canonicalize(path).await?.to_string();
        // Only regular files: /dev/zero reports size 0 and never ends; a FIFO
        // would block the shared sftp-server (and with it metrics) on open.
        let md = sftp.metadata(real.as_str()).await?;
        if !md.file_type().is_file() {
            return Err(Error::NotRegular(path.to_string()));
        }
        if md.len() > MAX_EDIT_BYTES {
            return Err(Error::TooLarge(md.len()));
        }
        let mut f = sftp.open(real.as_str()).await?;
        if !f.metadata().await?.file_type().is_file() {
            return Err(Error::NotRegular(path.to_string()));
        }
        let mut bytes = Vec::new();
        (&mut f).take(MAX_EDIT_BYTES + 1).read_to_end(&mut bytes).await?;
        if bytes.len() as u64 > MAX_EDIT_BYTES {
            return Err(Error::TooLarge(bytes.len() as u64));
        }
        let content = String::from_utf8(bytes).map_err(|_| Error::NotText)?;
        Ok(TextFile { content, real_path: real })
    }

    pub async fn write_text(&self, path: &str, content: &str) -> Result<()> {
        self.save_text(path, content, None).await
    }

    /// Saves a text file safely, also when other users can write to its folder:
    /// * symlinks are followed, so the link stays a link and the real file is edited;
    ///   with `opened_as` (from [`open_text`](Self::open_text)) the save is refused
    ///   if the path now resolves somewhere else;
    /// * normally written to a fresh, randomly named temp file (created
    ///   exclusively, mode 0600, so a planted symlink is never followed and the
    ///   content is never world-readable) and atomically renamed over the original;
    /// * if that would change the file's owner/group (rename replaces the inode),
    ///   or the folder is not writable, or the server lacks posix-rename, it
    ///   rewrites the file in place, after checking the opened handle is still
    ///   the same file.
    pub async fn save_text(&self, path: &str, content: &str, opened_as: Option<&str>) -> Result<()> {
        let sftp = self.sftp().await?;
        let target = sftp.canonicalize(path).await.ok().map(|p| p.to_string());
        if let Some(expected) = opened_as {
            if target.as_deref() != Some(expected) {
                return Err(Error::Changed(path.to_string()));
            }
        }
        let target = target.unwrap_or_else(|| path.to_string());
        // lstat: the resolved path must be the regular file itself, not a link swapped in since.
        let orig = match sftp.symlink_metadata(target.as_str()).await {
            Ok(md) => md,
            Err(russh_sftp::client::error::Error::Status(s)) if s.status_code == StatusCode::NoSuchFile => {
                // New (or deleted meanwhile). EXCLUDE (O_EXCL) refuses to follow
                // a symlink planted under the name.
                let mut f = sftp
                    .open_with_flags(target.as_str(), OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE)
                    .await?;
                f.write_all(content.as_bytes()).await?;
                f.shutdown().await?;
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        };
        if !orig.file_type().is_file() {
            return Err(Error::Changed(path.to_string()));
        }

        let tmp = format!("{target}.nanotunnel-{:016x}.tmp", random_u64());
        let mut created = false;
        let atomic: Result<bool> = async {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(0o600);
            let mut f = sftp
                .open_with_flags_and_attributes(
                    tmp.as_str(),
                    OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                    attrs,
                )
                .await?;
            created = true;
            f.write_all(content.as_bytes()).await?;
            // Handle-based (fstat/fsetstat): never follows a path someone could swap.
            let md = f.metadata().await?;
            if md.uid != orig.uid || md.gid != orig.gid {
                f.shutdown().await?;
                return Ok(false); // rename would change ownership
            }
            let mut perms = FileAttributes::empty();
            perms.permissions = orig.permissions.map(|p| p & 0o7777);
            f.set_metadata(perms).await?;
            f.shutdown().await?;
            Ok(sftp.posix_rename(tmp.as_str(), target.as_str()).await?)
        }
        .await;
        if let Ok(true) = atomic {
            return Ok(());
        }
        if created {
            sftp.remove_file(tmp.as_str()).await.ok();
        }

        // In place: no TRUNCATE/CREATE on open, and only write once the handle
        // is confirmed to be the file we inspected (not a link swapped in since).
        let mut f = sftp.open_with_flags(target.as_str(), OpenFlags::WRITE).await?;
        let now = f.metadata().await?;
        if !now.file_type().is_file()
            || (now.uid, now.gid, now.size, now.mtime) != (orig.uid, orig.gid, orig.size, orig.mtime)
        {
            return Err(Error::Changed(path.to_string()));
        }
        f.write_all(content.as_bytes()).await?;
        let mut len = FileAttributes::empty();
        len.size = Some(content.len() as u64);
        f.set_metadata(len).await?;
        f.shutdown().await?;
        Ok(())
    }

    /// Streams a remote file to a local path. `progress(done, total)`.
    pub async fn download(&self, remote: &str, local: &Path, mut progress: impl FnMut(u64, u64) + Send) -> Result<u64> {
        let sftp = self.sftp().await?;
        // Regular files only: a link to /dev/zero would fill the local disk, a FIFO would hang.
        let md = sftp.metadata(remote).await?;
        if !md.file_type().is_file() {
            return Err(Error::NotRegular(remote.to_string()));
        }
        let total = md.len();
        let mut src = sftp.open(remote).await?;
        // `name.ext.nanotunnel-part` (not with_extension, which would make a.tar.gz and
        // a.tar.xz share one temp file). Created fresh: never follows a symlink.
        let mut part_name = local.file_name().ok_or_else(|| Error::InvalidName(local.display().to_string()))?.to_os_string();
        part_name.push(".nanotunnel-part");
        let part = local.with_file_name(part_name);
        match tokio::fs::remove_file(&part).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        let copy = async {
            let mut dst = tokio::fs::OpenOptions::new().write(true).create_new(true).open(&part).await?;
            let mut buf = vec![0u8; CHUNK];
            let mut done = 0u64;
            loop {
                let n = src.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await?;
                done += n as u64;
                progress(done, total);
            }
            dst.flush().await?;
            drop(dst);
            tokio::fs::rename(&part, local).await?;
            Ok::<_, Error>(done)
        }
        .await;
        if copy.is_err() {
            tokio::fs::remove_file(&part).await.ok();
        }
        copy
    }

    /// Streams a local file into `remote_dir`. Refuses to overwrite.
    pub async fn upload(&self, local: &Path, remote_dir: &str, mut progress: impl FnMut(u64, u64) + Send) -> Result<String> {
        let name = local.file_name().and_then(|n| n.to_str()).ok_or_else(|| Error::InvalidName(local.display().to_string()))?;
        check_name(name)?;
        let remote = join(remote_dir, name);
        let sftp = self.sftp().await?;
        if sftp.try_exists(remote.as_str()).await? {
            return Err(Error::Exists(remote));
        }
        let mut src = tokio::fs::File::open(local).await?;
        let total = src.metadata().await?.len();
        // EXCLUDE (O_EXCL): fails instead of following a (dangling) symlink planted
        // under this name, and closes the gap after the existence check above.
        let mut dst = sftp
            .open_with_flags(remote.as_str(), OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE)
            .await?;
        let mut buf = vec![0u8; CHUNK];
        let mut done = 0u64;
        loop {
            let n = src.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await?;
            done += n as u64;
            progress(done, total);
        }
        dst.shutdown().await?;
        Ok(remote)
    }
}

pub(crate) fn parse_passwd(s: &str) -> std::collections::HashMap<u32, String> {
    s.lines()
        .filter_map(|l| {
            let mut f = l.split(':');
            let name = f.next()?;
            let uid = f.nth(1)?.parse().ok()?;
            Some((uid, name.to_string()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwd() {
        let m = parse_passwd("root:x:0:0:root:/root:/bin/bash\n# junk\ndev:x:1000:1000::/home/dev:/bin/bash\n");
        assert_eq!(m.get(&0).map(String::as_str), Some("root"));
        assert_eq!(m.get(&1000).map(String::as_str), Some("dev"));
        assert_eq!(m.len(), 2);
    }

    #[test]
    fn modes_and_paths() {
        assert_eq!(mode_string(0o755), "rwxr-xr-x");
        assert_eq!(mode_string(0o640), "rw-r-----");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/etc", "hosts"), "/etc/hosts");
        assert!(check_name("..").is_err());
        assert!(check_name("a/b").is_err());
        assert!(check_name("ok.txt").is_ok());
    }
}
