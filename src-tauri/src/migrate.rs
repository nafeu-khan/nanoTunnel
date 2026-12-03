//! One-time migration of the app's folders after the bundle id changed from
//! `com.ops.workstation` to `com.nanotunnel.app`.
//!
//! Tauri names the app data / local data / config folders after the bundle id,
//! so without this an update would start with no saved servers, known_hosts or
//! alert rules. Runs after `Builder::build` and before `App::run`: the window
//! (whose webview creates the local data folder on Linux and Windows) does not
//! exist yet, and nothing has read `servers.json`.
//!
//! Desktop only. Android installs under a new application id, so there is no
//! old folder to reach (users reinstall). Safe to run on every start: once the
//! new folder exists (and is not empty) nothing happens.

// Only `legacy_app_dirs` (a no-op there) is called on mobile.
#![cfg_attr(mobile, allow(dead_code))]

use std::path::Path;

/// The bundle id used before the rename.
pub const LEGACY_IDENTIFIER: &str = "com.ops.workstation";

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Nothing to do (no old folder, or the new one is already in use).
    Skipped,
    /// The old folder was renamed to the new name.
    Renamed,
    /// Rename failed (e.g. another drive); copied instead, the old folder is kept.
    Copied,
}

/// Move `old` to `new` if `new` is missing (or an empty folder) and `old` is a folder.
/// Falls back to a recursive copy if renaming fails; on copy failure the partial
/// copy is removed and `old` is left untouched.
pub fn migrate_dir(old: &Path, new: &Path) -> std::io::Result<Outcome> {
    if !old.is_dir() || old == new {
        return Ok(Outcome::Skipped);
    }
    if new.exists() || new.is_symlink() {
        // An empty folder may have been created by a first start without data;
        // remove_dir only succeeds when it is empty.
        if !new.is_dir() || std::fs::remove_dir(new).is_err() {
            return Ok(Outcome::Skipped);
        }
    }
    if let Some(parent) = new.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::rename(old, new).is_ok() {
        return Ok(Outcome::Renamed);
    }
    // Copy into a temporary sibling first, so a failed copy never looks like a
    // finished migration on the next start.
    let tmp = new.with_file_name(format!(
        "{}.migrating",
        new.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    let res = copy_tree(old, &tmp).and_then(|()| std::fs::rename(&tmp, new));
    if let Err(e) = res {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    Ok(Outcome::Copied)
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir(to)?;
    if let Ok(md) = std::fs::metadata(from) {
        let _ = std::fs::set_permissions(to, md.permissions());
    }
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let (src, dst) = (entry.path(), to.join(entry.file_name()));
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_tree(&src, &dst)?;
        } else if ty.is_symlink() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(std::fs::read_link(&src)?, &dst)?;
        } else {
            std::fs::copy(&src, &dst)?; // keeps permissions
        }
    }
    Ok(())
}

/// Migrate every per-app folder Tauri derives from the bundle id (data, local
/// data, config; they are the same folder on some platforms). The cache folder
/// is not migrated: it only holds re-creatable data.
#[cfg(desktop)]
pub fn legacy_app_dirs<R: tauri::Runtime>(app: &tauri::App<R>) {
    use tauri::Manager;
    let p = app.path();
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    for d in [p.app_data_dir(), p.app_local_data_dir(), p.app_config_dir()].into_iter().flatten() {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    for new in dirs {
        let old = new.with_file_name(LEGACY_IDENTIFIER);
        match migrate_dir(&old, &new) {
            Ok(Outcome::Skipped) => {}
            Ok(o) => tracing::info!("migrated app folder {} -> {} ({o:?})", old.display(), new.display()),
            Err(e) => tracing::warn!("could not migrate app folder {} -> {}: {e}", old.display(), new.display()),
        }
    }
}

#[cfg(mobile)]
pub fn legacy_app_dirs<R: tauri::Runtime>(_app: &tauri::App<R>) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nanotunnel-migrate-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn fill(old: &Path) {
        std::fs::create_dir_all(old.join("cache/nthome")).unwrap();
        std::fs::write(old.join("servers.json"), "[1]").unwrap();
        std::fs::write(old.join("cache/nthome/x"), "y").unwrap();
    }

    #[test]
    fn renames_old_dir_and_is_idempotent() {
        let base = tmp("rename");
        let (old, new) = (base.join(LEGACY_IDENTIFIER), base.join("com.nanotunnel.app"));
        fill(&old);
        assert_eq!(migrate_dir(&old, &new).unwrap(), Outcome::Renamed);
        assert!(!old.exists());
        assert_eq!(std::fs::read_to_string(new.join("servers.json")).unwrap(), "[1]");
        assert_eq!(std::fs::read_to_string(new.join("cache/nthome/x")).unwrap(), "y");
        // second run: nothing to do
        assert_eq!(migrate_dir(&old, &new).unwrap(), Outcome::Skipped);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn empty_new_dir_is_replaced_but_used_one_is_kept() {
        let base = tmp("empty");
        let (old, new) = (base.join(LEGACY_IDENTIFIER), base.join("com.nanotunnel.app"));
        fill(&old);
        std::fs::create_dir_all(&new).unwrap(); // e.g. created by the webview
        assert_eq!(migrate_dir(&old, &new).unwrap(), Outcome::Renamed);
        assert!(new.join("servers.json").exists());

        fill(&old);
        std::fs::write(old.join("servers.json"), "[2]").unwrap();
        assert_eq!(migrate_dir(&old, &new).unwrap(), Outcome::Skipped, "new folder in use: never overwritten");
        assert_eq!(std::fs::read_to_string(new.join("servers.json")).unwrap(), "[1]");
        assert!(old.exists(), "old folder left alone");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn no_old_dir_is_a_noop() {
        let base = tmp("none");
        let new = base.join("com.nanotunnel.app");
        assert_eq!(migrate_dir(&base.join(LEGACY_IDENTIFIER), &new).unwrap(), Outcome::Skipped);
        assert!(!new.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn copy_fallback_keeps_old() {
        let base = tmp("copy");
        let (old, dst) = (base.join(LEGACY_IDENTIFIER), base.join("copy"));
        fill(&old);
        copy_tree(&old, &dst).unwrap();
        assert_eq!(std::fs::read_to_string(dst.join("cache/nthome/x")).unwrap(), "y");
        assert!(old.join("servers.json").exists());
        let _ = std::fs::remove_dir_all(&base);
    }
}
