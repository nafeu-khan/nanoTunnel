//! Remote file manager over the session's shared SFTP channel.
//! Transfers stream in chunks (constant memory) and report progress.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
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

/// `ls -l` style: `rwxr-xr-x`, with setuid/setgid/sticky as `s`/`S`/`t`/`T` in the x places.
pub fn mode_string(perm: u32) -> String {
    let bits = [(0o400, 'r'), (0o200, 'w'), (0o100, 'x'), (0o040, 'r'), (0o020, 'w'), (0o010, 'x'), (0o004, 'r'), (0o002, 'w'), (0o001, 'x')];
    let mut s: Vec<char> = bits.iter().map(|(b, c)| if perm & b != 0 { *c } else { '-' }).collect();
    for (i, special, set) in [(2, 0o4000, 's'), (5, 0o2000, 's'), (8, 0o1000, 't')] {
        if perm & special != 0 {
            s[i] = if s[i] == 'x' { set } else { set.to_ascii_uppercase() };
        }
    }
    s.into_iter().collect()
}

/// Stops a running transfer: checked between chunks and between files. Clones share
/// the flag. A cancelled transfer removes the file it was writing and returns
/// [`Error::Cancelled`]; files finished before that stay. Bulk transfers also count
/// their files here (finished / total) for the progress display.
#[derive(Debug, Clone, Default)]
pub struct Cancel(Arc<(AtomicBool, AtomicU64, AtomicU64)>);

impl Cancel {
    pub fn cancel(&self) {
        self.0 .0.store(true, Ordering::Relaxed);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0 .0.load(Ordering::Relaxed)
    }
    /// Files handled so far (done, failed or skipped) and files planned; (0, 0) for single files.
    pub fn files(&self) -> (u64, u64) {
        (self.0 .1.load(Ordering::Relaxed), self.0 .2.load(Ordering::Relaxed))
    }
    pub(crate) fn set_files_total(&self, n: usize) {
        self.0 .2.store(n as u64, Ordering::Relaxed);
    }
    pub(crate) fn file_done(&self) {
        self.0 .1.fetch_add(1, Ordering::Relaxed);
    }
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() { Err(Error::Cancelled) } else { Ok(()) }
    }
}

/// What a permission change applies to. `This`: only the chosen item. The others
/// also walk into a folder (links are never followed) and change everything /
/// only files / only folders, the chosen item included when it matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ChmodScope {
    #[default]
    This,
    All,
    Files,
    Dirs,
}

impl ChmodScope {
    pub fn applies(self, is_dir: bool) -> bool {
        match self {
            ChmodScope::This | ChmodScope::All => true,
            ChmodScope::Files => !is_dir,
            ChmodScope::Dirs => is_dir,
        }
    }
}

/// `"644"` / `"0755"` / `"1777"` → mode bits. 3 or 4 octal digits, at most 0o7777.
pub fn parse_mode(mode: &str) -> Result<u32> {
    let m = mode.trim();
    if !(3..=4).contains(&m.len()) || !m.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
        return Err(Error::Refused(format!("invalid mode {mode:?}: use octal digits like 644 or 0755")));
    }
    Ok(u32::from_str_radix(m, 8).unwrap_or(0))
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

    /// Deletes a file, symlink or **empty** directory. For folders with content
    /// use [`remove_many`](Self::remove_many) (the UI asks first and names them).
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
    pub async fn download(&self, remote: &str, local: &Path, progress: impl FnMut(u64, u64) + Send) -> Result<u64> {
        self.download_with_cancel(remote, local, &Cancel::default(), progress).await
    }

    /// [`download`](Self::download) that stops when `cancel` is set (the part file is removed).
    pub async fn download_with_cancel(
        &self,
        remote: &str,
        local: &Path,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<u64> {
        cancel.check()?;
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
                cancel.check()?;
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
    pub async fn upload(&self, local: &Path, remote_dir: &str, progress: impl FnMut(u64, u64) + Send) -> Result<String> {
        self.upload_with_cancel(local, remote_dir, &Cancel::default(), progress).await
    }

    /// [`upload`](Self::upload) that stops when `cancel` is set. A file left half-written
    /// (cancelled or failed) is removed: it was created by this upload.
    pub async fn upload_with_cancel(
        &self,
        local: &Path,
        remote_dir: &str,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<String> {
        cancel.check()?;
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
        let copy = async {
            let mut buf = vec![0u8; CHUNK];
            let mut done = 0u64;
            loop {
                cancel.check()?;
                let n = src.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n]).await?;
                done += n as u64;
                progress(done, total);
            }
            dst.shutdown().await?;
            Ok::<_, Error>(())
        }
        .await;
        if let Err(e) = copy {
            dst.shutdown().await.ok();
            drop(dst);
            sftp.remove_file(remote.as_str()).await.ok();
            return Err(e);
        }
        Ok(remote)
    }

    /// Sets the permission bits of `path` (SFTP setstat, no exec on the server). With a
    /// recursive `scope` a folder is walked without following links (links are skipped).
    /// `progress(done, total)` counts items; total is 0 while the tree is read.
    pub async fn chmod(&self, path: &str, mode: &str, scope: ChmodScope, mut progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        let bits = parse_mode(mode)?;
        let sftp = self.sftp().await?;
        let mut report = BulkReport::default();
        // lstat: a link itself is never changed through, and never walked.
        let top = sftp.symlink_metadata(path).await?;
        if top.file_type().is_symlink() {
            return Err(Error::Refused(format!("{path} is a link: change the permissions of its target instead")));
        }
        progress(0, 0);
        let mut targets: Vec<String> = Vec::new();
        if scope.applies(top.is_dir()) {
            targets.push(path.to_string());
        }
        if scope != ChmodScope::This && top.is_dir() {
            let mut dirs = vec![path.trim_end_matches('/').to_string()];
            if dirs[0].is_empty() {
                dirs[0] = "/".into();
            }
            let mut i = 0;
            while i < dirs.len() {
                let dir = dirs[i].clone();
                i += 1;
                match sftp.read_dir(dir.as_str()).await {
                    Ok(rd) => {
                        for e in rd {
                            let name = e.file_name().to_string();
                            if check_name(&name).is_err() {
                                continue;
                            }
                            let p = join(&dir, &name);
                            let ft = e.file_type();
                            if ft.is_dir() {
                                if scope.applies(true) {
                                    targets.push(p.clone());
                                }
                                dirs.push(p);
                            } else if ft.is_file() && scope.applies(false) {
                                targets.push(p);
                            }
                        }
                    }
                    Err(err) => report.fail(&dir, Error::from(err)),
                }
            }
        }
        let total = targets.len() as u64;
        progress(0, total);
        for t in targets {
            let mut attrs = FileAttributes::empty();
            attrs.permissions = Some(bits);
            match sftp.set_metadata(t.as_str(), attrs).await {
                Ok(()) => report.done += 1,
                Err(e) => report.fail(&t, Error::from(e)),
            }
            progress(report.done + report.failed, total);
        }
        Ok(report)
    }
}

// ── Bulk actions (multi-select in the Files view) ────────────────────────────

/// One item that failed in a bulk action.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemError {
    pub path: String,
    pub error: String,
}

/// Result of a bulk delete / download / move. Failures don't stop the rest.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkReport {
    /// Entries deleted (files, links and folders) / files downloaded / items moved.
    pub done: u64,
    /// Bytes downloaded.
    pub bytes: u64,
    /// Not downloaded on purpose (links to folders, devices, FIFOs …).
    pub skipped: Vec<String>,
    /// Number of failures; `errors` keeps the first [`MAX_ERRORS`].
    pub failed: u64,
    pub errors: Vec<ItemError>,
    /// Some trees were removed with one `rm -rf` exec instead of SFTP.
    pub used_exec: bool,
}

pub const MAX_ERRORS: usize = 100;
/// A folder tree with more entries than this is removed with one `rm -rf`
/// exec (one process instead of one SFTP round trip per entry); if exec is
/// not allowed, SFTP is used anyway.
pub const EXEC_DELETE_THRESHOLD: usize = 5000;
/// SFTP removes in flight at once (one sftp-server, so this is just pipelining).
const PARALLEL: usize = 16;

impl BulkReport {
    fn merge(&mut self, other: BulkReport) {
        self.failed += other.failed;
        let room = MAX_ERRORS.saturating_sub(self.errors.len());
        self.errors.extend(other.errors.into_iter().take(room));
    }

    fn fail(&mut self, path: &str, err: impl std::fmt::Display) {
        self.failed += 1;
        if self.errors.len() < MAX_ERRORS {
            self.errors.push(ItemError { path: path.to_string(), error: err.to_string() });
        }
    }
}

/// `/a/./b//c/` → `/a/b/c`. `None` for relative paths and any `..` component.
fn normalize_abs(p: &str) -> Option<String> {
    if !p.starts_with('/') || p.contains('\0') {
        return None;
    }
    let mut parts = Vec::new();
    for c in p.split('/') {
        match c {
            "" | "." => {}
            ".." => return None,
            c => parts.push(c),
        }
    }
    Some(format!("/{}", parts.join("/")))
}

/// Checks a recursive-delete target and returns it normalized. Refuses
/// relative paths, `..` components, `/`, the home folder and any folder
/// that contains the home folder.
pub fn check_delete_target(path: &str, home: &str) -> Result<String> {
    let refuse = |why: &str| Error::Refused(format!("{path}: {why}"));
    let norm = normalize_abs(path).ok_or_else(|| refuse("only absolute paths without '..' can be deleted"))?;
    if norm == "/" {
        return Err(refuse("the root folder is never deleted"));
    }
    if let Some(home) = normalize_abs(home) {
        if norm == home {
            return Err(refuse("your home folder is never deleted"));
        }
        if home.starts_with(&format!("{norm}/")) {
            return Err(refuse("it contains your home folder"));
        }
    }
    Ok(norm)
}

/// Local file name for a remote one: refuses separators and dot names so a
/// download can't write outside the chosen folder (Windows too).
fn check_local_name(name: &str) -> Result<()> {
    check_name(name)?;
    if name.contains('\\') || (cfg!(windows) && name.contains(':')) {
        return Err(Error::InvalidName(name.to_string()));
    }
    Ok(())
}

fn base_name(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or(path)
}

/// What a bulk upload will send, read from the local disk.
#[derive(Debug, Default)]
pub(crate) struct UploadPlan {
    /// Remote folders to create, relative to the target folder (`a`, `a/b` …), parents first.
    pub dirs: Vec<String>,
    /// (local file, remote folder relative to the target — "" is the target itself, size).
    pub files: Vec<(std::path::PathBuf, String, u64)>,
}

/// Reads the chosen local items for an upload. The chosen items themselves are
/// followed (a link the user picked is what they meant); below a folder, links,
/// devices, FIFOs and sockets are listed in `report.skipped`, never followed.
/// Every name must pass `check` (it becomes a remote name).
pub(crate) fn plan_upload(locals: &[std::path::PathBuf], check: fn(&str) -> Result<()>, report: &mut BulkReport) -> UploadPlan {
    let mut plan = UploadPlan::default();
    let name_ok = |n: Option<&std::ffi::OsStr>, shown: &str, report: &mut BulkReport| -> Option<String> {
        let Some(n) = n.and_then(|n| n.to_str()) else {
            report.fail(shown, Error::InvalidName(shown.to_string()));
            return None;
        };
        match check(n) {
            Ok(()) => Some(n.to_string()),
            Err(e) => {
                report.fail(shown, e);
                None
            }
        }
    };
    for local in locals {
        let shown = local.display().to_string();
        let Some(name) = name_ok(local.file_name(), &shown, report) else { continue };
        let md = match std::fs::metadata(local) {
            Ok(m) => m,
            Err(e) => {
                report.fail(&shown, e);
                continue;
            }
        };
        if md.is_file() {
            plan.files.push((local.clone(), String::new(), md.len()));
            continue;
        }
        if !md.is_dir() {
            report.skipped.push(shown);
            continue;
        }
        plan.dirs.push(name.clone());
        let mut queue = std::collections::VecDeque::from([(local.clone(), name)]);
        while let Some((dir, rel)) = queue.pop_front() {
            let mut entries = Vec::new();
            match std::fs::read_dir(&dir) {
                Ok(rd) => {
                    for e in rd {
                        match e {
                            Ok(e) => entries.push(e),
                            Err(err) => report.fail(&dir.display().to_string(), err),
                        }
                    }
                }
                Err(err) => {
                    report.fail(&dir.display().to_string(), err);
                    continue;
                }
            }
            entries.sort_by_key(|e| e.file_name());
            for e in entries {
                let path = e.path();
                let shown = path.display().to_string();
                let Some(n) = name_ok(Some(&e.file_name()), &shown, report) else { continue };
                // DirEntry::file_type does not follow links.
                let ft = match e.file_type() {
                    Ok(t) => t,
                    Err(err) => {
                        report.fail(&shown, err);
                        continue;
                    }
                };
                if ft.is_dir() {
                    let child = format!("{rel}/{n}");
                    plan.dirs.push(child.clone());
                    queue.push_back((path, child));
                } else if ft.is_file() {
                    let size = e.metadata().map_or(0, |m| m.len());
                    plan.files.push((path, rel.clone(), size));
                } else {
                    report.skipped.push(shown);
                }
            }
        }
    }
    plan
}

/// [`plan_upload`] off the async runtime (a big tree takes a while to read).
pub(crate) async fn scan_upload(locals: &[std::path::PathBuf], check: fn(&str) -> Result<()>) -> Result<(UploadPlan, BulkReport)> {
    let locals = locals.to_vec();
    tokio::task::spawn_blocking(move || {
        let mut report = BulkReport::default();
        let plan = plan_upload(&locals, check, &mut report);
        (plan, report)
    })
    .await
    .map_err(|e| Error::Io(std::io::Error::other(e)))
}

/// The relative parent of a plan folder (`a/b` → `a`), `None` for a top-level one.
pub(crate) fn rel_parent(rel: &str) -> Option<&str> {
    rel.rsplit_once('/').map(|(p, _)| p)
}

/// A folder tree read without following links. `dirs` is breadth-first, so
/// every parent comes before its children (reverse it to remove bottom-up).
#[derive(Default)]
struct Tree {
    /// Everything that is not a folder (files, symlinks, sockets …) with its size.
    files: Vec<(String, u64)>,
    dirs: Vec<String>,
}

impl SshSession {
    /// The remote home folder (where sftp-server starts), canonical.
    async fn home_dir(&self) -> Result<String> {
        match self.sftp().await {
            Ok(sftp) => Ok(sftp.canonicalize(".").await?.to_string()),
            Err(_) => {
                let cmd = crate::sudo::wrap_command("cd && pwd -P", None, false);
                let (code, out) = self.exec_capture(&cmd).await?;
                let home = String::from_utf8_lossy(&out).trim().to_string();
                if code != Some(0) || !home.starts_with('/') {
                    return Err(Error::Io(std::io::Error::other("could not find the home folder")));
                }
                Ok(home)
            }
        }
    }

    /// Reads the tree under `root` (a folder, not followed if it is a link).
    /// `None` once it has more than `limit` entries. Unreadable folders are
    /// reported and kept (their removal will then fail and be reported too).
    async fn walk(&self, root: &str, limit: usize, report: &mut BulkReport) -> Result<Option<Tree>> {
        let sftp = self.sftp().await?;
        let mut t = Tree { files: Vec::new(), dirs: vec![root.to_string()] };
        let mut i = 0;
        while i < t.dirs.len() {
            let dir = t.dirs[i].clone();
            i += 1;
            match sftp.read_dir(dir.as_str()).await {
                Ok(rd) => {
                    for e in rd {
                        let name = e.file_name().to_string();
                        if check_name(&name).is_err() {
                            report.fail(&join(&dir, &name), "unexpected name in folder listing");
                            continue;
                        }
                        let p = join(&dir, &name);
                        // readdir attributes are lstat's: a link to a folder is a link here.
                        let ft = e.file_type();
                        if ft.is_dir() {
                            t.dirs.push(p);
                        } else {
                            t.files.push((p, e.metadata().size.unwrap_or(0)));
                        }
                    }
                }
                Err(err) => report.fail(&dir, Error::from(err)),
            }
            if t.files.len() + t.dirs.len() > limit {
                return Ok(None);
            }
        }
        Ok(Some(t))
    }

    /// One `rm -rf -- <paths>` exec. Paths must already have passed
    /// [`check_delete_target`]; each is single-quoted for `sh`.
    async fn rm_rf_exec(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let args: Vec<String> = paths.iter().map(|p| crate::sudo::sh_quote(p)).collect();
        let script = format!("LC_ALL=C rm -rf -- {} 2>&1", args.join(" "));
        let (code, out) = self.exec_capture(&crate::sudo::wrap_command(&script, None, false)).await?;
        if code == Some(0) {
            Ok(())
        } else {
            let msg = String::from_utf8_lossy(&out).trim().to_string();
            Err(Error::Io(std::io::Error::other(if msg.is_empty() { format!("rm exited with {code:?}") } else { msg })))
        }
    }

    /// Deletes files, links and whole folder trees. Links are never followed
    /// (a link to a folder is removed, its target stays). Files are removed
    /// first, then folders bottom-up. Refused targets: see
    /// [`check_delete_target`]. `progress(done, total)`; `total` is 0 while
    /// the trees are still being read.
    pub async fn remove_many(&self, paths: &[String], progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        self.remove_many_with(paths, EXEC_DELETE_THRESHOLD, progress).await
    }

    /// [`remove_many`](Self::remove_many) with the tree size above which one
    /// `rm -rf` exec is tried first (`usize::MAX` = SFTP only, 0 = always exec).
    pub async fn remove_many_with(
        &self,
        paths: &[String],
        exec_threshold: usize,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<BulkReport> {
        let mut report = BulkReport::default();
        let home = self.home_dir().await?;
        let mut targets = Vec::new();
        for p in paths {
            match check_delete_target(p, &home) {
                Ok(t) => targets.push(t),
                Err(e) => report.fail(p, e),
            }
        }
        progress(0, 0);

        let sftp = match self.sftp().await {
            Ok(s) => s,
            Err(_) => {
                // No SFTP on this server: one exec for everything.
                report.used_exec = true;
                match self.rm_rf_exec(&targets).await {
                    Ok(()) => report.done += targets.len() as u64,
                    Err(e) => {
                        for t in &targets {
                            report.fail(t, &e);
                        }
                    }
                }
                progress(report.done, report.done);
                return Ok(report);
            }
        };

        let mut all = Tree::default();
        for t in targets {
            let md = match sftp.symlink_metadata(t.as_str()).await {
                Ok(md) => md,
                Err(e) => {
                    report.fail(&t, Error::from(e));
                    continue;
                }
            };
            if !md.is_dir() {
                all.files.push((t, 0));
                continue;
            }
            // Errors of a walk cut short are dropped: the full walk reports them again.
            let mut first = BulkReport::default();
            let tree = match self.walk(&t, exec_threshold, &mut first).await? {
                Some(tree) => {
                    report.merge(first);
                    tree
                }
                None => {
                    if self.rm_rf_exec(std::slice::from_ref(&t)).await.is_ok() {
                        report.used_exec = true;
                        report.done += 1;
                        continue;
                    }
                    // exec refused or failed: do it entry by entry after all.
                    self.walk(&t, usize::MAX, &mut report).await?.unwrap_or_default()
                }
            };
            all.files.extend(tree.files);
            all.dirs.extend(tree.dirs);
        }

        let total = report.done + (all.files.len() + all.dirs.len()) as u64;
        progress(report.done, total);

        let mut set = tokio::task::JoinSet::new();
        let mut files = all.files.into_iter();
        loop {
            while set.len() < PARALLEL {
                let Some((f, _)) = files.next() else { break };
                let s = sftp.clone();
                set.spawn(async move {
                    let r = s.remove_file(f.as_str()).await;
                    (f, r)
                });
            }
            let Some(joined) = set.join_next().await else { break };
            match joined {
                Ok((_, Ok(()))) => report.done += 1,
                Ok((f, Err(e))) => report.fail(&f, Error::from(e)),
                Err(e) => report.fail("?", e),
            }
            progress(report.done, total);
        }
        // Children before parents; a folder that still has content fails and is reported.
        for d in all.dirs.iter().rev() {
            match sftp.remove_dir(d.as_str()).await {
                Ok(()) => report.done += 1,
                Err(e) => report.fail(d, Error::from(e)),
            }
            progress(report.done, total);
        }
        Ok(report)
    }

    /// Moves `path` into the folder `dest_dir` (same name). `dest_dir` may be
    /// `~` or `~/…`. Refuses to overwrite and to move a folder into itself.
    pub async fn move_to(&self, path: &str, dest_dir: &str) -> Result<String> {
        let sftp = self.sftp().await?;
        let name = base_name(path);
        check_name(name)?;
        let src = normalize_abs(path).ok_or_else(|| Error::Refused(format!("{path}: not an absolute path")))?;
        let dest_dir = dest_dir.trim();
        let dest_in = if dest_dir.is_empty() || dest_dir == "~" {
            ".".to_string()
        } else if let Some(rest) = dest_dir.strip_prefix("~/") {
            join(&sftp.canonicalize(".").await?.to_string(), rest)
        } else {
            dest_dir.to_string()
        };
        let dest = sftp.canonicalize(dest_in.as_str()).await?.to_string();
        if !sftp.metadata(dest.as_str()).await?.is_dir() {
            return Err(Error::Refused(format!("{dest} is not a folder")));
        }
        if dest == src || dest.starts_with(&format!("{src}/")) {
            return Err(Error::Refused(format!("{path}: a folder can't be moved into itself")));
        }
        let to = join(&dest, name);
        if to == src {
            return Err(Error::Refused(format!("{path} is already in {dest}")));
        }
        // lstat: a dangling link under the name also counts as taken.
        if sftp.symlink_metadata(to.as_str()).await.is_ok() {
            return Err(Error::Exists(to));
        }
        sftp.rename(path, to.as_str()).await?;
        Ok(to)
    }

    /// [`move_to`](Self::move_to) for each path; failures are collected.
    pub async fn move_many(&self, paths: &[String], dest_dir: &str) -> Result<BulkReport> {
        let mut report = BulkReport::default();
        for p in paths {
            match self.move_to(p, dest_dir).await {
                Ok(_) => report.done += 1,
                Err(e) => report.fail(p, e),
            }
        }
        Ok(report)
    }

    /// Downloads files and whole folders into the local folder `local_dir`,
    /// each under its own name. Never overwrites: an existing local name is
    /// an error for that item. Inside folders, links to files are downloaded
    /// (their content), links to folders and special files are skipped.
    /// `progress(done_bytes, total_bytes)`.
    pub async fn download_many(&self, paths: &[String], local_dir: &Path, progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        self.download_many_with_cancel(paths, local_dir, &Cancel::default(), progress).await
    }

    /// [`download_many`](Self::download_many) that stops between chunks and files when
    /// `cancel` is set ([`Error::Cancelled`]; files already downloaded stay).
    pub async fn download_many_with_cancel(
        &self,
        paths: &[String],
        local_dir: &Path,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<BulkReport> {
        let sftp = self.sftp().await?;
        let mut report = BulkReport::default();
        // (remote, local) files to fetch with their sizes; local folders to create first.
        let mut jobs: Vec<(String, std::path::PathBuf, u64)> = Vec::new();
        let mut mkdirs: Vec<std::path::PathBuf> = Vec::new();
        for p in paths {
            let name = base_name(p);
            if let Err(e) = check_local_name(name) {
                report.fail(p, e);
                continue;
            }
            let local = local_dir.join(name);
            if tokio::fs::symlink_metadata(&local).await.is_ok() {
                report.fail(p, Error::Exists(local.display().to_string()));
                continue;
            }
            let md = match sftp.symlink_metadata(p.as_str()).await {
                Ok(md) => md,
                Err(e) => {
                    report.fail(p, Error::from(e));
                    continue;
                }
            };
            if !md.is_dir() {
                jobs.push((p.clone(), local, md.size.unwrap_or(0)));
                continue;
            }
            let root = p.trim_end_matches('/').to_string();
            let Some(tree) = self.walk(&root, usize::MAX, &mut report).await? else { continue };
            let rel = |remote: &str| -> Result<std::path::PathBuf> {
                let mut out = local.clone();
                for c in remote[root.len()..].split('/').filter(|c| !c.is_empty()) {
                    check_local_name(c)?;
                    out.push(c);
                }
                Ok(out)
            };
            for d in &tree.dirs {
                match rel(d) {
                    Ok(l) => mkdirs.push(l),
                    Err(e) => report.fail(d, e),
                }
            }
            for (f, size) in tree.files {
                match rel(&f) {
                    Ok(l) => jobs.push((f, l, size)),
                    Err(e) => report.fail(&f, e),
                }
            }
        }
        for d in mkdirs {
            // create_dir (not _all): the top folder must not exist yet; parents come first.
            if let Err(e) = tokio::fs::create_dir(&d).await {
                report.fail(&d.display().to_string(), e);
            }
        }
        let total: u64 = jobs.iter().map(|j| j.2).sum();
        let mut base = 0u64;
        cancel.set_files_total(jobs.len());
        progress(0, total);
        for (remote, local, size) in jobs {
            if local.parent().is_some_and(|p| !p.exists()) {
                continue; // its folder could not be created (already reported)
            }
            cancel.check()?;
            let res = self.download_with_cancel(&remote, &local, cancel, |d, _| progress(base + d.min(size), total.max(base + d))).await;
            match res {
                Ok(n) => {
                    report.done += 1;
                    report.bytes += n;
                }
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(Error::NotRegular(_)) => report.skipped.push(remote),
                Err(e) => report.fail(&remote, e),
            }
            base += size;
            cancel.file_done();
            progress(base.min(total), total);
        }
        Ok(report)
    }

    /// Uploads local files and whole folders into `remote_dir`, each under its
    /// own name. Folders are created remotely (an existing remote folder of the
    /// same name is merged into); files never overwrite: an existing remote name
    /// is an error for that file. Links and special files inside folders are
    /// skipped. `progress(done_bytes, total_bytes)`; total is 0 while scanning.
    pub async fn upload_many(&self, locals: &[std::path::PathBuf], remote_dir: &str, progress: impl FnMut(u64, u64) + Send) -> Result<BulkReport> {
        self.upload_many_with_cancel(locals, remote_dir, &Cancel::default(), progress).await
    }

    /// [`upload_many`](Self::upload_many) that stops between chunks and files when
    /// `cancel` is set ([`Error::Cancelled`]; files already uploaded stay, the one
    /// being written is removed).
    pub async fn upload_many_with_cancel(
        &self,
        locals: &[std::path::PathBuf],
        remote_dir: &str,
        cancel: &Cancel,
        mut progress: impl FnMut(u64, u64) + Send,
    ) -> Result<BulkReport> {
        let sftp = self.sftp().await?;
        progress(0, 0);
        let (UploadPlan { dirs, files }, mut report) = scan_upload(locals, check_name).await?;
        cancel.check()?;
        // Folders that exist remotely as real folders (made now or already there).
        let mut ok_dirs: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for rel in &dirs {
            cancel.check()?;
            if rel_parent(rel).is_some_and(|p| !ok_dirs.contains(p)) {
                continue; // its parent failed (already reported)
            }
            let remote = join(remote_dir, rel);
            match sftp.create_dir(remote.as_str()).await {
                Ok(()) => {
                    ok_dirs.insert(rel);
                }
                // Already there: merge only into a real folder, never through a link.
                Err(err) => match sftp.symlink_metadata(remote.as_str()).await {
                    Ok(md) if md.is_dir() => {
                        ok_dirs.insert(rel);
                    }
                    Ok(_) => report.fail(&remote, Error::Exists(remote.clone())),
                    Err(_) => report.fail(&remote, Error::from(err)),
                },
            }
        }
        let total: u64 = files.iter().map(|f| f.2).sum();
        let mut base = 0u64;
        cancel.set_files_total(files.len());
        progress(0, total);
        for (local, rel, size) in files {
            if !rel.is_empty() && !ok_dirs.contains(rel.as_str()) {
                base += size;
                cancel.file_done();
                continue;
            }
            let dir = if rel.is_empty() { remote_dir.to_string() } else { join(remote_dir, &rel) };
            cancel.check()?;
            match self.upload_with_cancel(&local, &dir, cancel, |d, _| progress(base + d.min(size), total)).await {
                Ok(_) => {
                    report.done += 1;
                    report.bytes += size;
                }
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(e) => report.fail(&local.display().to_string(), e),
            }
            base += size;
            cancel.file_done();
            progress(base.min(total), total);
        }
        Ok(report)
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
        assert_eq!(mode_string(0o1777), "rwxrwxrwt");
        assert_eq!(mode_string(0o4644), "rwSr--r--");
        assert_eq!(mode_string(0o2755), "rwxr-sr-x");
        assert_eq!(parse_mode("0755").unwrap(), 0o755);
        assert_eq!(parse_mode("1777").unwrap(), 0o1777);
        assert!(parse_mode("78").is_err() && parse_mode("9644").is_err() && parse_mode("12345").is_err());
        assert!(ChmodScope::Files.applies(false) && !ChmodScope::Files.applies(true) && ChmodScope::Dirs.applies(true));
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/etc", "hosts"), "/etc/hosts");
        assert!(check_name("..").is_err());
        assert!(check_name("a/b").is_err());
        assert!(check_name("ok.txt").is_ok());
    }

    #[test]
    fn delete_targets() {
        let home = "/home/dev";
        assert_eq!(check_delete_target("/home/dev/tmp/x", home).unwrap(), "/home/dev/tmp/x");
        assert_eq!(check_delete_target("/tmp//a/./b/", home).unwrap(), "/tmp/a/b");
        assert_eq!(check_delete_target("/home/devel", home).unwrap(), "/home/devel");
        for bad in ["/", "//", "/.", "/home/dev", "/home/dev/", "/home", "/home/./dev", "/tmp/../etc", "/tmp/a/..", "rel/path", "", "~", "/tmp/a\0b"] {
            assert!(check_delete_target(bad, home).is_err(), "{bad:?} must be refused");
        }
        // Without a usable home only the structural checks apply.
        assert!(check_delete_target("/x", "").is_ok());
        assert!(check_delete_target("/", "").is_err());
    }

    #[test]
    fn local_names_and_base() {
        assert!(check_local_name("a.txt").is_ok());
        assert!(check_local_name("a\\b").is_err());
        assert!(check_local_name("..").is_err());
        assert_eq!(base_name("/a/b/c"), "c");
        assert_eq!(base_name("/a/b/"), "b");
    }

    #[test]
    fn upload_plan_walks_without_following_links() {
        let root = std::env::temp_dir().join(format!("nt-plan-{:x}", random_u64()));
        let top = root.join("site");
        std::fs::create_dir_all(top.join("css/empty")).unwrap();
        std::fs::write(top.join("index.html"), b"12345").unwrap();
        std::fs::write(top.join("css/a.css"), b"abc").unwrap();
        let single = root.join("one.txt");
        std::fs::write(&single, b"xy").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&root, top.join("loop")).unwrap();
            std::os::unix::fs::symlink(&single, top.join("link.txt")).unwrap();
        }
        let mut report = BulkReport::default();
        let plan = plan_upload(&[top.clone(), single.clone(), root.join("missing")], check_name, &mut report);
        assert_eq!(plan.dirs, ["site", "site/css", "site/css/empty"]);
        let files: Vec<(String, &str, u64)> =
            plan.files.iter().map(|(p, rel, n)| (p.file_name().unwrap().to_string_lossy().into_owned(), rel.as_str(), *n)).collect();
        let want: Vec<(String, &str, u64)> =
            vec![("index.html".into(), "site", 5), ("a.css".into(), "site/css", 3), ("one.txt".into(), "", 2)];
        assert_eq!(files, want);
        #[cfg(unix)]
        assert_eq!(report.skipped.len(), 2, "{:?}", report.skipped);
        assert_eq!(report.failed, 1, "missing item is an error: {:?}", report.errors);
        assert_eq!(rel_parent("site/css"), Some("site"));
        assert_eq!(rel_parent("site"), None);
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn report_caps_errors() {
        let mut r = BulkReport::default();
        for i in 0..(MAX_ERRORS + 5) {
            r.fail(&format!("/p{i}"), "x");
        }
        assert_eq!(r.failed as usize, MAX_ERRORS + 5);
        assert_eq!(r.errors.len(), MAX_ERRORS);
    }
}
