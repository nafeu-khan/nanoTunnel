//! Extract archives on the server (Files → Extract).
//!
//! One `sh` process per extraction, started only when the user asks; nothing is
//! installed. The script picks the first extractor the server already has (for
//! example `unzip`, then `bsdtar`, `7z`, python's zipfile), so it works on most
//! servers, and says plainly which programs it looked for when none is there.
//!
//! Extractors are left at their safe defaults for member names: GNU tar, bsdtar,
//! unzip, unrar, 7-Zip and python's zipfile all refuse or strip `..` and absolute
//! paths. Runs as the login user, so an archive can only write where you can.

use std::time::Duration;

use serde::Serialize;

use crate::sudo::{sh_quote, ExecOpts, SudoError};
use crate::{Error, Result, SshSession};

/// Archive types the Files view can extract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    /// .tar, .tar.gz/.tgz, .tar.bz2/.tbz2, .tar.xz/.txz, .tar.zst/.tzst
    Tar,
    /// .zip, .jar, .war
    Zip,
    Rar,
    SevenZ,
    /// One compressed file (not a tar): .gz, .bz2, .xz, .zst
    Gz,
    Bz2,
    Xz,
    Zst,
}

impl Format {
    /// Single compressed files decompress to a file, archives to a folder.
    pub fn is_single_file(self) -> bool {
        matches!(self, Format::Gz | Format::Bz2 | Format::Xz | Format::Zst)
    }
    fn label(self) -> &'static str {
        match self {
            Format::Tar => "tar",
            Format::Zip => "zip",
            Format::Rar => "rar",
            Format::SevenZ => "7z",
            Format::Gz => "gz",
            Format::Bz2 => "bz2",
            Format::Xz => "xz",
            Format::Zst => "zst",
        }
    }
    /// Programs tried, in order (shown when none is installed).
    fn tools(self) -> &'static [&'static str] {
        match self {
            Format::Tar => &["tar", "bsdtar"],
            Format::Zip => &["unzip", "bsdtar", "7z", "7zz", "7za", "python3"],
            Format::Rar => &["unrar", "7z", "7zz", "unar", "bsdtar"],
            Format::SevenZ => &["7z", "7zz", "7za", "bsdtar"],
            Format::Gz => &["gzip"],
            Format::Bz2 => &["bzip2"],
            Format::Xz => &["xz"],
            Format::Zst => &["zstd"],
        }
    }
}

const SUFFIXES: &[(&str, Format)] = &[
    (".tar.gz", Format::Tar),
    (".tar.bz2", Format::Tar),
    (".tar.xz", Format::Tar),
    (".tar.zst", Format::Tar),
    (".tgz", Format::Tar),
    (".tbz2", Format::Tar),
    (".tbz", Format::Tar),
    (".txz", Format::Tar),
    (".tzst", Format::Tar),
    (".tar", Format::Tar),
    (".zip", Format::Zip),
    (".jar", Format::Zip),
    (".war", Format::Zip),
    (".rar", Format::Rar),
    (".7z", Format::SevenZ),
    (".gz", Format::Gz),
    (".bz2", Format::Bz2),
    (".xz", Format::Xz),
    (".zst", Format::Zst),
];

/// The format of `name` and the name without its archive suffix
/// (`site.tar.gz` → `(Tar, "site")`). `None` for anything else.
pub fn detect(name: &str) -> Option<(Format, String)> {
    let lower = name.to_ascii_lowercase();
    SUFFIXES.iter().find_map(|&(suf, f)| {
        // The suffix is ASCII, so this byte offset is a char boundary in `name` too.
        let stem = lower.ends_with(suf).then(|| &name[..name.len() - suf.len()])?;
        (!stem.is_empty()).then(|| (f, stem.to_string()))
    })
}

/// Result of [`SshSession::extract`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ExtractOutcome {
    /// Extracted into (or decompressed to) `dest`.
    Done { dest: String },
    /// `dest` exists and `overwrite` was false: ask, then call again with overwrite.
    Exists { dest: String },
}

const NO_TOOL: &str = "NT_NO_TOOL";
const EXISTS: &str = "NT_EXISTS";

fn check_path(p: &str, what: &str) -> Result<()> {
    if !p.starts_with('/') || p.contains('\0') || p.contains('\n') {
        return Err(Error::Archive(format!("the {what} must be an absolute path: {p}")));
    }
    Ok(())
}

/// The `sh` script that extracts `archive` (absolute) into folder `dest`
/// (or, for single compressed files, to file `dest`).
pub fn script(format: Format, archive: &str, dest: &str, overwrite: bool) -> String {
    let mut s = format!(
        "a={}; d={}; ow={}\nhave() {{ command -v \"$1\" >/dev/null 2>&1; }}\n",
        sh_quote(archive),
        sh_quote(dest),
        u8::from(overwrite)
    );
    s.push_str(&format!("[ -f \"$a\" ] || {{ echo \"$a is not a file\" >&2; exit 2; }}\n[ -e \"$d\" ] && [ $ow = 0 ] && {{ echo {EXISTS} >&2; exit 3; }}\n"));
    if format.is_single_file() {
        let (tool, args) = match format {
            Format::Gz => ("gzip", "-dc"),
            Format::Bz2 => ("bzip2", "-dc"),
            Format::Xz => ("xz", "-dc"),
            _ => ("zstd", "-dcq"),
        };
        // Into a temporary name first: a failed run leaves no half-written file.
        s.push_str(&format!(
            "have {tool} || {{ echo {NO_TOOL} >&2; exit 127; }}\n\
             t=\"$d.nt-part\"\n\
             if {tool} {args} -- \"$a\" > \"$t\"; then mv -f -- \"$t\" \"$d\"; else r=$?; rm -f -- \"$t\"; exit $r; fi\n"
        ));
        return s;
    }
    // A folder created here is removed again if extraction fails while it is still empty.
    s.push_str("new=0; [ -e \"$d\" ] || new=1\nmkdir -p -- \"$d\" || exit 1\nrun() { \"$@\"; r=$?; [ $r != 0 ] && [ $new = 1 ] && rmdir -- \"$d\" 2>/dev/null; exit $r; }\n");
    // Both paths are absolute (checked), so neither can be read as an option.
    let seven = |bin: &str| format!("elif have {bin}; then run {bin} x -y -bd -aoa \"-o$d\" \"$a\"\n");
    let branches = match format {
        Format::Tar => "if have tar; then run tar -xf \"$a\" -C \"$d\"\n\
                        elif have bsdtar; then run bsdtar -xf \"$a\" -C \"$d\"\n"
            .to_string(),
        Format::Zip => format!(
            "if have unzip; then run unzip -o -q \"$a\" -d \"$d\"\n\
             elif have bsdtar; then run bsdtar -xf \"$a\" -C \"$d\"\n\
             {}{}{}\
             elif have python3; then run python3 -c 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' \"$a\" \"$d\"\n",
            seven("7z"),
            seven("7zz"),
            seven("7za")
        ),
        Format::Rar => format!(
            "if have unrar; then run unrar x -o+ -y -idq -p- \"$a\" \"$d/\"\n\
             {}{}\
             elif have unar; then run unar -q -f -D -o \"$d\" \"$a\"\n\
             elif have bsdtar; then run bsdtar -xf \"$a\" -C \"$d\"\n",
            seven("7z"),
            seven("7zz")
        ),
        Format::SevenZ => format!(
            "if false; then :\n{}{}{}\
             elif have bsdtar; then run bsdtar -xf \"$a\" -C \"$d\"\n",
            seven("7z"),
            seven("7zz"),
            seven("7za")
        ),
        _ => unreachable!(),
    };
    s.push_str(&branches);
    s.push_str(&format!("else [ $new = 1 ] && rmdir -- \"$d\" 2>/dev/null; echo {NO_TOOL} >&2; exit 127\nfi\n"));
    s
}

/// Turns a failed run into a message a person can act on.
fn failure(format: Format, archive: &str, code: Option<u32>, stdout: &str, stderr: &str) -> Error {
    if stderr.contains(NO_TOOL) {
        let tools = format.tools().join(", ");
        return Error::Archive(format!(
            "this server has no program that can extract .{} files (looked for: {tools}). \
             nanoTunnel doesn't install software on servers; install one of them on the server, then try again",
            format.label()
        ));
    }
    let text = format!("{stderr}\n{stdout}");
    let low = text.to_ascii_lowercase();
    if low.contains("password") || low.contains("encrypted") {
        return Error::Archive("this archive is password-protected; nanoTunnel can't extract it".into());
    }
    if low.contains("no space left") {
        return Error::Archive("the server's disk is full".into());
    }
    let detail: String = text.lines().map(str::trim).filter(|l| !l.is_empty()).take(4).collect::<Vec<_>>().join(" · ");
    let name = archive.rsplit('/').next().unwrap_or(archive);
    Error::Archive(format!(
        "could not extract {name} (exit {}){}",
        code.map_or("?".to_string(), |c| c.to_string()),
        if detail.is_empty() { String::new() } else { format!(": {detail}") }
    ))
}

impl SshSession {
    /// Extract `archive` into the folder `dest` (created if missing), or decompress a
    /// single `.gz`/`.bz2`/`.xz`/`.zst` file to the file `dest`. With `overwrite` false
    /// an existing `dest` is left alone and reported as [`ExtractOutcome::Exists`].
    pub async fn extract(&self, archive: &str, dest: &str, overwrite: bool) -> Result<ExtractOutcome> {
        check_path(archive, "archive")?;
        check_path(dest, "destination")?;
        let name = archive.rsplit('/').next().unwrap_or_default();
        let (format, _) = detect(name).ok_or_else(|| Error::Archive(format!("{name} is not an archive nanoTunnel can extract")))?;
        let opts = ExecOpts { sudo: false, timeout: Duration::from_secs(4 * 3600), ..Default::default() };
        let o = match self.exec_as(&script(format, archive, dest, overwrite), opts).await {
            Ok(o) => o,
            Err(SudoError::Ssh(e)) => return Err(e),
            Err(e) => return Err(Error::Archive(e.to_string())),
        };
        if o.timed_out {
            return Err(Error::Archive("extraction took longer than 4 hours and was stopped".into()));
        }
        match o.code {
            Some(0) => Ok(ExtractOutcome::Done { dest: dest.to_string() }),
            Some(3) if o.stderr.contains(EXISTS) => Ok(ExtractOutcome::Exists { dest: dest.to_string() }),
            code => Err(failure(format, archive, code, &o.stdout, &o.stderr)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn detects_formats_and_stems() {
        assert_eq!(detect("site.tar.gz"), Some((Format::Tar, "site".into())));
        assert_eq!(detect("Site.TGZ"), Some((Format::Tar, "Site".into())));
        assert_eq!(detect("a.b.zip"), Some((Format::Zip, "a.b".into())));
        assert_eq!(detect("x.rar"), Some((Format::Rar, "x".into())));
        assert_eq!(detect("x.7z"), Some((Format::SevenZ, "x".into())));
        assert_eq!(detect("dump.sql.gz"), Some((Format::Gz, "dump.sql".into())));
        assert_eq!(detect("log.zst"), Some((Format::Zst, "log".into())));
        assert_eq!(detect(".zip"), None);
        assert_eq!(detect("notes.txt"), None);
        assert_eq!(detect("x"), None);
        assert_eq!(detect("ünï.zip"), Some((Format::Zip, "ünï".into())));
    }

    #[test]
    fn scripts_parse_for_every_format() {
        for f in [Format::Tar, Format::Zip, Format::Rar, Format::SevenZ, Format::Gz, Format::Bz2, Format::Xz, Format::Zst] {
            let s = script(f, "/home/u/it's a.zip", "/home/u/out dir", false);
            let out = Command::new("sh").args(["-n", "-c", &s]).output().unwrap();
            assert!(out.status.success(), "{f:?}: {}\n{s}", String::from_utf8_lossy(&out.stderr));
        }
    }

    fn tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("nt-archive-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn run(s: &str) -> (i32, String) {
        let o = Command::new("sh").args(["-c", s]).output().unwrap();
        (o.status.code().unwrap_or(-1), String::from_utf8_lossy(&o.stderr).into())
    }

    #[test]
    fn extracts_tar_gz_and_reports_existing_dest() {
        let d = tmp("tar");
        std::fs::create_dir_all(d.join("src/sub")).unwrap();
        std::fs::write(d.join("src/sub/hello.txt"), "hi").unwrap();
        let st = Command::new("tar").args(["-czf", "a.tar.gz", "-C", "src", "."]).current_dir(&d).status().unwrap();
        assert!(st.success());
        let (a, out) = (d.join("a.tar.gz"), d.join("out"));
        let (a, out) = (a.to_str().unwrap(), out.to_str().unwrap());
        let (code, err) = run(&script(Format::Tar, a, out, false));
        assert_eq!(code, 0, "{err}");
        assert_eq!(std::fs::read_to_string(d.join("out/sub/hello.txt")).unwrap(), "hi");
        // Second time: dest exists → NT_EXISTS / 3, unless overwriting.
        let (code, err) = run(&script(Format::Tar, a, out, false));
        assert_eq!(code, 3);
        assert!(err.contains(EXISTS));
        assert_eq!(run(&script(Format::Tar, a, out, true)).0, 0);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn decompresses_single_gz_without_leaving_partial_files() {
        let d = tmp("gz");
        std::fs::write(d.join("dump.sql"), "select 1;").unwrap();
        assert!(Command::new("gzip").arg("dump.sql").current_dir(&d).status().unwrap().success());
        let (a, out) = (d.join("dump.sql.gz"), d.join("dump.sql"));
        let (code, err) = run(&script(Format::Gz, a.to_str().unwrap(), out.to_str().unwrap(), false));
        assert_eq!(code, 0, "{err}");
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "select 1;");
        // A corrupt file fails and leaves neither the output nor the .nt-part file.
        std::fs::write(d.join("bad.gz"), "not gzip").unwrap();
        let bad_out = d.join("bad");
        let (code, _) = run(&script(Format::Gz, d.join("bad.gz").to_str().unwrap(), bad_out.to_str().unwrap(), false));
        assert_ne!(code, 0);
        assert!(!bad_out.exists());
        assert!(!d.join("bad.nt-part").exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn failed_extraction_removes_the_folder_it_created() {
        let d = tmp("bad");
        std::fs::write(d.join("broken.tar"), "this is not a tar file at all").unwrap();
        let out = d.join("broken");
        let (code, _) = run(&script(Format::Tar, d.join("broken.tar").to_str().unwrap(), out.to_str().unwrap(), false));
        assert_ne!(code, 0);
        assert!(!out.exists());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn missing_tool_message_names_the_programs() {
        let e = failure(Format::Rar, "/x/a.rar", Some(127), "", "NT_NO_TOOL\n").to_string();
        assert!(e.contains("unrar") && e.contains(".rar") && e.contains("doesn't install"), "{e}");
        let e = failure(Format::Zip, "/x/a.zip", Some(82), "", "unable to get password\n").to_string();
        assert!(e.contains("password-protected"), "{e}");
    }
}
