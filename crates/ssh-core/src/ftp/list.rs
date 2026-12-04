//! Parsing of FTP directory listings: MLSD (RFC 3659, machine readable) and the
//! human-readable `LIST` formats servers actually send (Unix `ls -l` and DOS/IIS).

use crate::files::{join, EntryKind, RemoteEntry};

/// One `MLSD` line: `type=file;size=12;modify=20240102030405;UNIX.mode=0644; name`.
/// `None` for `.`/`..` (`cdir`/`pdir`) and lines that are not facts.
pub fn parse_mlsd(line: &str, dir: &str) -> Option<RemoteEntry> {
    let (facts, name) = line.split_once(' ')?;
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut kind = EntryKind::Other;
    let mut size = 0u64;
    let mut modified = None;
    let mut mode = String::new();
    let mut owner = None;
    let mut is_dir_type = false;
    for fact in facts.split(';').filter(|f| !f.is_empty()) {
        let Some((k, v)) = fact.split_once('=') else { continue };
        match k.to_ascii_lowercase().as_str() {
            "type" => {
                let v = v.to_ascii_lowercase();
                kind = match v.as_str() {
                    "cdir" | "pdir" => return None,
                    "dir" => {
                        is_dir_type = true;
                        EntryKind::Dir
                    }
                    "file" => EntryKind::File,
                    t if t.starts_with("os.unix=slink") || t.starts_with("os.unix=symlink") => EntryKind::Symlink,
                    _ => EntryKind::Other,
                };
            }
            "size" | "sizd" => size = v.parse().unwrap_or(0),
            "modify" => modified = parse_mdtm(v),
            "unix.mode" => mode = u32::from_str_radix(v.trim_start_matches('0'), 8).map(crate::files::mode_string).unwrap_or_default(),
            "unix.owner" | "unix.ownername" => owner = Some(v.to_string()),
            _ => {}
        }
    }
    if is_dir_type {
        size = 0;
    }
    Some(RemoteEntry { name: name.to_string(), path: join(dir, name), kind, size, modified, mode, owner })
}

/// `YYYYMMDDHHMMSS[.sss]` (UTC) → unix seconds.
pub fn parse_mdtm(v: &str) -> Option<u32> {
    let v = v.split('.').next()?;
    if v.len() < 14 || !v.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = |a: usize, b: usize| v[a..b].parse::<i64>().ok();
    unix(n(0, 4)?, n(4, 6)?, n(6, 8)?, n(8, 10)?, n(10, 12)?, n(12, 14)?)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn unix(y: i64, mo: i64, d: i64, h: i64, mi: i64, s: i64) -> Option<u32> {
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    let t = days_from_civil(y, mo, d) * 86400 + h * 3600 + mi * 60 + s;
    u32::try_from(t).ok()
}

fn month(s: &str) -> Option<i64> {
    const M: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let s = s.to_ascii_lowercase();
    M.iter().position(|m| s.starts_with(m) && s.len() <= 4).map(|i| i as i64 + 1)
}

/// Splits `line` into whitespace-separated tokens with their byte offsets.
fn tokens(line: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut start = None;
    for (i, c) in line.char_indices() {
        if c.is_whitespace() {
            if let Some(s) = start.take() {
                out.push((s, &line[s..i]));
            }
        } else if start.is_none() {
            start = Some(i);
        }
    }
    if let Some(s) = start {
        out.push((s, &line[s..]));
    }
    out
}

/// One `LIST` line in either format. `now` (unix seconds) picks the year for
/// Unix dates that show a time instead of a year (the last six months).
pub fn parse_list(line: &str, dir: &str, now: u32) -> Option<RemoteEntry> {
    let line = line.trim_end_matches(['\r', '\n']);
    let first = line.chars().next()?;
    if "-dlbcps".contains(first) && line.len() > 10 {
        parse_unix(line, dir, now)
    } else if first.is_ascii_digit() {
        parse_dos(line, dir)
    } else {
        None
    }
}

/// `drwxr-xr-x  2 owner group 4096 Jan  2 03:04 name with spaces`, also without the group
/// column and with a year instead of the time. `link -> target` keeps just `link`.
fn parse_unix(line: &str, dir: &str, now: u32) -> Option<RemoteEntry> {
    let t = tokens(line);
    let perms = t.first()?.1;
    // The date is `Mon DD HH:MM|YYYY` with the size right before it; find it instead of
    // counting columns, because servers differ in which columns they print.
    let i = (2..t.len().saturating_sub(3)).find(|&i| {
        month(t[i].1).is_some()
            && t[i - 1].1.bytes().all(|b| b.is_ascii_digit())
            && t[i + 1].1.len() <= 2
            && t[i + 1].1.bytes().all(|b| b.is_ascii_digit())
            && (t[i + 2].1.contains(':') || (t[i + 2].1.len() == 4 && t[i + 2].1.bytes().all(|b| b.is_ascii_digit())))
    })?;
    let size: u64 = t[i - 1].1.parse().unwrap_or(0);
    let mo = month(t[i].1)?;
    let day: i64 = t[i + 1].1.parse().ok()?;
    let (ystr_off, ystr) = t[i + 2];
    let modified = if let Some((h, m)) = ystr.split_once(':') {
        let (h, m) = (h.parse().ok()?, m.parse().ok()?);
        let year_now = 1970 + (now as i64 / 86400 * 400 / 146097);
        // Not more than a day in the future: otherwise it was last year.
        let mut y = year_now + 1;
        loop {
            let ts = unix(y, mo, day, h, m, 0);
            if ts.is_some_and(|ts| ts as i64 <= now as i64 + 86400) || y < year_now - 1 {
                break ts;
            }
            y -= 1;
        }
    } else {
        unix(ystr.parse().ok()?, mo, day, 0, 0, 0)
    };
    // The name is everything after the single space that follows the date.
    let rest = &line[ystr_off + ystr.len()..];
    let mut name = rest.strip_prefix(' ').unwrap_or(rest);
    if name.trim().is_empty() {
        return None;
    }
    let kind = match perms.as_bytes()[0] {
        b'd' => EntryKind::Dir,
        b'-' => EntryKind::File,
        b'l' => {
            if let Some((n, _)) = name.split_once(" -> ") {
                name = n;
            }
            EntryKind::Symlink
        }
        _ => EntryKind::Other,
    };
    if name == "." || name == ".." {
        return None;
    }
    // Owner is the third column when there are links/owner/group columns before the size.
    let owner = if i >= 4 { Some(t[2].1.to_string()) } else { None };
    let mode = perms.get(1..10).unwrap_or("").to_string();
    Some(RemoteEntry {
        name: name.to_string(),
        path: join(dir, name),
        kind,
        size: if kind == EntryKind::Dir { 0 } else { size },
        modified,
        mode,
        owner,
    })
}

/// `01-02-24  03:04PM       <DIR>          folder name` / `01-02-2024  15:04  1234 file.txt`.
fn parse_dos(line: &str, dir: &str) -> Option<RemoteEntry> {
    let t = tokens(line);
    if t.len() < 4 {
        return None;
    }
    let date: Vec<i64> = t[0].1.split(['-', '/', '.']).map(|x| x.parse().ok()).collect::<Option<_>>()?;
    if date.len() != 3 {
        return None;
    }
    let (mo, d, mut y) = (date[0], date[1], date[2]);
    if y < 100 {
        y += if y < 70 { 2000 } else { 1900 };
    }
    let tm = t[1].1.to_ascii_uppercase();
    let (hm, pm) = match tm.strip_suffix("PM") {
        Some(x) => (x, Some(true)),
        None => match tm.strip_suffix("AM") {
            Some(x) => (x, Some(false)),
            None => (tm.as_str(), None),
        },
    };
    let (h, m) = hm.split_once(':')?;
    let (mut h, m): (i64, i64) = (h.parse().ok()?, m.parse().ok()?);
    match pm {
        Some(true) if h < 12 => h += 12,
        Some(false) if h == 12 => h = 0,
        _ => {}
    }
    let (kind, size) = if t[2].1.eq_ignore_ascii_case("<DIR>") {
        (EntryKind::Dir, 0)
    } else {
        (EntryKind::File, t[2].1.replace(',', "").parse().ok()?)
    };
    let (off, tok) = t[2];
    let rest = line[off + tok.len()..].trim_start();
    if rest.is_empty() || rest == "." || rest == ".." {
        return None;
    }
    Some(RemoteEntry {
        name: rest.to_string(),
        path: join(dir, rest),
        kind,
        size,
        modified: unix(y, mo, d, h, m, 0),
        mode: String::new(),
        owner: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2024-06-15 12:00:00 UTC
    const NOW: u32 = 1_718_452_800;

    #[test]
    fn civil() {
        assert_eq!(unix(1970, 1, 1, 0, 0, 0), Some(0));
        assert_eq!(unix(2024, 6, 15, 12, 0, 0), Some(NOW));
        assert_eq!(parse_mdtm("20240615120000"), Some(NOW));
        assert_eq!(parse_mdtm("20240615120000.123"), Some(NOW));
        assert_eq!(parse_mdtm("2024"), None);
    }

    #[test]
    fn unix_formats() {
        let e = parse_list("drwxr-xr-x    2 1000     1000         4096 Jan 02 03:04 pub", "/", NOW).unwrap();
        assert_eq!((e.name.as_str(), e.path.as_str(), e.kind, e.size), ("pub", "/pub", EntryKind::Dir, 0));
        assert_eq!(e.mode, "rwxr-xr-x");
        assert_eq!(e.owner.as_deref(), Some("1000"));
        assert_eq!(e.modified, unix(2024, 1, 2, 3, 4, 0));

        // A time in the "future" belongs to last year.
        let e = parse_list("-rw-r--r--    1 ftp      ftp           123 Dec 24 18:00 notes.txt", "/home", NOW).unwrap();
        assert_eq!(e.modified, unix(2023, 12, 24, 18, 0, 0));
        assert_eq!((e.kind, e.size, e.path.as_str()), (EntryKind::File, 123, "/home/notes.txt"));

        // Year instead of a time, odd names with spaces (inner and trailing).
        let e = parse_list("-rw-r--r-- 1 user group 5 Mar  3  2019 my  file name.txt ", "/d/", NOW).unwrap();
        assert_eq!(e.name, "my  file name.txt ");
        assert_eq!(e.path, "/d/my  file name.txt ");
        assert_eq!(e.modified, unix(2019, 3, 3, 0, 0, 0));

        // Name that looks like a date, and no group column.
        let e = parse_list("-rw-------   1 owner      1234 Feb 29 2020 Jan 1 10:00 x", "/", NOW).unwrap();
        assert_eq!(e.name, "Jan 1 10:00 x");
        assert_eq!(e.size, 1234);

        let e = parse_list("lrwxrwxrwx 1 root root 7 Jun 01 10:00 my link -> /target dir", "/", NOW).unwrap();
        assert_eq!((e.name.as_str(), e.kind), ("my link", EntryKind::Symlink));

        assert!(parse_list("drwxr-xr-x 2 a b 4096 Jan 02 03:04 .", "/", NOW).is_none());
        assert!(parse_list("total 12", "/", NOW).is_none());
    }

    #[test]
    fn dos_formats() {
        let e = parse_list("01-02-24  03:04PM       <DIR>          Program Files", "/", NOW).unwrap();
        assert_eq!((e.name.as_str(), e.kind), ("Program Files", EntryKind::Dir));
        assert_eq!(e.modified, unix(2024, 1, 2, 15, 4, 0));
        let e = parse_list("12-31-1999  12:15AM             1,234 old report.doc", "/x", NOW).unwrap();
        assert_eq!((e.name.as_str(), e.size, e.kind), ("old report.doc", 1234, EntryKind::File));
        assert_eq!(e.modified, unix(1999, 12, 31, 0, 15, 0));
        let e = parse_list("06-15-2024  13:00  99 a.txt", "/", NOW).unwrap();
        assert_eq!(e.modified, unix(2024, 6, 15, 13, 0, 0));
    }

    #[test]
    fn mlsd() {
        let e = parse_mlsd("type=file;size=42;modify=20240615120000;UNIX.mode=0644;UNIX.owner=ftp; a b.txt", "/up").unwrap();
        assert_eq!((e.name.as_str(), e.path.as_str(), e.size, e.kind), ("a b.txt", "/up/a b.txt", 42, EntryKind::File));
        assert_eq!(e.modified, Some(NOW));
        assert_eq!(e.mode, "rw-r--r--");
        assert_eq!(e.owner.as_deref(), Some("ftp"));
        let e = parse_mlsd("Type=dir;Modify=20240615120000; sub", "/").unwrap();
        assert_eq!(e.kind, EntryKind::Dir);
        assert!(parse_mlsd("type=cdir; /up", "/").is_none());
        assert!(parse_mlsd("type=pdir; ..", "/").is_none());
        let e = parse_mlsd("type=OS.unix=slink:/x;size=1; l", "/").unwrap();
        assert_eq!(e.kind, EntryKind::Symlink);
    }
}
