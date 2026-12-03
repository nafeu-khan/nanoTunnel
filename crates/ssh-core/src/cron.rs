//! Cron jobs: parse, describe and schedule crontabs; read system jobs; write
//! the user's crontab safely.
//!
//! Server cost: loading is ONE exec (`date` + `crontab -l`) plus a few SFTP
//! reads of `/etc/crontab` and `/etc/cron.d/*`. Saving is one exec to re-read,
//! SFTP for the backup and one `crontab -` exec. Nothing runs on a timer.
//!
//! nanoTunnel metadata lives in the crontab itself:
//! - `# nanotunnel-name: <name>` directly above a job names it;
//! - `#nanotunnel-paused# <job line>` is a paused job;
//! - the legacy spellings `# ops-name:` / `#ops-paused# ` written by older
//!   versions are still parsed; a line we rewrite gets the new spelling, every
//!   other line (legacy or not) is kept byte for byte;
//! - lines ending in `# nanotunnel-alert` (or the legacy `# ops-alert`) belong
//!   to the Alerts feature: never modified here and always preserved byte for byte.
//!
//! Every line we do not understand is kept verbatim on write.

use std::time::{Duration, Instant};

use russh::ChannelMsg;
use russh_sftp::protocol::FileAttributes;
use serde::{Deserialize, Serialize};

use crate::SshSession;

// ───────────────────────────── errors ─────────────────────────────

#[derive(Debug, thiserror::Error)]
pub enum CronError {
    #[error(transparent)]
    Ssh(#[from] crate::Error),
    #[error("{0}")]
    Msg(String),
}

impl From<russh::Error> for CronError {
    fn from(e: russh::Error) -> Self {
        CronError::Ssh(e.into())
    }
}

impl From<russh_sftp::client::error::Error> for CronError {
    fn from(e: russh_sftp::client::error::Error) -> Self {
        CronError::Ssh(e.into())
    }
}

impl From<std::io::Error> for CronError {
    fn from(e: std::io::Error) -> Self {
        CronError::Ssh(e.into())
    }
}

pub type CronResult<T> = Result<T, CronError>;

fn msg(s: impl Into<String>) -> CronError {
    CronError::Msg(s.into())
}

pub const PAUSED_PREFIX: &str = "#nanotunnel-paused# ";
/// Paused-job prefix written by older versions; still parsed, never written.
pub const LEGACY_PAUSED_PREFIX: &str = "#ops-paused# ";
pub const ALERT_MARKER: &str = crate::alerts::CRON_MARKER;
/// Marker of alert lines installed by older versions; still treated as managed.
pub const LEGACY_ALERT_MARKER: &str = crate::alerts::LEGACY_CRON_MARKER;
pub const NAME_PREFIX: &str = "# nanotunnel-name:";
/// Job-name comment written by older versions; still parsed, never written.
pub const LEGACY_NAME_PREFIX: &str = "# ops-name:";
pub const CHANGED_MSG: &str = "Crontab changed on the server — reload";
const KEEP_BACKUPS: usize = 10;
const RUN_TIMEOUT_SECS: u64 = 300;
const RUN_OUTPUT_LIMIT: usize = 1 << 20;

/// Single-quote a value for a POSIX shell.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// ───────────────────────────── schedules ─────────────────────────────

/// A parsed schedule. Bit `n` of each mask is set when value `n` matches.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Schedule {
    Reboot,
    Times(Fields),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fields {
    pub minute: u64,
    pub hour: u64,
    pub dom: u64,
    pub month: u64,
    /// 0 = Sunday … 6 = Saturday (7 is folded into 0).
    pub dow: u64,
    /// The field text starts with `*`: cron then ANDs day-of-month and
    /// day-of-week instead of ORing them (Vixie/cronie semantics).
    pub dom_star: bool,
    pub dow_star: bool,
}

const MONTHS: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn macro_expansion(m: &str) -> Option<&'static str> {
    Some(match m.to_ascii_lowercase().as_str() {
        "@yearly" | "@annually" => "0 0 1 1 *",
        "@monthly" => "0 0 1 * *",
        "@weekly" => "0 0 * * 0",
        "@daily" | "@midnight" => "0 0 * * *",
        "@hourly" => "0 * * * *",
        "@reboot" => "",
        _ => return None,
    })
}

fn parse_field(s: &str, lo: u32, hi: u32, names: &[&str], name_base: u32, what: &str) -> Result<u64, String> {
    let bad = || format!("bad {what}: {s:?}");
    let val = |x: &str| -> Result<u32, String> {
        if let Ok(v) = x.parse::<u32>() {
            return if (lo..=hi).contains(&v) { Ok(v) } else { Err(bad()) };
        }
        let lx = x.to_ascii_lowercase();
        names.iter().position(|n| *n == lx).map(|i| i as u32 + name_base).ok_or_else(bad)
    };
    if s.is_empty() {
        return Err(bad());
    }
    let mut mask = 0u64;
    for item in s.split(',') {
        let (range, step) = match item.split_once('/') {
            Some((r, st)) => {
                let st: u32 = st.parse().map_err(|_| bad())?;
                if st == 0 || st > hi.max(1) {
                    return Err(bad());
                }
                (r, Some(st))
            }
            None => (item, None),
        };
        let (a, b) = if range == "*" {
            (lo, hi)
        } else if let Some((x, y)) = range.split_once('-') {
            (val(x)?, val(y)?)
        } else {
            let v = val(range)?;
            (v, if step.is_some() { hi } else { v })
        };
        if a > b {
            return Err(bad());
        }
        let step = step.unwrap_or(1);
        let mut v = a;
        while v <= b {
            mask |= 1 << v;
            v += step;
        }
    }
    Ok(mask)
}

/// Parse a 5-field expression or an `@macro`.
pub fn parse_schedule(expr: &str) -> Result<Schedule, String> {
    let expr = expr.trim();
    if expr.starts_with('@') {
        let exp = macro_expansion(expr).ok_or_else(|| format!("unknown macro {expr:?}"))?;
        return if exp.is_empty() { Ok(Schedule::Reboot) } else { parse_schedule(exp) };
    }
    let f: Vec<&str> = expr.split_whitespace().collect();
    if f.len() != 5 {
        return Err(format!("expected 5 fields (minute hour day-of-month month day-of-week), got {}", f.len()));
    }
    let minute = parse_field(f[0], 0, 59, &[], 0, "minute")?;
    let hour = parse_field(f[1], 0, 23, &[], 0, "hour")?;
    let dom = parse_field(f[2], 1, 31, &[], 0, "day-of-month")?;
    let month = parse_field(f[3], 1, 12, &MONTHS, 1, "month")?;
    let mut dow = parse_field(f[4], 0, 7, &DAYS, 0, "day-of-week")?;
    if dow & (1 << 7) != 0 {
        dow = (dow & !(1 << 7)) | 1;
    }
    Ok(Schedule::Times(Fields {
        minute,
        hour,
        dom,
        month,
        dow,
        dom_star: f[2].starts_with('*'),
        dow_star: f[4].starts_with('*'),
    }))
}

// ───────────────────────────── calendar maths ─────────────────────────────

/// Days since 1970-01-01 → (year, month 1-12, day 1-31). (H. Hinnant)
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

#[cfg(test)]
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = m as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The next `n` run times (unix seconds) strictly after `now`, evaluated in a
/// fixed UTC offset (`offset_secs`, e.g. +0600 → 21600). DST changes between
/// now and the run are not modelled.
pub fn next_runs(s: &Schedule, now: i64, offset_secs: i32, n: usize) -> Vec<i64> {
    let Schedule::Times(f) = s else { return Vec::new() };
    let mut out = Vec::new();
    let local = now + offset_secs as i64;
    let start = local.div_euclid(60) * 60 + 60;
    let first_day = start.div_euclid(86_400);
    let first_min = (start.rem_euclid(86_400) / 60) as u32;
    // 30 years is enough for any satisfiable expression (Feb 29 on a weekday…).
    for day in first_day..first_day + 366 * 30 {
        let (_, m, d) = civil_from_days(day);
        if f.month & (1 << m) == 0 {
            continue;
        }
        let wd = (day + 4).rem_euclid(7) as u32; // 1970-01-01 was a Thursday
        let dom_ok = f.dom & (1 << d) != 0;
        let dow_ok = f.dow & (1 << wd) != 0;
        let day_ok = if f.dom_star || f.dow_star { dom_ok && dow_ok } else { dom_ok || dow_ok };
        if !day_ok {
            continue;
        }
        for h in 0..24u32 {
            if f.hour & (1 << h) == 0 {
                continue;
            }
            for mi in 0..60u32 {
                if f.minute & (1 << mi) == 0 || (day == first_day && h * 60 + mi < first_min) {
                    continue;
                }
                out.push(day * 86_400 + (h * 3600 + mi * 60) as i64 - offset_secs as i64);
                if out.len() >= n {
                    return out;
                }
            }
        }
    }
    out
}

// ───────────────────────────── descriptions ─────────────────────────────

fn values(mask: u64, lo: u32, hi: u32) -> Vec<u32> {
    (lo..=hi).filter(|v| mask & (1 << v) != 0).collect()
}

/// `Some((start, step))` when the values are start, start+step, … up to the end.
fn step_of(v: &[u32], lo: u32, hi: u32) -> Option<(u32, u32)> {
    if v.len() < 2 {
        return None;
    }
    let step = v[1] - v[0];
    // Two values only count as a step when it divides the range evenly (0,30 yes; 5,40 no).
    let even = v.len() >= 3 || (hi - lo + 1) % step == 0;
    if even && v.windows(2).all(|w| w[1] - w[0] == step) && v[0] - lo < step && v[v.len() - 1] + step > hi {
        Some((v[0], step))
    } else {
        None
    }
}

fn ordinal(n: u32) -> String {
    let suf = match (n % 10, n % 100) {
        (_, 11..=13) => "th",
        (1, _) => "st",
        (2, _) => "nd",
        (3, _) => "rd",
        _ => "th",
    };
    format!("{n}{suf}")
}

fn join_and(items: &[String]) -> String {
    match items.len() {
        0 => String::new(),
        1 => items[0].clone(),
        n => format!("{} and {}", items[..n - 1].join(", "), items[n - 1]),
    }
}

/// Values as a phrase, collapsing runs of ≥ 3 into "a–b".
fn list_phrase(v: &[u32], fmt: &dyn Fn(u32) -> String) -> String {
    let mut parts = Vec::new();
    let mut i = 0;
    while i < v.len() {
        let mut j = i;
        while j + 1 < v.len() && v[j + 1] == v[j] + 1 {
            j += 1;
        }
        if j - i >= 2 {
            parts.push(format!("{}–{}", fmt(v[i]), fmt(v[j])));
        } else {
            for k in i..=j {
                parts.push(fmt(v[k]));
            }
        }
        i = j + 1;
    }
    join_and(&parts)
}

/// Human description, e.g. "Every 5 minutes", "Daily at 03:00",
/// "At 02:30 on Mon and Fri", "At minute 15 past every 2nd hour".
pub fn describe(s: &Schedule) -> String {
    let Schedule::Times(f) = s else { return "At system startup".into() };
    let mins = values(f.minute, 0, 59);
    let hrs = values(f.hour, 0, 23);
    let doms = values(f.dom, 1, 31);
    let mons = values(f.month, 1, 12);
    // Monday-first order reads better ("Mon–Fri", "Sat and Sun").
    let dows: Vec<u32> = values(f.dow, 0, 6).iter().map(|d| if *d == 0 { 7 } else { *d }).collect::<Vec<_>>();
    let mut dows = dows;
    dows.sort_unstable();
    let all_m = mins.len() == 60;
    let all_h = hrs.len() == 24;
    let all_dom = doms.len() == 31;
    let all_mon = mons.len() == 12;
    let all_dow = dows.len() == 7;

    // Time of day.
    let specific: Option<Vec<String>> = (mins.len() == 1 && !all_h && hrs.len() <= 6)
        .then(|| hrs.iter().map(|h| format!("{h:02}:{:02}", mins[0])).collect());
    let time = if let Some(t) = &specific {
        format!("at {}", join_and(t))
    } else {
        let hour_phrase = if all_h {
            "every hour".to_string()
        } else if let Some((st, step)) = step_of(&hrs, 0, 23).filter(|x| x.1 > 1) {
            if st == 0 {
                format!("every {} hour", ordinal(step))
            } else {
                format!("every {} hour from {st:02}:00", ordinal(step))
            }
        } else {
            let p = list_phrase(&hrs, &|h| format!("{h:02}"));
            if hrs.len() == 1 { format!("hour {p}") } else { format!("hours {p}") }
        };
        let min_step = step_of(&mins, 0, 59).filter(|x| x.1 > 1);
        if all_m && all_h {
            "every minute".to_string()
        } else if all_m {
            format!("every minute during {hour_phrase}")
        } else if let Some((st, step)) = min_step {
            let base = if st == 0 { format!("every {step} minutes") } else { format!("every {step} minutes from minute {st}") };
            if all_h { base } else { format!("{base} during {hour_phrase}") }
        } else if mins.len() == 1 && all_h {
            format!("hourly at :{:02}", mins[0])
        } else if mins.len() == 1 {
            format!("at minute {} past {hour_phrase}", mins[0])
        } else {
            format!("at minutes {} past {hour_phrase}", list_phrase(&mins, &|m| m.to_string()))
        }
    };

    // Day part.
    let dow_text = || list_phrase(&dows, &|d| DAY_NAMES[(d % 7) as usize].to_string());
    let dom_text = || {
        if let Some((st, step)) = step_of(&doms, 1, 31).filter(|x| x.1 > 1) {
            if st == 1 { format!("every {} day of the month", ordinal(step)) } else { format!("every {} day of the month from day {st}", ordinal(step)) }
        } else if doms.len() == 1 {
            format!("day {} of the month", doms[0])
        } else {
            format!("days {} of the month", list_phrase(&doms, &|d| d.to_string()))
        }
    };
    let mut day = String::new();
    let mut month_done = false;
    match (all_dom, all_dow) {
        (true, true) => {}
        (true, false) => day = format!("on {}", dow_text()),
        (false, true) => {
            if doms.len() == 1 && mons.len() == 1 {
                day = format!("on {} {}", MONTH_NAMES[mons[0] as usize - 1], doms[0]);
                month_done = true;
            } else {
                day = format!("on {}", dom_text());
            }
        }
        (false, false) => {
            day = if f.dom_star || f.dow_star {
                format!("on {} if it is a {}", dom_text(), dow_text())
            } else {
                format!("on {} or on {}", dom_text(), dow_text())
            };
        }
    }
    let month = if all_mon || month_done {
        String::new()
    } else if let Some((st, step)) = step_of(&mons, 1, 12).filter(|x| x.1 > 1 && mons.len() >= 3) {
        if st == 1 { format!("every {} month", ordinal(step)) } else { format!("every {} month from {}", ordinal(step), MONTH_NAMES[st as usize - 1]) }
    } else {
        format!("in {}", list_phrase(&mons, &|m| MONTH_NAMES[m as usize - 1].to_string()))
    };

    let out = if specific.is_some() && day.is_empty() && month.is_empty() {
        format!("daily {time}")
    } else {
        [time, day, month].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ")
    };
    let mut c = out.chars();
    match c.next() {
        Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
        None => out,
    }
}

/// Result of `cron_preview`: validation + description + next runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub ok: bool,
    pub error: Option<String>,
    pub description: String,
    pub next_runs: Vec<i64>,
}

pub fn preview(expr: &str, now: i64, offset_secs: i32) -> Preview {
    match parse_schedule(expr) {
        Ok(s) => {
            let next_runs = next_runs(&s, now, offset_secs, 3);
            let mut description = describe(&s);
            if next_runs.is_empty() && s != Schedule::Reboot {
                description.push_str(" (never matches a real date)");
            }
            Preview { ok: true, error: None, description, next_runs }
        }
        Err(e) => Preview { ok: false, error: Some(e), description: String::new(), next_runs: Vec::new() },
    }
}

// ───────────────────────────── crontab parsing ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJob {
    /// 0-based index of the job's line in the crontab text.
    pub line: usize,
    pub name: Option<String>,
    /// Line of the `# nanotunnel-name:` (or legacy `# ops-name:`) comment, if any.
    pub name_line: Option<usize>,
    /// Normalised schedule: "*/5 * * * *" or "@daily".
    pub schedule: String,
    pub command: String,
    pub paused: bool,
    /// Ends in `# nanotunnel-alert` (or legacy `# ops-alert`): owned by the Alerts
    /// feature, read-only here.
    pub managed: bool,
    pub description: String,
    pub next_runs: Vec<i64>,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidLine {
    pub line: usize,
    pub text: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCrontab {
    pub jobs: Vec<CronJob>,
    pub env: Vec<EnvVar>,
    pub invalid: Vec<InvalidLine>,
}

#[derive(Debug, PartialEq)]
enum Entry {
    Blank,
    Comment,
    JobName(String),
    Env(EnvVar),
    Job { paused: bool, schedule: String, user: Option<String>, command: String },
    Invalid(String),
}

fn is_ws(c: char) -> bool {
    c == ' ' || c == '\t'
}

/// First whitespace-delimited token and the rest (leading whitespace removed).
fn split_token(s: &str) -> (&str, &str) {
    let s = s.trim_start_matches(is_ws);
    match s.find(is_ws) {
        Some(i) => (&s[..i], s[i..].trim_start_matches(is_ws)),
        None => (s, ""),
    }
}

fn parse_env(s: &str) -> Option<EnvVar> {
    let s = s.trim_start_matches(is_ws);
    let end = s.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(s.len());
    let name = &s[..end];
    if name.is_empty() || name.starts_with(|c: char| c.is_ascii_digit()) {
        return None;
    }
    let rest = s[end..].trim_start_matches(is_ws).strip_prefix('=')?;
    let mut value = rest.trim_matches(is_ws);
    if value.len() >= 2 && ((value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\''))) {
        value = &value[1..value.len() - 1];
    }
    Some(EnvVar { name: name.to_string(), value: value.to_string() })
}

/// Parse a job line (without any pause marker). `system` = has a user column.
fn parse_job(s: &str, system: bool) -> Result<(String, Option<String>, String), String> {
    let s = s.trim_start_matches(is_ws);
    let (schedule, rest) = if s.starts_with('@') {
        let (tok, rest) = split_token(s);
        parse_schedule(tok)?;
        (tok.to_ascii_lowercase(), rest)
    } else {
        let mut fields = Vec::with_capacity(5);
        let mut rest = s;
        for _ in 0..5 {
            let (tok, r) = split_token(rest);
            if tok.is_empty() {
                return Err("incomplete schedule".into());
            }
            fields.push(tok);
            rest = r;
        }
        let sched = fields.join(" ");
        parse_schedule(&sched)?;
        (sched, rest)
    };
    let (user, rest) = if system {
        let (u, r) = split_token(rest);
        if u.is_empty() {
            return Err("missing user".into());
        }
        (Some(u.to_string()), r)
    } else {
        (None, rest)
    };
    let command = rest.trim_end_matches(|c: char| c == '\r' || is_ws(c));
    if command.is_empty() {
        return Err("missing command".into());
    }
    Ok((schedule, user, command.to_string()))
}

/// `t` without its paused prefix (current or legacy), whitespace after it kept.
fn strip_paused(t: &str) -> Option<&str> {
    t.strip_prefix(PAUSED_PREFIX.trim_end()).or_else(|| t.strip_prefix(LEGACY_PAUSED_PREFIX.trim_end()))
}

fn classify(raw: &str, system: bool) -> Entry {
    let line = raw.trim_end_matches('\r');
    let t = line.trim_start_matches(is_ws);
    if t.trim_end().is_empty() {
        return Entry::Blank;
    }
    if let Some(inner) = strip_paused(t) {
        if inner.starts_with(is_ws) {
            if let Ok((schedule, user, command)) = parse_job(inner, system) {
                return Entry::Job { paused: true, schedule, user, command };
            }
        }
        return Entry::Comment;
    }
    if t.starts_with('#') {
        let c = t.trim_start_matches('#').trim_start_matches(is_ws);
        let name_tag = |p: &'static str| p.trim_start_matches('#').trim_start();
        if let Some(name) = c.strip_prefix(name_tag(NAME_PREFIX)).or_else(|| c.strip_prefix(name_tag(LEGACY_NAME_PREFIX))) {
            return Entry::JobName(name.trim().to_string());
        }
        return Entry::Comment;
    }
    if let Some(env) = parse_env(t) {
        return Entry::Env(env);
    }
    match parse_job(t, system) {
        Ok((schedule, user, command)) => Entry::Job { paused: false, schedule, user, command },
        Err(e) => Entry::Invalid(e),
    }
}

fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let t = text.strip_suffix('\n').unwrap_or(text);
    t.split('\n').collect()
}

fn is_managed(raw: &str) -> bool {
    let t = raw.trim_end();
    t.ends_with(ALERT_MARKER) || t.ends_with(LEGACY_ALERT_MARKER)
}

/// Parse a user crontab. `now`/`offset_secs` are the server's clock.
pub fn parse_crontab(text: &str, now: i64, offset_secs: i32) -> ParsedCrontab {
    let lines = split_lines(text);
    let mut out = ParsedCrontab::default();
    let entries: Vec<Entry> = lines.iter().map(|l| classify(l, false)).collect();
    for (i, e) in entries.iter().enumerate() {
        match e {
            Entry::Env(v) => out.env.push(v.clone()),
            Entry::Invalid(err) => out.invalid.push(InvalidLine { line: i, text: lines[i].to_string(), error: err.clone() }),
            Entry::Job { paused, schedule, command, .. } => {
                let (name, name_line) = match i.checked_sub(1).map(|p| (p, &entries[p])) {
                    Some((p, Entry::JobName(n))) => (Some(n.clone()).filter(|n| !n.is_empty()), Some(p)),
                    _ => (None, None),
                };
                let s = parse_schedule(schedule).expect("validated");
                out.jobs.push(CronJob {
                    line: i,
                    name,
                    name_line,
                    schedule: schedule.clone(),
                    command: command.clone(),
                    paused: *paused,
                    managed: is_managed(lines[i]),
                    description: describe(&s),
                    next_runs: next_runs(&s, now, offset_secs, 3),
                    raw: lines[i].to_string(),
                });
            }
            _ => {}
        }
    }
    out
}

/// A job from /etc/crontab or /etc/cron.d (read-only).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemJob {
    pub source: String,
    pub user: String,
    pub schedule: String,
    pub command: String,
    pub description: String,
    pub next_runs: Vec<i64>,
}

pub fn parse_system_crontab(source: &str, text: &str, now: i64, offset_secs: i32) -> Vec<SystemJob> {
    split_lines(text)
        .into_iter()
        .filter_map(|l| match classify(l, true) {
            Entry::Job { paused: false, schedule, user, command } => {
                let s = parse_schedule(&schedule).ok()?;
                Some(SystemJob {
                    source: source.to_string(),
                    user: user.unwrap_or_default(),
                    description: describe(&s),
                    next_runs: next_runs(&s, now, offset_secs, 3),
                    schedule,
                    command,
                })
            }
            _ => None,
        })
        .collect()
}

/// Split a cron command at its first unescaped `%`: the rest becomes stdin
/// with `%` turned into newlines; `\%` is a literal `%`.
pub fn split_percent(cmd: &str) -> (String, Option<String>) {
    let mut command = String::new();
    let mut chars = cmd.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'%') => {
                command.push('%');
                chars.next();
            }
            '%' => {
                let mut input = String::new();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' if chars.peek() == Some(&'%') => {
                            input.push('%');
                            chars.next();
                        }
                        '%' => input.push('\n'),
                        c => input.push(c),
                    }
                }
                input.push('\n');
                return (command, Some(input));
            }
            c => command.push(c),
        }
    }
    (command, None)
}

// ───────────────────────────── editing ─────────────────────────────

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JobSpec {
    pub name: Option<String>,
    pub schedule: String,
    pub command: String,
    #[serde(default)]
    pub paused: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CronChange {
    Add { job: JobSpec },
    Update { line: usize, job: JobSpec },
    Delete { line: usize },
    Duplicate { line: usize },
    SetPaused { lines: Vec<usize>, paused: bool },
}

fn render_job(j: &JobSpec) -> Result<Vec<String>, String> {
    let bad = |s: &str| s.contains('\n') || s.contains('\r');
    let name = j.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
    let command = j.command.trim();
    if command.is_empty() {
        return Err("the command is empty".into());
    }
    if bad(command) || bad(&j.schedule) || name.is_some_and(bad) {
        return Err("line breaks are not allowed".into());
    }
    if is_managed(command) {
        return Err(format!("commands ending in {ALERT_MARKER:?} are reserved for nanoTunnel Alerts"));
    }
    let schedule = j.schedule.trim();
    parse_schedule(schedule)?;
    let schedule = if schedule.starts_with('@') { schedule.to_ascii_lowercase() } else { schedule.split_whitespace().collect::<Vec<_>>().join(" ") };
    let mut out = Vec::new();
    if let Some(n) = name {
        out.push(format!("{NAME_PREFIX} {n}"));
    }
    out.push(format!("{}{schedule} {command}", if j.paused { PAUSED_PREFIX } else { "" }));
    Ok(out)
}

/// Apply one change to the crontab text. Line numbers refer to `text`.
/// Lines not touched by the change are kept byte for byte.
pub fn apply_change(text: &str, change: &CronChange) -> Result<String, String> {
    let parsed = parse_crontab(text, 0, 0);
    let mut lines: Vec<String> = split_lines(text).into_iter().map(String::from).collect();
    let find = |line: usize| -> Result<&CronJob, String> {
        let j = parsed.jobs.iter().find(|j| j.line == line).ok_or("job not found — reload")?;
        if j.managed {
            return Err("this job is managed by nanoTunnel Alerts; change it there".into());
        }
        Ok(j)
    };
    let span = |j: &CronJob| j.name_line.unwrap_or(j.line)..=j.line;
    match change {
        CronChange::Add { job } => lines.extend(render_job(job)?),
        CronChange::Update { line, job } => {
            let j = find(*line)?;
            lines.splice(span(j), render_job(job)?);
        }
        CronChange::Delete { line } => {
            let j = find(*line)?;
            lines.drain(span(j));
        }
        CronChange::Duplicate { line } => {
            let j = find(*line)?;
            let mut copy: Vec<String> = lines[span(j)].to_vec();
            if j.name.is_some() {
                copy[0] = format!("{NAME_PREFIX} {} (copy)", j.name.as_deref().unwrap_or_default());
            }
            // The copy is a new line we write: give a legacy paused prefix the new spelling.
            let last = copy.len() - 1;
            let t = copy[last].trim_start_matches(is_ws);
            if let Some(inner) = t.strip_prefix(LEGACY_PAUSED_PREFIX.trim_end()) {
                copy[last] = format!("{}{}", PAUSED_PREFIX.trim_end(), inner);
            }
            lines.splice(j.line + 1..j.line + 1, copy);
        }
        CronChange::SetPaused { lines: targets, paused } => {
            for l in targets {
                let j = find(*l)?;
                if j.paused == *paused {
                    continue;
                }
                lines[j.line] = if *paused {
                    format!("{PAUSED_PREFIX}{}", j.raw.trim_start_matches(is_ws))
                } else {
                    let t = j.raw.trim_start_matches(is_ws);
                    strip_paused(t).unwrap_or(t).trim_start_matches(is_ws).to_string()
                };
            }
        }
    }
    if lines.is_empty() {
        return Ok(String::new());
    }
    let mut out = lines.join("\n");
    out.push('\n'); // cron ignores a last line without a newline
    Ok(out)
}

// ───────────────────────────── remote: load ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserCrontab {
    pub user: String,
    /// Server clock (unix seconds) at load time.
    pub now: i64,
    /// Server UTC offset in seconds and the zone abbreviation ("+0600 BDT").
    pub offset: i32,
    pub tz: String,
    pub tz_offset: String,
    /// Exact text from `crontab -l` (send back as `base` when saving).
    pub text: String,
    pub has_crontab: bool,
    #[serde(flatten)]
    pub parsed: ParsedCrontab,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunParts {
    pub period: String,
    pub dir: String,
    pub scripts: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemCron {
    pub jobs: Vec<SystemJob>,
    pub run_parts: Vec<RunParts>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CronOverview {
    pub user: UserCrontab,
    pub system: SystemCron,
}

const SEP: &str = "---nanotunnel---\n";
const EXIT: &str = "---nanotunnel-exit:";

fn load_script() -> String {
    let script = format!(
        "date '+%s %z %Z'; id -un 2>/dev/null || whoami; echo '{}'; crontab -l 2>&1; echo \"{EXIT}$?\"",
        SEP.trim_end()
    );
    format!("sh -c {}", sh_quote(&script))
}

/// Parsed output of `load_script`.
#[derive(Debug, PartialEq)]
struct Loaded {
    now: i64,
    offset: i32,
    tz_offset: String,
    tz: String,
    user: String,
    text: String,
    has_crontab: bool,
}

fn parse_offset(z: &str) -> Option<i32> {
    let (sign, d) = match z.as_bytes().first()? {
        b'+' => (1, &z[1..]),
        b'-' => (-1, &z[1..]),
        _ => return None,
    };
    if d.len() != 4 || !d.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let h: i32 = d[..2].parse().ok()?;
    let m: i32 = d[2..].parse().ok()?;
    Some(sign * (h * 3600 + m * 60))
}

fn parse_load_output(out: &str) -> Result<Loaded, String> {
    let (head, rest) = out.split_once(SEP).ok_or("unexpected output from the server")?;
    let mut hl = head.lines();
    let date = hl.next().unwrap_or_default();
    let user = hl.next().unwrap_or_default().trim().to_string();
    let mut d = date.split_whitespace();
    let now: i64 = d.next().and_then(|s| s.parse().ok()).ok_or("could not read the server clock")?;
    let tz_offset = d.next().unwrap_or("+0000").to_string();
    let offset = parse_offset(&tz_offset).unwrap_or(0);
    let tz = d.next().unwrap_or("").to_string();
    let idx = rest.rfind(EXIT).ok_or("unexpected output from the server")?;
    let text = &rest[..idx];
    let code: i32 = rest[idx + EXIT.len()..].trim().parse().unwrap_or(-1);
    let (text, has_crontab) = match code {
        0 => (text.to_string(), true),
        _ if text.to_ascii_lowercase().contains("no crontab for") => (String::new(), false),
        127 => return Err("crontab is not installed on this server (no cron package?)".into()),
        _ => return Err(format!("crontab -l failed: {}", text.trim())),
    };
    Ok(Loaded { now, offset, tz_offset, tz, user, text, has_crontab })
}

impl SshSession {
    async fn cron_read(&self) -> CronResult<Loaded> {
        let (_, out) = self.exec_capture(&load_script()).await?;
        parse_load_output(&String::from_utf8_lossy(&out)).map_err(msg)
    }

    fn user_crontab(l: Loaded) -> UserCrontab {
        let parsed = parse_crontab(&l.text, l.now, l.offset);
        UserCrontab {
            user: l.user,
            now: l.now,
            offset: l.offset,
            tz: l.tz,
            tz_offset: l.tz_offset,
            text: l.text,
            has_crontab: l.has_crontab,
            parsed,
        }
    }

    /// The user's crontab (one exec).
    pub async fn cron_user(&self) -> CronResult<UserCrontab> {
        Ok(Self::user_crontab(self.cron_read().await?))
    }

    /// User crontab (one exec) + system jobs (SFTP reads only).
    pub async fn cron_load(&self) -> CronResult<CronOverview> {
        let user = self.cron_user().await?;
        let system = self.cron_system(user.now, user.offset).await;
        Ok(CronOverview { user, system })
    }

    async fn cron_system(&self, now: i64, offset: i32) -> SystemCron {
        let mut sys = SystemCron::default();
        let sftp = match self.sftp().await {
            Ok(s) => s,
            Err(e) => {
                sys.errors.push(e.to_string());
                return sys;
            }
        };
        // open_text: regular files only (≤ 2 MiB, UTF-8), never a FIFO or device.
        let not_found = |e: &crate::Error| e.to_string().to_ascii_lowercase().contains("no such file");
        match self.read_text("/etc/crontab").await {
            Ok(t) => sys.jobs.extend(parse_system_crontab("/etc/crontab", &t, now, offset)),
            Err(e) if not_found(&e) => {}
            Err(e) => sys.errors.push(format!("/etc/crontab: {e}")),
        }
        if let Ok(dir) = sftp.read_dir("/etc/cron.d").await {
            let mut names: Vec<String> = dir
                .map(|e| e.file_name())
                .filter(|n| !n.starts_with('.') && !n.ends_with('~') && !n.ends_with(".dpkg-old") && !n.ends_with(".dpkg-dist"))
                .collect();
            names.sort();
            for n in names {
                let p = format!("/etc/cron.d/{n}");
                match self.read_text(&p).await {
                    Ok(t) => sys.jobs.extend(parse_system_crontab(&p, &t, now, offset)),
                    Err(crate::Error::NotRegular(_)) => {}
                    Err(e) => sys.errors.push(format!("{p}: {e}")),
                }
            }
        }
        for period in ["hourly", "daily", "weekly", "monthly"] {
            let dir = format!("/etc/cron.{period}");
            if let Ok(rd) = sftp.read_dir(dir.as_str()).await {
                let mut scripts: Vec<String> = rd.map(|e| e.file_name()).filter(|n| !n.starts_with('.')).collect();
                scripts.sort();
                sys.run_parts.push(RunParts { period: period.into(), dir, scripts });
            }
        }
        sys
    }

    // ───────────────────────────── remote: save ─────────────────────────────

    /// Apply `change` to the crontab the UI loaded (`base`). Refused when the
    /// server's crontab no longer equals `base`. Backs up the old content to
    /// `~/.nanotunnel/cron-backups/crontab.bak.<unix-ts>` (newest 10 kept), installs via
    /// `crontab -`, then returns the re-read crontab.
    pub async fn cron_save(&self, base: &str, change: &CronChange) -> CronResult<UserCrontab> {
        let current = self.cron_read().await?;
        if current.text != base {
            return Err(msg(CHANGED_MSG));
        }
        let new_text = apply_change(base, change).map_err(msg)?;
        if current.has_crontab {
            self.cron_backup(&current.text, current.now).await?;
        }
        self.cron_install(&new_text).await?;
        self.cron_user().await
    }

    async fn cron_backup(&self, text: &str, now: i64) -> CronResult<()> {
        let sftp = self.sftp().await?;
        let home = sftp.canonicalize(".").await?;
        let nt = format!("{}/{}", home.trim_end_matches('/'), crate::nthome::DIR);
        let dir = format!("{nt}/cron-backups");
        for d in [&nt, &dir] {
            match sftp.symlink_metadata(d.as_str()).await {
                Ok(md) if md.is_dir() => {}
                Ok(_) => return Err(msg(format!("{d} is not a directory (or is a symlink); nothing was changed"))),
                Err(_) => {
                    sftp.create_dir(d.as_str()).await?;
                    let mut attrs = FileAttributes::empty();
                    attrs.permissions = Some(0o700);
                    sftp.set_metadata(d.as_str(), attrs).await?;
                }
            }
        }
        let list = |sftp: std::sync::Arc<russh_sftp::client::SftpSession>, dir: String| async move {
            let mut v: Vec<(i64, String)> = sftp
                .read_dir(dir.as_str())
                .await?
                .filter_map(|e| {
                    let n = e.file_name();
                    let ts = n.strip_prefix("crontab.bak.")?.parse().ok()?;
                    Some((ts, n))
                })
                .collect();
            v.sort_by(|a, b| b.0.cmp(&a.0)); // newest first
            Ok::<_, CronError>(v)
        };
        // Never overwrite an older backup (several saves within one second).
        let newest = list(sftp.clone(), dir.clone()).await?.first().map(|b| b.0);
        let ts = newest.map_or(now, |n| now.max(n + 1));
        // Owner-only (0600) from the moment it exists: crontabs often hold tokens/passwords.
        // put_private never follows a planted symlink.
        crate::alerts::put_private(self, &format!("{dir}/crontab.bak.{ts}"), text, 0o600).await?;
        for (_, n) in list(sftp.clone(), dir.clone()).await?.into_iter().skip(KEEP_BACKUPS) {
            sftp.remove_file(format!("{dir}/{n}")).await.ok();
        }
        Ok(())
    }

    async fn cron_install(&self, text: &str) -> CronResult<()> {
        let mut ch = self.open_exec("crontab -").await?;
        ch.data(text.as_bytes()).await?;
        ch.eof().await?;
        let mut err = Vec::new();
        let mut code = None;
        let res = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(m) = ch.wait().await {
                match m {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    _ => {}
                }
            }
        })
        .await;
        if res.is_err() {
            return Err(crate::Error::Timeout.into());
        }
        match code {
            Some(0) => Ok(()),
            _ => {
                let e = String::from_utf8_lossy(&err).trim().to_string();
                Err(msg(if e.is_empty() { "crontab refused the new content".into() } else { format!("crontab refused the new content: {e}") }))
            }
        }
    }

    // ───────────────────────────── remote: run now ─────────────────────────────

    /// Run a job's command now as the login user: `sh -c '<command>'` in $HOME
    /// with the crontab's environment variables, `%` handled like cron, and a
    /// 300 s limit. Output is capped at 1 MiB per stream.
    pub async fn cron_run(&self, command: &str, env: &[EnvVar]) -> CronResult<RunResult> {
        let (cmd, stdin) = split_percent(command);
        if cmd.trim().is_empty() {
            return Err(msg("the command is empty"));
        }
        let mut script = String::from("cd \"$HOME\" 2>/dev/null; ");
        for v in env {
            let valid = !v.name.is_empty()
                && !v.name.starts_with(|c: char| c.is_ascii_digit())
                && v.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            if valid && v.name != "MAILTO" {
                script.push_str(&format!("{}={}; export {}; ", v.name, sh_quote(&v.value), v.name));
            }
        }
        let q = sh_quote(&cmd);
        script.push_str(&format!(
            "if command -v timeout >/dev/null 2>&1; then exec timeout {RUN_TIMEOUT_SECS} sh -c {q}; else exec sh -c {q}; fi"
        ));
        let started = Instant::now();
        let mut ch = self.open_exec(&format!("sh -c {}", sh_quote(&script))).await?;
        if let Some(input) = &stdin {
            ch.data(input.as_bytes()).await?;
        }
        ch.eof().await?;
        let mut r = RunResult::default();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let res = tokio::time::timeout(Duration::from_secs(RUN_TIMEOUT_SECS + 5), async {
            while let Some(m) = ch.wait().await {
                match m {
                    ChannelMsg::Data { data } => push_capped(&mut out, &data, &mut r.truncated),
                    ChannelMsg::ExtendedData { data, .. } => push_capped(&mut err, &data, &mut r.truncated),
                    ChannelMsg::ExitStatus { exit_status } => r.exit_code = Some(exit_status),
                    ChannelMsg::ExitSignal { signal_name, .. } => r.signal = Some(format!("{signal_name:?}")),
                    _ => {}
                }
            }
        })
        .await;
        if res.is_err() {
            r.timed_out = true;
            ch.close().await.ok();
        }
        if r.exit_code == Some(124) {
            r.timed_out = true;
        }
        r.duration_ms = started.elapsed().as_millis() as u64;
        r.stdout = String::from_utf8_lossy(&out).into_owned();
        r.stderr = String::from_utf8_lossy(&err).into_owned();
        Ok(r)
    }

    // ───────────────────────────── remote: systemd timers ─────────────────────────────

    /// `systemctl list-timers --all` (one exec, on demand).
    pub async fn cron_timers(&self) -> CronResult<Vec<Timer>> {
        let script = format!("LC_ALL=C SYSTEMD_COLORS=0 systemctl list-timers --all --no-pager 2>&1; echo \"{EXIT}$?\"");
        let (_, out) = self.exec_capture(&format!("sh -c {}", sh_quote(&script))).await?;
        let out = String::from_utf8_lossy(&out);
        let idx = out.rfind(EXIT).ok_or_else(|| msg("unexpected output from the server"))?;
        let code: i32 = out[idx + EXIT.len()..].trim().parse().unwrap_or(-1);
        let body = &out[..idx];
        if code != 0 {
            return Err(msg(match code {
                127 => "systemctl is not available on this server".to_string(),
                _ => format!("systemd timers unavailable: {}", body.trim()),
            }));
        }
        Ok(parse_timers(body))
    }
}

fn push_capped(buf: &mut Vec<u8>, data: &[u8], truncated: &mut bool) {
    let room = RUN_OUTPUT_LIMIT.saturating_sub(buf.len());
    if data.len() > room {
        *truncated = true;
    }
    buf.extend_from_slice(&data[..data.len().min(room)]);
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub exit_code: Option<u32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub truncated: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Timer {
    pub next: String,
    pub left: String,
    pub last: String,
    pub passed: String,
    pub unit: String,
    pub activates: String,
}

/// Parse `systemctl list-timers` using the header's column positions.
pub fn parse_timers(text: &str) -> Vec<Timer> {
    let mut lines = text.lines().skip_while(|l| !l.trim_start().starts_with("NEXT"));
    let Some(header) = lines.next() else { return Vec::new() };
    let header: Vec<char> = header.chars().collect();
    let find = |name: &str, from: usize| -> Option<usize> {
        let n: Vec<char> = name.chars().collect();
        (from..header.len().saturating_sub(n.len() - 1)).find(|&i| {
            header[i..i + n.len()] == n[..] && (i == 0 || header[i - 1] == ' ')
        })
    };
    let mut cols: Vec<(&str, usize)> = Vec::new();
    let mut from = 0;
    for name in ["NEXT", "LEFT", "LAST", "PASSED", "UNIT", "ACTIVATES"] {
        if let Some(i) = find(name, from) {
            cols.push((name, i));
            from = i + name.len();
        }
    }
    let mut out = Vec::new();
    for l in lines {
        if l.trim().is_empty() {
            break;
        }
        let chars: Vec<char> = l.chars().collect();
        let mut t = Timer::default();
        for (k, (name, start)) in cols.iter().enumerate() {
            let end = cols.get(k + 1).map(|c| c.1).unwrap_or(chars.len()).min(chars.len());
            let start = (*start).min(chars.len());
            let v: String = chars[start..end.max(start)].iter().collect::<String>().trim().to_string();
            let v = if v == "n/a" || v == "-" { String::new() } else { v };
            match *name {
                "NEXT" => t.next = v,
                "LEFT" => t.left = v,
                "LAST" => t.last = v,
                "PASSED" => t.passed = v,
                "UNIT" => t.unit = v,
                _ => t.activates = v,
            }
        }
        if !t.unit.is_empty() {
            out.push(t);
        }
    }
    out
}

// ───────────────────────────── tests ─────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn ts(y: i64, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        days_from_civil(y, mo, d) * 86_400 + (h * 3600 + mi * 60) as i64
    }
    fn desc(e: &str) -> String {
        describe(&parse_schedule(e).unwrap())
    }
    fn runs(e: &str, now: i64, off: i32) -> Vec<i64> {
        next_runs(&parse_schedule(e).unwrap(), now, off, 3)
    }

    #[test]
    fn civil_roundtrip() {
        for d in [-1000i64, 0, 59, 60, 10_957, 19_782, 20_000, 30_000] {
            let (y, m, dd) = civil_from_days(d);
            assert_eq!(days_from_civil(y, m, dd), d);
        }
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
    }

    #[test]
    fn fields_lists_ranges_steps_names() {
        let Schedule::Times(f) = parse_schedule("0,15,30-32 */6 1-10/3 jan-Mar,DEC mon-fri").unwrap() else { panic!() };
        assert_eq!(values(f.minute, 0, 59), vec![0, 15, 30, 31, 32]);
        assert_eq!(values(f.hour, 0, 23), vec![0, 6, 12, 18]);
        assert_eq!(values(f.dom, 1, 31), vec![1, 4, 7, 10]);
        assert_eq!(values(f.month, 1, 12), vec![1, 2, 3, 12]);
        assert_eq!(values(f.dow, 0, 6), vec![1, 2, 3, 4, 5]);
        assert!(!f.dom_star && !f.dow_star);
        // 7 = Sunday, 5-7 wraps to include Sunday
        let Schedule::Times(f) = parse_schedule("* * * * 7").unwrap() else { panic!() };
        assert_eq!(values(f.dow, 0, 6), vec![0]);
        let Schedule::Times(f) = parse_schedule("* * * * 5-7").unwrap() else { panic!() };
        assert_eq!(values(f.dow, 0, 6), vec![0, 5, 6]);
        // N/step means N-max/step
        let Schedule::Times(f) = parse_schedule("5/20 * * * *").unwrap() else { panic!() };
        assert_eq!(values(f.minute, 0, 59), vec![5, 25, 45]);
        let Schedule::Times(f) = parse_schedule("*/10 * */2 * *").unwrap() else { panic!() };
        assert!(f.dom_star && f.dow_star);
    }

    #[test]
    fn invalid_expressions() {
        assert!(parse_schedule("60 * * * *").unwrap_err().contains("bad minute"));
        assert!(parse_schedule("* 24 * * *").unwrap_err().contains("bad hour"));
        assert!(parse_schedule("* * 0 * *").unwrap_err().contains("bad day-of-month"));
        assert!(parse_schedule("* * * 13 *").unwrap_err().contains("bad month"));
        assert!(parse_schedule("* * * * 8").unwrap_err().contains("bad day-of-week"));
        assert!(parse_schedule("* * * * foo").is_err());
        assert!(parse_schedule("*/0 * * * *").is_err());
        assert!(parse_schedule("5-1 * * * *").is_err());
        assert!(parse_schedule("1,,2 * * * *").is_err());
        assert!(parse_schedule("* * * *").unwrap_err().contains("5 fields"));
        assert!(parse_schedule("* * * * * *").is_err());
        assert!(parse_schedule("@sometimes").is_err());
        assert!(parse_schedule("").is_err());
    }

    #[test]
    fn macros() {
        assert_eq!(parse_schedule("@reboot").unwrap(), Schedule::Reboot);
        assert_eq!(parse_schedule("@yearly").unwrap(), parse_schedule("0 0 1 1 *").unwrap());
        assert_eq!(parse_schedule("@annually").unwrap(), parse_schedule("@yearly").unwrap());
        assert_eq!(parse_schedule("@monthly").unwrap(), parse_schedule("0 0 1 * *").unwrap());
        assert_eq!(parse_schedule("@weekly").unwrap(), parse_schedule("0 0 * * 0").unwrap());
        assert_eq!(parse_schedule("@daily").unwrap(), parse_schedule("0 0 * * *").unwrap());
        assert_eq!(parse_schedule("@midnight").unwrap(), parse_schedule("@daily").unwrap());
        assert_eq!(parse_schedule("@HOURLY").unwrap(), parse_schedule("0 * * * *").unwrap());
    }

    #[test]
    fn descriptions() {
        assert_eq!(desc("* * * * *"), "Every minute");
        assert_eq!(desc("*/5 * * * *"), "Every 5 minutes");
        assert_eq!(desc("0 3 * * *"), "Daily at 03:00");
        assert_eq!(desc("30 2 * * 1,5"), "At 02:30 on Mon and Fri");
        assert_eq!(desc("15 */2 * * *"), "At minute 15 past every 2nd hour");
        assert_eq!(desc("15 * * * *"), "Hourly at :15");
        assert_eq!(desc("0 */6 * * *"), "Daily at 00:00, 06:00, 12:00 and 18:00");
        assert_eq!(desc("0 9 * * mon-fri"), "At 09:00 on Mon–Fri");
        assert_eq!(desc("0 10 * * 6,0"), "At 10:00 on Sat and Sun");
        assert_eq!(desc("0 3 1 * *"), "At 03:00 on day 1 of the month");
        assert_eq!(desc("@yearly"), "At 00:00 on Jan 1");
        assert_eq!(desc("@weekly"), "At 00:00 on Sun");
        assert_eq!(desc("@reboot"), "At system startup");
        assert_eq!(desc("0 0 1,15 * 5"), "At 00:00 on days 1 and 15 of the month or on Fri");
        assert_eq!(desc("*/10 9-17 * * *"), "Every 10 minutes during hours 09–17");
        assert_eq!(desc("0,30 * * * *"), "Every 30 minutes");
        assert_eq!(desc("5,40 * * * *"), "At minutes 5 and 40 past every hour");
        assert_eq!(desc("0 4 * jan,jul *"), "At 04:00 in Jan and Jul");
        assert_eq!(desc("* 3 * * *"), "Every minute during hour 03");
        assert_eq!(desc("0 1-23/2 * * *"), "At minute 0 past every 2nd hour from 01:00");
    }

    #[test]
    fn next_runs_basic() {
        let now = ts(2026, 11, 26, 10, 2) + 30; // Thu 10:02:30 UTC
        assert_eq!(runs("*/5 * * * *", now, 0), vec![ts(2026, 11, 26, 10, 5), ts(2026, 11, 26, 10, 10), ts(2026, 11, 26, 10, 15)]);
        assert_eq!(runs("0 3 * * *", now, 0), vec![ts(2026, 11, 27, 3, 0), ts(2026, 11, 28, 3, 0), ts(2026, 11, 29, 3, 0)]);
        // strictly after now: a job at exactly the current minute is next minute+.
        let at = ts(2026, 11, 26, 10, 5);
        assert_eq!(runs("5 10 * * *", at, 0)[0], ts(2026, 11, 27, 10, 5));
        // Mon & Fri: 2026-11-26 is a Thursday
        assert_eq!(runs("30 2 * * 1,5", now, 0), vec![ts(2026, 11, 27, 2, 30), ts(2026, 11, 30, 2, 30), ts(2026, 12, 4, 2, 30)]);
        // year rollover
        assert_eq!(runs("@yearly", now, 0)[0], ts(2027, 1, 1, 0, 0));
        assert!(runs("@reboot", now, 0).is_empty());
    }

    #[test]
    fn next_runs_offset() {
        // Server at +06:00: 03:00 local = 21:00 UTC the previous day.
        let now = ts(2026, 11, 26, 10, 0); // 16:00 local
        assert_eq!(runs("0 3 * * *", now, 6 * 3600)[0], ts(2026, 11, 26, 21, 0));
        // -05:30
        let off = -(5 * 3600 + 30 * 60);
        assert_eq!(runs("0 0 * * *", now, off)[0], ts(2026, 11, 27, 5, 30));
    }

    #[test]
    fn dom_dow_or_rule() {
        let now = ts(2026, 11, 26, 12, 0); // Thursday
        // Neither starred: day 1 OR Friday
        assert_eq!(runs("0 0 1 * 5", now, 0), vec![ts(2026, 11, 27, 0, 0), ts(2026, 12, 1, 0, 0), ts(2026, 12, 4, 0, 0)]);
        // dom starred (*/2) → AND: odd days that are Fridays
        let r = runs("0 0 */2 * 5", now, 0);
        for t in &r {
            let day = t.div_euclid(86_400);
            assert_eq!((day + 4).rem_euclid(7), 5);
            assert_eq!(civil_from_days(day).2 % 2, 1);
        }
        assert_eq!(r[0], ts(2026, 11, 27, 0, 0));
        // Feb 29 only happens on leap years
        assert_eq!(runs("0 0 29 2 *", now, 0), vec![ts(2028, 2, 29, 0, 0), ts(2032, 2, 29, 0, 0), ts(2036, 2, 29, 0, 0)]);
        assert!(runs("0 0 31 2 *", now, 0).is_empty());
        assert!(preview("0 0 31 2 *", now, 0).description.contains("never"));
    }

    const SAMPLE: &str = "# m h dom mon dow command\nMAILTO=\"me@example.com\"\nPATH = /usr/local/bin:/usr/bin:/bin\n\n# nanotunnel-name: Backup db\n30 2 * * 1,5 /usr/local/bin/backup.sh --full > /tmp/b.log 2>&1\n#nanotunnel-paused# */5 * * * * echo paused\n@reboot   /opt/start.sh\n*/1 * * * * /usr/bin/check-disk # ops-alert\nnot a job line\n0 0 * * * printf 'a\\%%b%%c'\n  \t\n";

    #[test]
    fn parse_crontab_sample() {
        let p = parse_crontab(SAMPLE, ts(2026, 11, 26, 10, 0), 0);
        assert_eq!(p.env, vec![
            EnvVar { name: "MAILTO".into(), value: "me@example.com".into() },
            EnvVar { name: "PATH".into(), value: "/usr/local/bin:/usr/bin:/bin".into() },
        ]);
        assert_eq!(p.jobs.len(), 5);
        let j = &p.jobs[0];
        assert_eq!((j.line, j.name.as_deref(), j.name_line), (5, Some("Backup db"), Some(4)));
        assert_eq!(j.schedule, "30 2 * * 1,5");
        assert_eq!(j.command, "/usr/local/bin/backup.sh --full > /tmp/b.log 2>&1");
        assert!(!j.paused && !j.managed);
        assert_eq!(j.description, "At 02:30 on Mon and Fri");
        assert_eq!(j.next_runs.len(), 3);
        assert!(p.jobs[1].paused && p.jobs[1].command == "echo paused" && p.jobs[1].name.is_none());
        assert_eq!(p.jobs[2].schedule, "@reboot");
        assert_eq!(p.jobs[2].command, "/opt/start.sh");
        assert!(p.jobs[3].managed);
        assert_eq!(p.jobs[4].command, "printf 'a\\%%b%%c'");
        assert_eq!(p.invalid.len(), 1);
        assert_eq!(p.invalid[0].line, 9);
        // No crontab / CRLF
        assert!(parse_crontab("", 0, 0).jobs.is_empty());
        let crlf = parse_crontab("0 1 * * * echo hi\r\n", 0, 0);
        assert_eq!(crlf.jobs[0].command, "echo hi");
    }

    #[test]
    fn percent_split() {
        assert_eq!(split_percent("echo hi"), ("echo hi".into(), None));
        assert_eq!(split_percent("date +\\%F"), ("date +%F".into(), None));
        assert_eq!(split_percent("mail -s x a%line1%line 2"), ("mail -s x a".into(), Some("line1\nline 2\n".into())));
        assert_eq!(split_percent("cat%50\\% done"), ("cat".into(), Some("50% done\n".into())));
    }

    fn spec(name: Option<&str>, s: &str, c: &str) -> JobSpec {
        JobSpec { name: name.map(String::from), schedule: s.into(), command: c.into(), paused: false }
    }

    #[test]
    fn edits_preserve_other_lines() {
        let keep = |out: &str| {
            for l in ["# m h dom mon dow command", "MAILTO=\"me@example.com\"", "PATH = /usr/local/bin:/usr/bin:/bin", "not a job line", "*/1 * * * * /usr/bin/check-disk # ops-alert", "  \t", "0 0 * * * printf 'a\\%%b%%c'"] {
                assert!(out.lines().any(|x| x == l), "lost {l:?} in\n{out}");
            }
        };
        // Add
        let out = apply_change(SAMPLE, &CronChange::Add { job: spec(Some("New"), "*/10  *  * * *", "echo new") }).unwrap();
        assert!(out.starts_with(SAMPLE));
        assert!(out.ends_with("# nanotunnel-name: New\n*/10 * * * * echo new\n"));
        // Update replaces the name comment and the line
        let out = apply_change(SAMPLE, &CronChange::Update { line: 5, job: spec(None, "@daily", "/bin/true") }).unwrap();
        assert!(!out.contains("Backup db") && out.contains("\n@daily /bin/true\n"));
        keep(&out);
        // Delete removes the name too
        let out = apply_change(SAMPLE, &CronChange::Delete { line: 5 }).unwrap();
        assert!(!out.contains("Backup db") && !out.contains("backup.sh"));
        assert_eq!(out.lines().count(), SAMPLE.lines().count() - 2);
        keep(&out);
        // Duplicate
        let out = apply_change(SAMPLE, &CronChange::Duplicate { line: 5 }).unwrap();
        assert!(out.contains("# nanotunnel-name: Backup db (copy)\n30 2 * * 1,5 /usr/local/bin/backup.sh"));
        assert_eq!(out.matches("backup.sh").count(), 2);
        keep(&out);
        // Pause / resume round trip is byte-exact
        let out = apply_change(SAMPLE, &CronChange::SetPaused { lines: vec![5, 7], paused: true }).unwrap();
        assert!(out.contains("#nanotunnel-paused# 30 2 * * 1,5 /usr/local/bin/backup.sh"));
        assert!(out.contains("#nanotunnel-paused# @reboot   /opt/start.sh"));
        let back = apply_change(&out, &CronChange::SetPaused { lines: vec![5, 6, 7], paused: false }).unwrap();
        assert!(back.contains("\n*/5 * * * * echo paused\n"));
        let again = apply_change(&back, &CronChange::SetPaused { lines: vec![6], paused: true }).unwrap();
        assert_eq!(again, SAMPLE);
    }

    /// SAMPLE as older versions wrote it (`# ops-name:`, `#ops-paused# `).
    fn legacy_sample() -> String {
        SAMPLE.replace(NAME_PREFIX, LEGACY_NAME_PREFIX).replace(PAUSED_PREFIX, LEGACY_PAUSED_PREFIX)
    }

    #[test]
    fn legacy_markers_parse() {
        let legacy = legacy_sample();
        assert!(legacy.contains("\n# ops-name: Backup db\n") && legacy.contains("\n#ops-paused# */5"));
        let (a, b) = (parse_crontab(SAMPLE, 0, 0), parse_crontab(&legacy, 0, 0));
        assert_eq!(a.jobs.len(), b.jobs.len());
        for (x, y) in a.jobs.iter().zip(&b.jobs) {
            assert_eq!((x.line, &x.name, x.name_line, &x.schedule, &x.command, x.paused, x.managed), (y.line, &y.name, y.name_line, &y.schedule, &y.command, y.paused, y.managed));
        }
        assert_eq!(b.jobs[0].name.as_deref(), Some("Backup db"));
        assert!(b.jobs[1].paused && b.jobs[1].command == "echo paused");
        // "#ops-paused#" not followed by a valid job stays a plain comment
        assert!(parse_crontab("#ops-paused#\n#nanotunnel-paused# nonsense\n", 0, 0).jobs.is_empty());
    }

    #[test]
    fn legacy_markers_edit() {
        let legacy = legacy_sample();
        // Untouched legacy lines stay byte for byte
        let out = apply_change(&legacy, &CronChange::SetPaused { lines: vec![7], paused: true }).unwrap();
        assert!(out.contains("\n# ops-name: Backup db\n30 2 * * 1,5 ") && out.contains("\n#ops-paused# */5 * * * * echo paused\n"));
        assert!(out.contains("\n#nanotunnel-paused# @reboot   /opt/start.sh\n"), "newly paused job gets the new prefix");
        let out = apply_change(&legacy, &CronChange::Add { job: spec(None, "@hourly", "date") }).unwrap();
        assert!(out.starts_with(&legacy));
        // Resuming a legacy-paused job removes the legacy prefix
        let out = apply_change(&legacy, &CronChange::SetPaused { lines: vec![6], paused: false }).unwrap();
        assert!(out.contains("\n*/5 * * * * echo paused\n") && !out.contains("paused#"));
        // Updating a legacy-named job rewrites its name comment with the new marker
        let out = apply_change(&legacy, &CronChange::Update { line: 5, job: spec(Some("Backup db"), "30 2 * * 1,5", "/bin/backup") }).unwrap();
        assert!(out.contains("\n# nanotunnel-name: Backup db\n30 2 * * 1,5 /bin/backup\n") && !out.contains("ops-name"));
        // A duplicate is a new line: new markers; the original stays as it was
        let out = apply_change(&legacy, &CronChange::Duplicate { line: 5 }).unwrap();
        assert!(out.contains("# ops-name: Backup db\n") && out.contains("# nanotunnel-name: Backup db (copy)\n"));
        let out = apply_change(&legacy, &CronChange::Duplicate { line: 6 }).unwrap();
        assert_eq!(out.matches("#ops-paused# */5 * * * * echo paused\n").count(), 1);
        assert_eq!(out.matches("#nanotunnel-paused# */5 * * * * echo paused\n").count(), 1);
        // Deleting a legacy-named job removes its name comment too
        let out = apply_change(&legacy, &CronChange::Delete { line: 5 }).unwrap();
        assert!(!out.contains("Backup db") && !out.contains("backup.sh"));
        assert!(parse_crontab(&out, 0, 0).jobs.iter().all(|j| j.name.is_none()));
    }

    #[test]
    fn edits_refuse_managed_and_invalid() {
        assert!(apply_change(SAMPLE, &CronChange::Delete { line: 8 }).unwrap_err().contains("nanoTunnel Alerts"));
        assert!(apply_change(SAMPLE, &CronChange::SetPaused { lines: vec![8], paused: true }).is_err());
        assert!(apply_change(SAMPLE, &CronChange::Delete { line: 0 }).unwrap_err().contains("not found"));
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "61 * * * *", "x") }).unwrap_err().contains("bad minute"));
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "* * * * *", "  ") }).is_err());
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "* * * * *", "a\nb") }).is_err());
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "* * * * *", "x # ops-alert") }).is_err());
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "* * * * *", "x # nanotunnel-alert") }).is_err());
        let p = parse_crontab("*/5 * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 # nanotunnel-alert\n", 0, 0);
        assert!(p.jobs[0].managed, "current marker is managed");
        assert!(apply_change(SAMPLE, &CronChange::Add { job: spec(None, "* * * * * echo", "x") }).is_err());
        // Adding to an empty crontab / deleting the last job
        assert_eq!(apply_change("", &CronChange::Add { job: spec(None, "@hourly", "date") }).unwrap(), "@hourly date\n");
        assert_eq!(apply_change("@hourly date\n", &CronChange::Delete { line: 0 }).unwrap(), "");
        // Missing trailing newline is fixed on write
        assert_eq!(apply_change("# a\n@hourly date", &CronChange::SetPaused { lines: vec![1], paused: true }).unwrap(), "# a\n#nanotunnel-paused# @hourly date\n");
    }

    #[test]
    fn change_json_shape() {
        let c: CronChange = serde_json::from_str(r#"{"kind":"setPaused","lines":[1,2],"paused":true}"#).unwrap();
        assert!(matches!(c, CronChange::SetPaused { paused: true, .. }));
        let c: CronChange = serde_json::from_str(r#"{"kind":"add","job":{"name":null,"schedule":"@daily","command":"x"}}"#).unwrap();
        assert!(matches!(c, CronChange::Add { .. }));
    }

    #[test]
    fn system_crontab() {
        let t = "SHELL=/bin/sh\nPATH=/usr/sbin:/usr/bin\n# comment\n17 *\t* * *\troot    cd / && run-parts --report /etc/cron.hourly\n@reboot www-data /srv/start\n25 6 * * * root\n";
        let j = parse_system_crontab("/etc/crontab", t, ts(2026, 11, 26, 10, 0), 0);
        assert_eq!(j.len(), 2);
        assert_eq!((j[0].user.as_str(), j[0].command.as_str()), ("root", "cd / && run-parts --report /etc/cron.hourly"));
        assert_eq!(j[0].description, "Hourly at :17");
        assert_eq!(j[1].user, "www-data");
    }

    #[test]
    fn load_output() {
        let l = parse_load_output("1764151200 +0600 +06\ndev\n---nanotunnel---\n# x\n0 1 * * * a\n---nanotunnel-exit:0\n").unwrap();
        assert_eq!((l.now, l.offset, l.tz.as_str(), l.user.as_str()), (1_764_151_200, 21_600, "+06", "dev"));
        assert_eq!(l.text, "# x\n0 1 * * * a\n");
        assert!(l.has_crontab);
        // No trailing newline in the crontab is preserved exactly
        let l = parse_load_output("1 -0330 NST\nu\n---nanotunnel---\n0 1 * * * a---nanotunnel-exit:0\n").unwrap();
        assert_eq!((l.text.as_str(), l.offset), ("0 1 * * * a", -(3 * 3600 + 30 * 60)));
        let l = parse_load_output("1 +0000 UTC\nu\n---nanotunnel---\nno crontab for u\n---nanotunnel-exit:1\n").unwrap();
        assert!(!l.has_crontab && l.text.is_empty());
        assert!(parse_load_output("1 +0000 UTC\nu\n---nanotunnel---\nsh: crontab: not found\n---nanotunnel-exit:127\n").unwrap_err().contains("not installed"));
        assert!(parse_load_output("garbage").is_err());
    }

    #[test]
    fn timers() {
        let t = "NEXT                        LEFT          LAST                        PASSED       UNIT                         ACTIVATES\n\
Thu 2026-11-26 12:00:00 UTC 1h 2min left  Thu 2026-11-26 10:00:00 UTC 57min ago    logrotate.timer              logrotate.service\n\
n/a                         n/a           Wed 2026-11-25 00:00:01 UTC 1 day ago    foo.timer                    foo.service\n\
\n2 timers listed.\nPass --all to see loaded but inactive timers, too.\n";
        let v = parse_timers(t);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0], Timer {
            next: "Thu 2026-11-26 12:00:00 UTC".into(),
            left: "1h 2min left".into(),
            last: "Thu 2026-11-26 10:00:00 UTC".into(),
            passed: "57min ago".into(),
            unit: "logrotate.timer".into(),
            activates: "logrotate.service".into(),
        });
        assert_eq!((v[1].next.as_str(), v[1].unit.as_str()), ("", "foo.timer"));
        assert!(parse_timers("0 timers listed.\n").is_empty());
    }

    #[test]
    fn quoting() {
        assert_eq!(sh_quote("a'b"), "'a'\\''b'");
        assert!(load_script().starts_with("sh -c '"));
    }
}
