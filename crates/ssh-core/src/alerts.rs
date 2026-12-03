//! Server-side alerts ("On server" mode): a POSIX `sh` + `awk` script that cron
//! runs every 1/5/15 minutes, so alerts keep working while the app is closed.
//!
//! Files on the server (all under the login user's home, inside nanoTunnel's
//! own `~/.nanotunnel`, so "remove nanoTunnel from this server" takes them too):
//! * `~/.nanotunnel/alerts/alert.sh`      (mode 700) the script, [`ALERT_SCRIPT`]
//! * `~/.nanotunnel/alerts/alert.conf`    (mode 600) rendered by [`render_config`]; holds webhook URLs / bot tokens
//! * `~/.nanotunnel/alerts/alert-state/`  (mode 700) per-rule counters, `last-run`, `events.log`
//! * one crontab line ending in `# nanotunnel-alert` (the Cron feature shows it as managed)
//!
//! Older versions used `~/.ops/` and the marker `# ops-alert`. Both are still
//! recognised (status, Cron view, uninstall, nanoTunnel-home removal) and a
//! reinstall migrates: the legacy line and `~/.ops/alert*` files are removed.
//!
//! Server load: install/uninstall/status/test are each one SFTP burst and/or one
//! `exec`, only when the user clicks. Nothing runs from the app on a timer; the
//! cron job itself costs one short `sh` run per interval (plus a 1 s CPU sample).

use std::collections::BTreeMap;

use russh::ChannelMsg;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use crate::{Error, Result, SshSession};

/// Bumped whenever [`ALERT_SCRIPT`] changes; the UI offers "Update" when the
/// installed script reports an older version.
pub const SCRIPT_VERSION: &str = "3";

/// Marker at the end of the crontab line (exact text: the Cron feature relies on it).
pub const CRON_MARKER: &str = "# nanotunnel-alert";
/// Marker written by older versions (with files in `~/.ops/`); still recognised.
pub const LEGACY_CRON_MARKER: &str = "# ops-alert";
/// Extended regex (grep -E) matching a crontab line with either marker.
pub const CRON_MARKER_RE: &str = "# (nanotunnel|ops)-alert$";

/// The server-side script. POSIX sh + awk only (dash / busybox ash compatible).
pub const ALERT_SCRIPT: &str = r##"#!/bin/sh
# nanotunnel-alert: server-side alerts installed by the nanoTunnel app. Managed file:
# update or uninstall it from nanoTunnel (server > Alerts) rather than editing it.
# Run by cron; checks CPU, memory, swap, load per core and disk usage and posts
# to Slack / Telegram / a generic webhook. POSIX sh + awk, no bash needed.
#   alert.sh            run the checks once (what cron does)
#   alert.sh --test     send a test message to every configured channel
#   alert.sh --version  print the script version
NT_ALERT_VERSION=3

case "${1:-}" in
  --version|-v) echo "$NT_ALERT_VERSION"; exit 0 ;;
esac

umask 077
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH
export PATH
LC_ALL=C
export LC_ALL
TAB=$(printf '\t')

NT_DIR=${NT_ALERT_DIR:-$HOME/.nanotunnel/alerts}
STATE=$NT_DIR/alert-state

# --- helpers -----------------------------------------------------------------

# json_str TEXT: TEXT escaped for use inside a JSON (or curl config) "string".
json_str() {
  printf '%s' "$1" | awk '
    BEGIN { for (i = 1; i < 32; i++) ctl = ctl sprintf("%c", i) }
    {
      if (NR > 1) printf "%s", "\\n"
      n = length($0)
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (c == "\\") printf "%s", "\\\\"
        else if (c == "\"") printf "%s", "\\\""
        else if (c == "\t") printf "%s", "\\t"
        else if (c == "\r") printf "%s", "\\r"
        else if (index(ctl, c) > 0) printf "%s", " "
        else printf "%s", c
      }
    }'
}

# num VALUE: VALUE if it is a plain decimal number, else null (for JSON).
num() {
  awk -v v="$1" 'BEGIN { if (v ~ /^-?[0-9]+(\.[0-9]+)?$/) print v; else print "null" }'
}

# over VALUE THRESHOLD: true when VALUE > THRESHOLD.
over() {
  awk -v v="$1" -v t="$2" 'BEGIN { exit !(v + 0 > t + 0) }'
}

# http_post URL JSON: prints the HTTP status code (000 = no answer, none = no client).
# curl gets URL and body through a config on stdin so tokens never show up in `ps`.
http_post() {
  if command -v curl >/dev/null 2>&1; then
    hp_code=$( {
        printf 'url = "%s"\n' "$(json_str "$1")"
        printf 'data-binary = "%s"\n' "$(json_str "$2")"
        printf 'header = "Content-Type: application/json"\n'
      } | curl -sS -m 20 -o /dev/null -w '%{http_code}' -K - 2>/dev/null )
    [ -n "$hp_code" ] || hp_code=000
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -T 20 -O /dev/null --header='Content-Type: application/json' \
        --post-data="$2" "$1" </dev/null >/dev/null 2>&1; then
      hp_code=200
    else
      hp_code=000
    fi
  else
    hp_code=none
  fi
  echo "$hp_code"
}

# report CHANNEL CODE: print one result line and count it.
report() {
  case $2 in
    2??) echo "$1: ok (HTTP $2)"; sent=$((sent + 1)) ;;
    none) echo "$1: FAILED (neither curl nor wget is installed)"; failed=$((failed + 1)) ;;
    000) echo "$1: FAILED (no response: network, DNS or TLS problem)"; failed=$((failed + 1)) ;;
    *) echo "$1: FAILED (HTTP $2)"; failed=$((failed + 1)) ;;
  esac
}

# send_all STATUS RULE VALUE THRESHOLD TEXT: post to every configured channel.
send_all() {
  sa_st=$1; sa_rule=$2; sa_val=$3; sa_thr=$4
  sa_text=$(json_str "$5")
  sent=0; failed=0
  if [ -n "${SLACK_WEBHOOK:-}" ]; then
    report slack "$(http_post "$SLACK_WEBHOOK" "{\"text\":\"$sa_text\"}")"
  fi
  if [ -n "${TG_TOKEN:-}" ] && [ -n "${TG_CHAT:-}" ]; then
    report telegram "$(http_post "https://api.telegram.org/bot$TG_TOKEN/sendMessage" \
      "{\"chat_id\":\"$(json_str "$TG_CHAT")\",\"text\":\"$sa_text\",\"disable_web_page_preview\":true}")"
  fi
  if [ -n "${WEBHOOK_URL:-}" ]; then
    sa_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    report webhook "$(http_post "$WEBHOOK_URL" \
      "{\"server\":\"$(json_str "$SERVER_NAME")\",\"rule\":\"$(json_str "$sa_rule")\",\"value\":$(num "$sa_val"),\"threshold\":$(num "$sa_thr"),\"status\":\"$sa_st\",\"time\":\"$sa_time\",\"message\":\"$sa_text\"}")"
  fi
  if [ $((sent + failed)) -eq 0 ]; then
    echo "no channel configured"
  fi
}

# event STATUS RULE VALUE THRESHOLD TEXT: notify and append to events.log.
event() {
  if [ "$1" = fired ]; then ev_text="[ALERT] $SERVER_NAME: $5"; else ev_text="[OK] $SERVER_NAME: $5"; fi
  ev_res=$(send_all "$1" "$2" "$3" "$4" "$ev_text" | tr '\n\t' '; ')
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$NOW" "$1" "$2" "$3" "$4" "$ev_res" >> "$STATE/events.log"
  if [ "$(wc -l < "$STATE/events.log")" -gt 300 ]; then
    tail -n 200 "$STATE/events.log" > "$STATE/events.tmp" && mv "$STATE/events.tmp" "$STATE/events.log"
  fi
}

# rule_check KEY LABEL VALUE THRESHOLD COUNT UNIT RULE
# Fires after COUNT consecutive checks over THRESHOLD (at most once per
# COOLDOWN seconds), sends "recovered" once it drops back.
rule_check() {
  rk=$1; rl=$2; rv=$3; rt=$4; rn=$5; ru=$6; rr=$7
  rf=$STATE/$rk
  rc=0; rfire=0; rlast=0
  if [ -r "$rf" ]; then read -r rc rfire rlast < "$rf" || true; fi
  case $rc in ''|*[!0-9]*) rc=0 ;; esac
  case $rfire in 1) ;; *) rfire=0 ;; esac
  case $rlast in ''|*[!0-9]*) rlast=0 ;; esac
  if over "$rv" "$rt"; then
    rc=$((rc + 1))
    if [ "$rfire" = 0 ] && [ "$rc" -ge "$rn" ] && [ $((NOW - rlast)) -ge "$COOLDOWN" ]; then
      event fired "$rr" "$rv" "$rt" "$rl is $rv$ru (threshold $rt$ru, $rc checks in a row)"
      rfire=1; rlast=$NOW
    fi
  else
    if [ "$rfire" = 1 ]; then
      event recovered "$rr" "$rv" "$rt" "$rl recovered: $rv$ru (threshold $rt$ru)"
    fi
    rc=0; rfire=0
  fi
  echo "$rc $rfire $rlast" > "$rf"
}

cpu_snap() {
  awk '/^cpu / { t = 0; for (i = 2; i <= NF && i <= 9; i++) t += $i; print t, $5 + $6; exit }' /proc/stat
}

# --- config ------------------------------------------------------------------

if [ "${1:-}" = --json ]; then json_str "${2:-}"; echo; exit 0; fi

if [ -z "${NT_CONF_INLINE:-}" ]; then
  if [ ! -r "$NT_DIR/alert.conf" ]; then
    echo "nanotunnel-alert: $NT_DIR/alert.conf not found" >&2
    exit 1
  fi
  . "$NT_DIR/alert.conf"
fi

: "${SERVER_NAME:=$(hostname 2>/dev/null || uname -n)}"
: "${COOLDOWN:=600}"
: "${CPU_ON:=1}" "${CPU_MAX:=85}" "${CPU_N:=3}"
: "${MEM_ON:=1}" "${MEM_MAX:=90}" "${MEM_N:=3}"
: "${SWAP_ON:=1}" "${SWAP_MAX:=80}" "${SWAP_N:=3}"
: "${LOAD_ON:=1}" "${LOAD_MAX:=2}" "${LOAD_N:=3}"
: "${DISK_ON:=1}" "${DISK_MAX:=85}" "${DISK_N:=1}"

NOW=$(date +%s)

# --- test --------------------------------------------------------------------

if [ "${1:-}" = --test ]; then
  echo "nanotunnel-alert $NT_ALERT_VERSION test from $SERVER_NAME"
  if command -v curl >/dev/null 2>&1; then echo "http client: curl"
  elif command -v wget >/dev/null 2>&1; then echo "http client: wget"
  else echo "http client: none (install curl or wget)"; fi
  send_all test test 0 0 "[TEST] $SERVER_NAME: test message from nanoTunnel alerts - this channel works."
  if [ "$failed" -eq 0 ] && [ "$sent" -gt 0 ]; then exit 0; fi
  exit 1
fi

if [ -n "${1:-}" ]; then
  echo "usage: $0 [--test|--version]" >&2
  exit 2
fi

# --- checks ------------------------------------------------------------------

if [ ! -r /proc/stat ]; then
  echo "nanotunnel-alert: /proc/stat not readable (Linux only)" >&2
  exit 1
fi
mkdir -p "$STATE" || exit 1

CPU=-; MEM=-; SWAP=-; LOADPC=-; DISKMAX=-

if [ "$CPU_ON" = 1 ]; then
  c1=$(cpu_snap); sleep 1; c2=$(cpu_snap)
  CPU=$(echo "$c1 $c2" | awk '{ dt = $3 - $1; di = $4 - $2; if (dt > 0) printf "%.1f", (dt - di) * 100 / dt; else printf "0" }')
  rule_check cpu "CPU" "$CPU" "$CPU_MAX" "$CPU_N" "%" cpu
fi

eval "$(awk '
  /^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2; h = 1 } /^MemFree:/ { f = $2 }
  /^Buffers:/ { b = $2 } /^Cached:/ { c = $2 } /^SwapTotal:/ { st = $2 } /^SwapFree:/ { sf = $2 }
  END {
    if (!h) a = f + b + c
    printf "MEMP=%.1f\n", (t > 0) ? (t - a) * 100 / t : 0
    printf "SWAPP=%.1f\n", (st > 0) ? (st - sf) * 100 / st : 0
    printf "SWAPT=%d\n", st
  }' /proc/meminfo)"

if [ "$MEM_ON" = 1 ]; then
  MEM=$MEMP
  rule_check mem "Memory" "$MEM" "$MEM_MAX" "$MEM_N" "%" mem
fi
if [ "$SWAP_ON" = 1 ] && [ "${SWAPT:-0}" -gt 0 ]; then
  SWAP=$SWAPP
  rule_check swap "Swap" "$SWAP" "$SWAP_MAX" "$SWAP_N" "%" swap
fi
if [ "$LOAD_ON" = 1 ] && [ -r /proc/loadavg ]; then
  LOADPC=$(awk 'NR == FNR { if ($1 ~ /^cpu[0-9]/) n++; next } { if (n < 1) n = 1; printf "%.2f", $1 / n; exit }' /proc/stat /proc/loadavg)
  rule_check load "Load per core" "$LOADPC" "$LOAD_MAX" "$LOAD_N" "" load
fi

if [ "$DISK_ON" = 1 ]; then
  df -P 2>/dev/null | awk '
    NR > 1 && $2 > 0 {
      fs = $1; m = $6
      for (i = 7; i <= NF; i++) m = m " " $i
      if (fs ~ /^(tmpfs|devtmpfs|udev|overlay|shm|none|proc|sysfs|squashfs)$/) next
      if (m ~ /^\/(proc|sys|dev|run|snap)(\/|$)/) next
      p = $5; sub(/%$/, "", p)
      if (p ~ /^[0-9]+$/) print p "\t" m
    }' > "$STATE/df.tmp"
  while IFS=$TAB read -r dp dm <&3; do
    dk=disk_$(printf '%s' "$dm" | tr -c 'A-Za-z0-9' '_')
    rule_check "$dk" "Disk $dm" "$dp" "$DISK_MAX" "$DISK_N" "%" "disk:$dm"
    if [ "$DISKMAX" = - ] || [ "$dp" -gt "$DISKMAX" ]; then DISKMAX=$dp; fi
  done 3< "$STATE/df.tmp"
  rm -f "$STATE/df.tmp"
fi

printf '%s cpu=%s mem=%s swap=%s load=%s disk=%s\n' "$NOW" "$CPU" "$MEM" "$SWAP" "$LOADPC" "$DISKMAX" > "$STATE/last-run"
exit 0
"##;

// ------------------------------------------------------------------ config

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Channels {
    pub slack_webhook: String,
    pub telegram_token: String,
    pub telegram_chat_id: String,
    pub webhook_url: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RuleCfg {
    pub enabled: bool,
    pub threshold: f64,
    /// Consecutive checks over the threshold before it fires.
    pub count: u32,
}

/// Everything the script needs; built by the UI from the effective settings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerAlertConfig {
    pub server_name: String,
    pub channels: Channels,
    pub cpu: RuleCfg,
    pub mem: RuleCfg,
    pub swap: RuleCfg,
    pub load: RuleCfg,
    pub disk: RuleCfg,
    /// Cron interval in minutes: 1, 5 or 15.
    pub interval_min: u32,
    pub cooldown_min: u32,
}

/// Single-quote for POSIX sh: `'` becomes `'\''`.
pub fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn check_url(name: &str, v: &str) -> Result<(), String> {
    if v.is_empty() {
        return Ok(());
    }
    if !(v.starts_with("https://") || v.starts_with("http://")) {
        return Err(format!("{name} must start with https:// (or http://)"));
    }
    if v.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!("{name} must not contain spaces or control characters"));
    }
    Ok(())
}

/// Checks a config before anything is sent to the server. Error texts are shown to the user.
pub fn validate(cfg: &ServerAlertConfig) -> Result<(), String> {
    let c = &cfg.channels;
    check_url("Slack webhook URL", c.slack_webhook.trim())?;
    check_url("Webhook URL", c.webhook_url.trim())?;
    let tok = c.telegram_token.trim();
    if !tok.is_empty() {
        let ok = tok.split_once(':').is_some_and(|(id, rest)| {
            !id.is_empty()
                && id.bytes().all(|b| b.is_ascii_digit())
                && !rest.is_empty()
                && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        });
        if !ok {
            return Err("Telegram bot token should look like 123456789:AAE-xyz… (from @BotFather)".into());
        }
        if c.telegram_chat_id.trim().is_empty() {
            return Err("Telegram needs a chat id as well as the bot token".into());
        }
    }
    let chat = c.telegram_chat_id.trim();
    if !chat.is_empty() && !(chat.starts_with('@') || chat.trim_start_matches('-').bytes().all(|b| b.is_ascii_digit())) {
        return Err("Telegram chat id must be a number (e.g. -1001234567890) or @channelname".into());
    }
    if chat.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err("Telegram chat id must not contain spaces".into());
    }
    if cfg.server_name.chars().any(char::is_control) {
        return Err("server name must not contain control characters".into());
    }
    for (name, r, max) in [
        ("CPU", cfg.cpu, 100.0),
        ("Memory", cfg.mem, 100.0),
        ("Swap", cfg.swap, 100.0),
        ("Load per core", cfg.load, 1000.0),
        ("Disk", cfg.disk, 100.0),
    ] {
        if !r.threshold.is_finite() || r.threshold <= 0.0 || r.threshold > max {
            return Err(format!("{name} threshold must be between 0 and {max}"));
        }
        if !(1..=100).contains(&r.count) {
            return Err(format!("{name} consecutive count must be 1–100"));
        }
    }
    if ![1, 5, 15].contains(&cfg.interval_min) {
        return Err("check interval must be 1, 5 or 15 minutes".into());
    }
    if cfg.cooldown_min > 1440 {
        return Err("cooldown must be at most 1440 minutes".into());
    }
    Ok(())
}

fn fmt_num(v: f64) -> String {
    // Plain decimal (no exponent) so awk and JSON both read it.
    let s = format!("{v:.2}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    s.to_string()
}

/// Renders `alert.conf`: one `NAME='value'` per line, every value single-quoted,
/// so the file can be sourced by `sh` without anything being executed.
pub fn render_config(cfg: &ServerAlertConfig) -> Result<String, String> {
    validate(cfg)?;
    let c = &cfg.channels;
    let mut out = String::from(
        "# nanoTunnel alert config, written by the nanoTunnel app. Contains secrets: keep it mode 600.\n",
    );
    let mut kv = |k: &str, v: &str| {
        out.push_str(k);
        out.push('=');
        out.push_str(&sh_quote(v));
        out.push('\n');
    };
    kv("SERVER_NAME", cfg.server_name.trim());
    kv("SLACK_WEBHOOK", c.slack_webhook.trim());
    kv("TG_TOKEN", c.telegram_token.trim());
    kv("TG_CHAT", c.telegram_chat_id.trim());
    kv("WEBHOOK_URL", c.webhook_url.trim());
    kv("COOLDOWN", &(cfg.cooldown_min * 60).to_string());
    for (p, r) in [("CPU", cfg.cpu), ("MEM", cfg.mem), ("SWAP", cfg.swap), ("LOAD", cfg.load), ("DISK", cfg.disk)] {
        kv(&format!("{p}_ON"), if r.enabled { "1" } else { "0" });
        kv(&format!("{p}_MAX"), &fmt_num(r.threshold));
        kv(&format!("{p}_N"), &r.count.to_string());
    }
    Ok(out)
}

pub fn cron_line(interval_min: u32) -> String {
    format!("*/{interval_min} * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 {CRON_MARKER}")
}

// ------------------------------------------------------------------ status

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerEvent {
    /// Unix seconds (server clock).
    pub time: u64,
    /// "fired" or "recovered".
    pub status: String,
    /// "cpu", "mem", "swap", "load" or "disk:<mount>".
    pub rule: String,
    pub value: Option<f64>,
    pub threshold: Option<f64>,
    /// Per-channel delivery results, e.g. "slack: ok (HTTP 200); ".
    pub delivery: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LastRun {
    pub time: u64,
    /// cpu / mem / swap / load / disk → value ("-" when not checked).
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AlertStatus {
    /// `crontab` command exists on the server.
    pub crontab: bool,
    pub cron_line: Option<String>,
    pub interval_min: Option<u32>,
    /// Version printed by the installed `alert.sh --version`.
    pub version: Option<String>,
    /// Cron line and script both present.
    pub installed: bool,
    /// Installed script is older than this app's.
    pub outdated: bool,
    pub last_run: Option<LastRun>,
    /// Newest last (up to 50).
    pub events: Vec<ServerEvent>,
}

/// Reads the current install, or else a legacy `~/.ops` one (reported as outdated).
const STATUS_SCRIPT: &str = r#"if command -v crontab >/dev/null 2>&1; then echo CRONTAB=1; else echo CRONTAB=0; fi
crontab -l 2>/dev/null | grep -E '# (nanotunnel|ops)-alert$' | sed 's/^/CRON=/'
a="$HOME/.nanotunnel/alerts"; [ -x "$a/alert.sh" ] || { [ -x "$HOME/.ops/alert.sh" ] && a="$HOME/.ops"; }
if [ -x "$a/alert.sh" ]; then echo "VERSION=$("$a/alert.sh" --version 2>/dev/null)"; fi
if [ -r "$a/alert-state/last-run" ]; then sed 's/^/LAST=/' "$a/alert-state/last-run"; fi
if [ -r "$a/alert-state/events.log" ]; then tail -n 50 "$a/alert-state/events.log" | sed 's/^/EVENT=/'; fi
true"#;

fn opt_f64(s: &str) -> Option<f64> {
    s.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// Parses the output of [`STATUS_SCRIPT`].
pub fn parse_status(out: &str) -> AlertStatus {
    let mut st = AlertStatus::default();
    for line in out.lines() {
        let Some((k, v)) = line.split_once('=') else { continue };
        match k {
            "CRONTAB" => st.crontab = v.trim() == "1",
            "CRON" => {
                st.interval_min = v
                    .split_whitespace()
                    .next()
                    .and_then(|f| f.strip_prefix("*/"))
                    .and_then(|n| n.parse().ok())
                    .or_else(|| v.starts_with("* ").then_some(1));
                st.cron_line = Some(v.to_string());
            }
            "VERSION" => {
                let v = v.trim();
                if !v.is_empty() {
                    st.version = Some(v.to_string());
                }
            }
            "LAST" => {
                let mut parts = v.split_whitespace();
                if let Some(time) = parts.next().and_then(|t| t.parse().ok()) {
                    let values = parts
                        .filter_map(|p| p.split_once('='))
                        .map(|(a, b)| (a.to_string(), b.to_string()))
                        .collect();
                    st.last_run = Some(LastRun { time, values });
                }
            }
            "EVENT" => {
                let f: Vec<&str> = v.splitn(6, '\t').collect();
                if f.len() >= 5 {
                    if let Ok(time) = f[0].parse() {
                        st.events.push(ServerEvent {
                            time,
                            status: f[1].to_string(),
                            rule: f[2].to_string(),
                            value: opt_f64(f[3]),
                            threshold: opt_f64(f[4]),
                            delivery: f.get(5).unwrap_or(&"").trim().to_string(),
                        });
                    }
                }
            }
            _ => {}
        }
    }
    st.installed = st.cron_line.is_some() && st.version.is_some();
    let legacy_line = st.cron_line.as_deref().is_some_and(|l| l.trim_end().ends_with(LEGACY_CRON_MARKER));
    st.outdated = legacy_line || st.version.as_deref().is_some_and(|v| v != SCRIPT_VERSION);
    st
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub exit_code: Option<u32>,
    /// stdout + stderr of `alert.sh --test`.
    pub output: String,
}

// ------------------------------------------------------------------ remote operations

/// Runs a command (optionally feeding stdin) and returns (exit code, stdout, stderr).
async fn run(s: &SshSession, cmd: &str, stdin: Option<&[u8]>) -> Result<(Option<u32>, String, String)> {
    let mut ch = s.open_exec(cmd).await?;
    if let Some(input) = stdin {
        ch.data(input).await?;
        ch.eof().await?;
    }
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), None);
    while let Some(msg) = ch.wait().await {
        match msg {
            ChannelMsg::Data { data } => out.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            _ => {}
        }
    }
    Ok((code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned()))
}

fn other(msg: impl Into<String>) -> Error {
    Error::Io(std::io::Error::other(msg.into()))
}

fn is_no_such_file(e: &russh_sftp::client::error::Error) -> bool {
    matches!(e, russh_sftp::client::error::Error::Status(s) if s.status_code == StatusCode::NoSuchFile)
}

fn perms(mode: u32) -> FileAttributes {
    let mut a = FileAttributes::empty();
    a.permissions = Some(mode);
    a
}

/// Makes sure `path` is a real directory (not a symlink) with `mode`.
pub(crate) async fn ensure_dir(s: &SshSession, path: &str, mode: u32) -> Result<()> {
    let sftp = s.sftp().await?;
    match sftp.symlink_metadata(path).await {
        Ok(md) if md.file_type().is_dir() => {}
        Ok(_) => return Err(other(format!("{path} exists and is not a directory (or is a symlink)"))),
        Err(e) if is_no_such_file(&e) => sftp.create_dir(path).await?,
        Err(e) => return Err(e.into()),
    }
    sftp.set_metadata(path, perms(mode)).await?;
    Ok(())
}

/// Writes a file so that its content is never readable beyond `mode`, and a
/// planted symlink can't redirect the write:
/// 1. lstat: a symlink (or anything but a regular file) is refused;
/// 2. missing → created empty with O_EXCL and `mode` (EXCL never follows links);
///    present → chmod to `mode` *before* new content goes in;
/// 3. `save_text` (atomic temp file at 0600 + rename, keeps the mode);
/// 4. chmod `mode` again (covers servers that ignore modes on open).
/// Writes a file that only the owner can read (created with `mode` at open time, never via a symlink).
pub(crate) async fn put_private(s: &SshSession, path: &str, content: &str, mode: u32) -> Result<()> {
    let sftp = s.sftp().await?;
    match sftp.symlink_metadata(path).await {
        Ok(md) if md.file_type().is_file() => sftp.set_metadata(path, perms(mode)).await?,
        Ok(_) => return Err(other(format!("{path} is not a regular file (symlink?); refusing to write"))),
        Err(e) if is_no_such_file(&e) => {
            let mut f = sftp
                .open_with_flags_and_attributes(path, OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE, perms(mode))
                .await?;
            f.set_metadata(perms(mode)).await?;
            f.shutdown().await?;
        }
        Err(e) => return Err(e.into()),
    }
    s.save_text(path, content, None).await?;
    match sftp.symlink_metadata(path).await {
        Ok(md) if md.file_type().is_file() => sftp.set_metadata(path, perms(mode)).await?,
        _ => return Err(other(format!("{path} changed while it was written"))),
    }
    Ok(())
}

fn exec_error(what: &str, code: Option<u32>, out: &str, err: &str) -> Error {
    let detail = if err.trim().is_empty() { out.trim() } else { err.trim() };
    other(format!("{what} failed (exit {}): {detail}", code.map_or("?".into(), |c| c.to_string())))
}

/// Shell fragment that reads the current crontab into `$cur`, or **aborts**
/// (exit 1, crontab untouched) if it can't be read. Only "no crontab yet" counts
/// as empty: any other `crontab -l` failure (spool permission, daemon problem…)
/// must never be mistaken for an empty table, or the rewrite would wipe the user's jobs.
const READ_CRONTAB_ONLY: &str = r#"cur=$(crontab -l 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  case "$cur" in
    *"no crontab for"*|*"can't open"*"No such file"*) cur="" ;;
    *) printf 'could not read the current crontab, nothing was changed: %s\n' "$cur" >&2; exit 1 ;;
  esac
fi
"#;

/// Backs `$cur` up to `~/.nanotunnel/cron-backups/crontab.bak.<ts>` (newest 10 kept).
const BACKUP_CRONTAB: &str = r#"if [ -n "$cur" ]; then
  n="$HOME/.nanotunnel"; d="$n/cron-backups"
  for p in "$n" "$d"; do [ -L "$p" ] && { echo "$p is a symlink; refusing to write a backup" >&2; exit 1; }; done
  ( umask 077; mkdir -p "$d" ) || exit 1
  f="$d/crontab.bak.$(date +%s)"; [ -e "$f" ] && f="$f.$$"
  # owner-only, and noclobber never writes through a planted file or symlink
  ( umask 077; set -C; printf '%s\n' "$cur" > "$f" ) || { echo "could not back up the crontab to $f" >&2; exit 1; }
  ls -1t "$d"/crontab.bak.* 2>/dev/null | sed '1,10d' | while IFS= read -r old; do rm -f "$old"; done
fi
"#;

/// [`READ_CRONTAB_ONLY`], plus the backup when `backup` is set.
pub(crate) fn read_crontab_script(backup: bool) -> String {
    if backup {
        format!("{READ_CRONTAB_ONLY}{BACKUP_CRONTAB}")
    } else {
        READ_CRONTAB_ONLY.to_string()
    }
}

/// Removes a legacy (`~/.ops`) install's files; moves its crontab backups along.
const MIGRATE_LEGACY: &str = r#"o="$HOME/.ops"
if [ -d "$o" ] && [ ! -L "$o" ]; then
  rm -f "$o/alert.sh" "$o/alert.conf"; rm -rf "$o/alert-state"
  b="$HOME/.nanotunnel/cron-backups"
  if ls "$o"/crontab.bak.* >/dev/null 2>&1 && [ ! -L "$HOME/.nanotunnel" ] && [ ! -L "$b" ] && ( umask 077; mkdir -p "$b" ); then
    for f in "$o"/crontab.bak.*; do [ -e "$b/${f##*/}" ] || { chmod 600 "$f"; mv "$f" "$b/"; }; done
  fi
  rmdir "$o" 2>/dev/null
fi
"#;

/// The one exec of an install: (re)place the alerts crontab line (dropping a
/// legacy `# ops-alert` one), migrate a legacy `~/.ops` install, then report status.
/// Without `crontab` the just-written files are removed again.
pub fn install_cmd(interval_min: u32) -> String {
    format!(
        "if ! command -v crontab >/dev/null 2>&1; then \
           rm -f \"$HOME/.nanotunnel/alerts/alert.sh\" \"$HOME/.nanotunnel/alerts/alert.conf\"; \
           echo 'crontab is not installed on this server (install cron or cronie)' >&2; exit 127; fi\n\
         {read}\
         {{ [ -n \"$cur\" ] && printf '%s\\n' \"$cur\" | grep -vE {re}; echo {}; }} | crontab - || exit 1\n\
         {MIGRATE_LEGACY}{STATUS_SCRIPT}",
        sh_quote(&cron_line(interval_min)),
        read = read_crontab_script(true),
        re = sh_quote(CRON_MARKER_RE),
    )
}

/// Removes the crontab line (either marker) and the alert files, current and legacy.
pub fn uninstall_cmd() -> String {
    format!(
        "if command -v crontab >/dev/null 2>&1; then\n{read}\
         {{ [ -n \"$cur\" ] && printf '%s\\n' \"$cur\" | grep -vE {re}; }} | crontab - || exit 1\nfi\n\
         a=\"$HOME/.nanotunnel/alerts\"\n\
         rm -f \"$a/alert.sh\" \"$a/alert.conf\"\n\
         rm -rf \"$a/alert-state\"\n\
         rmdir \"$a\" 2>/dev/null\n\
         {MIGRATE_LEGACY}\
         true",
        read = read_crontab_script(true),
        re = sh_quote(CRON_MARKER_RE),
    )
}

impl SshSession {
    /// Writes the script + config by SFTP, then ONE exec that (re)places the
    /// `# nanotunnel-alert` crontab line and reports the new status.
    pub async fn alerts_install(&self, cfg: &ServerAlertConfig) -> Result<AlertStatus> {
        let conf = render_config(cfg).map_err(other)?;
        let sftp = self.sftp().await?;
        let home = sftp.canonicalize(".").await?.to_string();
        let nt = format!("{}/{}", home.trim_end_matches('/'), crate::nthome::DIR);
        ensure_dir(self, &nt, 0o700).await?;
        let dir = format!("{nt}/alerts");
        ensure_dir(self, &dir, 0o700).await?;
        ensure_dir(self, &format!("{dir}/alert-state"), 0o700).await?;
        put_private(self, &format!("{dir}/alert.conf"), &conf, 0o600).await?;
        put_private(self, &format!("{dir}/alert.sh"), ALERT_SCRIPT, 0o700).await?;

        let cmd = install_cmd(cfg.interval_min);
        let (code, out, err) = run(self, &cmd, None).await?;
        if code != Some(0) {
            return Err(exec_error("installing the cron job", code, &out, &err));
        }
        Ok(parse_status(&out))
    }

    /// One exec: remove the crontab line and the files.
    pub async fn alerts_uninstall(&self) -> Result<()> {
        let cmd = uninstall_cmd();
        let (code, out, err) = run(self, &cmd, None).await?;
        if code != Some(0) {
            return Err(exec_error("uninstall", code, &out, &err));
        }
        Ok(())
    }

    /// One exec: crontab marker, script version, last run and recent events.
    pub async fn alerts_status(&self) -> Result<AlertStatus> {
        let (_, out, _) = run(self, STATUS_SCRIPT, None).await?;
        Ok(parse_status(&out))
    }

    /// Sends a test message to every channel in `cfg`. Runs the script from
    /// stdin with the config inlined (`sh -s -- --test`), so it works before
    /// installing and with unsaved channel settings; nothing is written.
    pub async fn alerts_test(&self, cfg: &ServerAlertConfig) -> Result<TestResult> {
        let conf = render_config(cfg).map_err(other)?;
        let input = format!("NT_CONF_INLINE=1\n{conf}\n{ALERT_SCRIPT}");
        let (code, out, err) = run(self, "sh -s -- --test", Some(input.as_bytes())).await?;
        let mut output = out;
        if !err.trim().is_empty() {
            output.push_str(&err);
        }
        Ok(TestResult { ok: code == Some(0), exit_code: code, output })
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn rule(t: f64, n: u32) -> RuleCfg {
        RuleCfg { enabled: true, threshold: t, count: n }
    }

    fn cfg() -> ServerAlertConfig {
        ServerAlertConfig {
            server_name: "web-1".into(),
            channels: Channels::default(),
            cpu: rule(85.0, 3),
            mem: rule(90.0, 3),
            swap: rule(80.0, 3),
            load: rule(2.0, 3),
            disk: rule(85.0, 1),
            interval_min: 5,
            cooldown_min: 10,
        }
    }

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("nanotunnel-alert-test-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn shells() -> Vec<Vec<&'static str>> {
        let mut v = vec![vec!["sh"]];
        for (bin, args) in [("dash", vec!["dash"]), ("busybox", vec!["busybox", "sh"])] {
            if Command::new("sh").args(["-c", &format!("command -v {bin}")]).output().is_ok_and(|o| o.status.success()) {
                v.push(args);
            }
        }
        v
    }

    #[test]
    fn script_parses_with_sh_n() {
        for sh in shells() {
            let d = tmpdir("syntax");
            let f = d.join("alert.sh");
            std::fs::write(&f, ALERT_SCRIPT).unwrap();
            let o = Command::new(sh[0]).args(&sh[1..]).arg("-n").arg(&f).output().unwrap();
            assert!(o.status.success(), "{sh:?} -n: {}", String::from_utf8_lossy(&o.stderr));
        }
    }

    #[test]
    fn script_avoids_bashisms() {
        for bad in ["[[", "function ", "local ", "$'", "<<<", "source ", "pipefail", "${!", "echo -e", "&>"] {
            for (i, l) in ALERT_SCRIPT.lines().enumerate() {
                if l.trim_start().starts_with('#') {
                    continue;
                }
                assert!(!l.contains(bad), "bash-ism {bad:?} on line {}: {l}", i + 1);
            }
        }
        assert!(ALERT_SCRIPT.contains(&format!("NT_ALERT_VERSION={SCRIPT_VERSION}\n")));
    }

    #[test]
    fn sh_quote_escapes_single_quotes() {
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(sh_quote("it's"), r"'it'\''s'");
        assert_eq!(sh_quote(""), "''");
    }

    #[test]
    fn config_values_survive_sourcing() {
        let mut c = cfg();
        c.server_name = "it's a \"box\" $(touch /tmp/pwned) `id` ; rm -rf ~".into();
        c.channels.slack_webhook = "https://hooks.slack.com/services/T0/B0/x?a='1'&b=$HOME".into();
        c.channels.webhook_url = "https://example.com/h?q=a'b\"c\\d$(id)".into();
        c.channels.telegram_token = "123456:AA-bb_cc".into();
        c.channels.telegram_chat_id = "-100123".into();
        c.load.threshold = 1.5;
        let conf = render_config(&c).unwrap();
        let d = tmpdir("conf");
        let f = d.join("alert.conf");
        std::fs::write(&f, &conf).unwrap();
        let o = Command::new("sh")
            .args(["-c", r#". "$1"; printf '%s\n%s\n%s\n%s\n%s\n%s\n%s' "$SERVER_NAME" "$SLACK_WEBHOOK" "$WEBHOOK_URL" "$TG_TOKEN" "$TG_CHAT" "$LOAD_MAX" "$COOLDOWN""#, "sh"])
            .arg(&f)
            .output()
            .unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        let out = String::from_utf8(o.stdout).unwrap();
        let lines: Vec<&str> = out.split('\n').collect();
        assert_eq!(lines[0], c.server_name);
        assert_eq!(lines[1], c.channels.slack_webhook);
        assert_eq!(lines[2], c.channels.webhook_url);
        assert_eq!(lines[3], "123456:AA-bb_cc");
        assert_eq!(lines[4], "-100123");
        assert_eq!(lines[5], "1.5");
        assert_eq!(lines[6], "600");
        assert!(!std::path::Path::new("/tmp/pwned").exists());
    }

    #[test]
    fn validation_rejects_bad_values() {
        let mut c = cfg();
        c.channels.slack_webhook = "ftp://x".into();
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.channels.webhook_url = "https://a b".into();
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.channels.telegram_token = "123:abc/../x".into();
        c.channels.telegram_chat_id = "1".into();
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.channels.telegram_token = "123:abc".into();
        assert!(validate(&c).is_err(), "token without chat id");
        let mut c = cfg();
        c.cpu.threshold = f64::NAN;
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.mem.count = 0;
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.interval_min = 2;
        assert!(validate(&c).is_err());
        let mut c = cfg();
        c.server_name = "a\nb".into();
        assert!(validate(&c).is_err());
        assert!(validate(&cfg()).is_ok());
    }

    #[test]
    fn cron_line_has_marker_at_end() {
        let l = cron_line(15);
        assert!(l.starts_with("*/15 * * * * $HOME/.nanotunnel/alerts/alert.sh"));
        assert!(l.ends_with(" # nanotunnel-alert"));
    }

    #[test]
    fn parses_status_output() {
        let out = "CRONTAB=1\nCRON=*/5 * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 # nanotunnel-alert\nVERSION=3\n\
                   LAST=1700000000 cpu=12.5 mem=40.1 swap=- load=0.10 disk=55\n\
                   EVENT=1700000000\tfired\tdisk:/var lib\t91\t85\twebhook: FAILED (HTTP 500); \n\
                   EVENT=garbage\n";
        let st = parse_status(out);
        assert!(st.crontab && st.installed && !st.outdated);
        assert_eq!(st.interval_min, Some(5));
        let lr = st.last_run.unwrap();
        assert_eq!(lr.time, 1_700_000_000);
        assert_eq!(lr.values["cpu"], "12.5");
        assert_eq!(lr.values["swap"], "-");
        assert_eq!(st.events.len(), 1);
        assert_eq!(st.events[0].rule, "disk:/var lib");
        assert_eq!(st.events[0].value, Some(91.0));
        assert_eq!(st.events[0].delivery, "webhook: FAILED (HTTP 500);");

        let none = parse_status("CRONTAB=0\n");
        assert!(!none.crontab && !none.installed && none.version.is_none());
        let old = parse_status("CRONTAB=1\nCRON=* * * * * x # nanotunnel-alert\nVERSION=0\n");
        assert!(old.installed && old.outdated);
        // a v2 script (it used OPS_* variable names) still answers --version and is offered an update
        let v2 = parse_status("CRONTAB=1\nCRON=*/5 * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 # nanotunnel-alert\nVERSION=2\n");
        assert!(v2.installed && v2.outdated);
        assert_eq!(old.interval_min, Some(1));
        // a legacy (~/.ops, "# ops-alert") install is recognised and offered as an update
        let legacy = parse_status("CRONTAB=1\nCRON=*/5 * * * * $HOME/.ops/alert.sh >/dev/null 2>&1 # ops-alert\nVERSION=1\n");
        assert!(legacy.installed && legacy.outdated);
        assert_eq!(legacy.interval_min, Some(5));
    }

    /// Install / uninstall shell commands against a fake `crontab` that keeps its table in a file.
    #[test]
    fn cron_commands_replace_and_remove_the_line() {
        let d = tmpdir("cron");
        let bin = d.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let tab = d.join("tab");
        std::fs::write(&tab, "0 1 * * * backup.sh\n*/1 * * * * $HOME/.ops/alert.sh # ops-alert\n").unwrap();
        let fake = format!(
            "#!/bin/sh\nif [ \"$1\" = -l ]; then cat {t}; else cat > {t}.new && mv {t}.new {t}; fi\n",
            t = tab.display()
        );
        std::fs::write(bin.join("crontab"), fake).unwrap();
        Command::new("chmod").arg("+x").arg(bin.join("crontab")).status().unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default());
        let home = d.join("home");
        // a legacy install (~/.ops) with an old crontab backup, as older versions left it
        std::fs::create_dir_all(home.join(".ops/alert-state")).unwrap();
        std::fs::write(home.join(".ops/alert.sh"), "#!/bin/sh\necho 1\n").unwrap();
        std::fs::write(home.join(".ops/alert.conf"), "X=1\n").unwrap();
        std::fs::write(home.join(".ops/crontab.bak.100"), "old\n").unwrap();
        std::fs::create_dir_all(home.join(".nanotunnel/alerts")).unwrap();
        std::fs::write(home.join(".nanotunnel/alerts/alert.sh"), ALERT_SCRIPT).unwrap();
        Command::new("chmod").arg("700").arg(home.join(".nanotunnel/alerts/alert.sh")).status().unwrap();
        let sh = |cmd: &str| Command::new("sh").arg("-c").arg(cmd).env("PATH", &path).env("HOME", &home).output().unwrap();

        for _ in 0..2 {
            let o = sh(&install_cmd(15));
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
            let st = parse_status(&String::from_utf8_lossy(&o.stdout));
            assert!(st.installed && st.crontab, "{st:?}");
            assert_eq!(st.interval_min, Some(15));
        }
        let t = std::fs::read_to_string(&tab).unwrap();
        assert_eq!(t, "0 1 * * * backup.sh\n*/15 * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 # nanotunnel-alert\n");
        // migrated: legacy files gone, legacy backup moved along, ~/.ops removed
        assert!(!home.join(".ops").exists(), "legacy ~/.ops must be gone");
        assert!(home.join(".nanotunnel/cron-backups/crontab.bak.100").exists());

        let o = sh(&uninstall_cmd());
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_to_string(&tab).unwrap(), "0 1 * * * backup.sh\n");
        // alert files gone; only owner-only crontab backups remain
        assert!(!home.join(".nanotunnel/alerts").exists());
        let bdir = home.join(".nanotunnel/cron-backups");
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&bdir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let backups: Vec<_> = std::fs::read_dir(&bdir).unwrap().map(|e| e.unwrap()).filter(|e| e.file_name() != "crontab.bak.100").collect();
        assert!(!backups.is_empty());
        for b in &backups {
            assert!(b.file_name().to_string_lossy().starts_with("crontab.bak."));
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(b.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A `crontab -l` failure other than "no crontab" must abort and leave the table untouched
    /// (it used to be read as empty, so install/uninstall wiped every job).
    #[test]
    fn unreadable_crontab_is_never_overwritten() {
        let d = tmpdir("cronfail");
        let bin = d.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let tab = d.join("tab");
        let orig = "0 1 * * * backup.sh\n*/5 * * * * old # nanotunnel-alert\n";
        std::fs::write(&tab, orig).unwrap();
        let fake = format!(
            "#!/bin/sh\nif [ \"$1\" = -l ]; then echo 'crontab: cannot open /var/spool/cron: Permission denied' >&2; exit 1; \
             else cat > {t}.new && mv {t}.new {t}; fi\n",
            t = tab.display()
        );
        std::fs::write(bin.join("crontab"), fake).unwrap();
        Command::new("chmod").arg("+x").arg(bin.join("crontab")).status().unwrap();
        let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_default());
        let home = d.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let sh = |cmd: &str| Command::new("sh").arg("-c").arg(cmd).env("PATH", &path).env("HOME", &home).output().unwrap();

        for cmd in [install_cmd(5), uninstall_cmd()] {
            let o = sh(&cmd);
            assert!(!o.status.success(), "must fail when the crontab can't be read");
            assert!(String::from_utf8_lossy(&o.stderr).contains("Permission denied"));
            assert_eq!(std::fs::read_to_string(&tab).unwrap(), orig, "crontab must be unchanged");
        }

        // "no crontab for <user>" really means empty: install adds just the alert line.
        let fake_empty = format!(
            "#!/bin/sh\nif [ \"$1\" = -l ]; then echo 'no crontab for dev' >&2; exit 1; else cat > {t}.new && mv {t}.new {t}; fi\n",
            t = tab.display()
        );
        std::fs::write(bin.join("crontab"), fake_empty).unwrap();
        std::fs::create_dir_all(home.join(".nanotunnel/alerts")).unwrap();
        std::fs::write(home.join(".nanotunnel/alerts/alert.sh"), ALERT_SCRIPT).unwrap();
        Command::new("chmod").arg("700").arg(home.join(".nanotunnel/alerts/alert.sh")).status().unwrap();
        let o = sh(&install_cmd(5));
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        assert_eq!(std::fs::read_to_string(&tab).unwrap(), format!("{}\n", cron_line(5)));
        let _ = std::fs::remove_dir_all(&d);
    }

    fn run_script(sh: &[&str], dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        Command::new(sh[0])
            .args(&sh[1..])
            .arg(dir.join("alert.sh"))
            .args(args)
            .env("NT_ALERT_DIR", dir)
            .output()
            .unwrap()
    }

    #[test]
    fn json_escaping_in_script() {
        for sh in shells() {
            let d = tmpdir("json");
            std::fs::write(d.join("alert.sh"), ALERT_SCRIPT).unwrap();
            let o = run_script(&sh, &d, &["--json", "a\"b\\c\td\ne\u{1}f"]);
            assert!(o.status.success(), "{sh:?}");
            assert_eq!(String::from_utf8_lossy(&o.stdout), "a\\\"b\\\\c\\td\\ne f\n", "{sh:?}");
        }
    }

    /// Runs the real check twice on this (Linux) machine: a rule that is always
    /// over threshold must fire exactly once, and delivery failure is logged.
    #[test]
    fn check_run_fires_once_and_keeps_state() {
        if !std::path::Path::new("/proc/stat").exists() {
            return;
        }
        for sh in shells() {
            let d = tmpdir("run");
            std::fs::write(d.join("alert.sh"), ALERT_SCRIPT).unwrap();
            let mut c = cfg();
            c.mem = rule(0.01, 1); // always over
            c.cpu.enabled = false; // skip the 1 s sample
            c.channels.webhook_url = "http://127.0.0.1:9/hook".into(); // discard port: fails fast
            std::fs::write(d.join("alert.conf"), render_config(&c).unwrap()).unwrap();
            for _ in 0..2 {
                let o = run_script(&sh, &d, &[]);
                assert!(o.status.success(), "{sh:?}: {}", String::from_utf8_lossy(&o.stderr));
            }
            let log = std::fs::read_to_string(d.join("alert-state/events.log")).unwrap();
            let fired: Vec<&str> = log.lines().filter(|l| l.contains("\tfired\tmem\t")).collect();
            assert_eq!(fired.len(), 1, "{sh:?}: {log}");
            assert!(fired[0].contains("webhook: FAILED"), "{log}");
            let last = std::fs::read_to_string(d.join("alert-state/last-run")).unwrap();
            assert!(last.contains("cpu=- mem="), "{last}");
            let st = std::fs::read_to_string(d.join("alert-state/mem")).unwrap();
            assert!(st.starts_with("2 1 "), "{st}");
            let _ = std::fs::remove_dir_all(&d);
        }
    }

    #[test]
    fn test_mode_reports_channels() {
        for sh in shells() {
            let d = tmpdir("testmode");
            std::fs::write(d.join("alert.sh"), ALERT_SCRIPT).unwrap();
            std::fs::write(d.join("alert.conf"), render_config(&cfg()).unwrap()).unwrap();
            let o = run_script(&sh, &d, &["--test"]);
            assert!(!o.status.success(), "no channels → failure exit");
            assert!(String::from_utf8_lossy(&o.stdout).contains("no channel configured"));
            let v = run_script(&sh, &d, &["--version"]);
            assert_eq!(String::from_utf8_lossy(&v.stdout).trim(), SCRIPT_VERSION);
        }
    }

    /// The inline (stdin) form used by `alerts_test`.
    #[test]
    fn inline_test_via_stdin() {
        use std::io::Write;
        let mut c = cfg();
        c.channels.webhook_url = "http://127.0.0.1:9/x".into();
        let input = format!("NT_CONF_INLINE=1\n{}\n{ALERT_SCRIPT}", render_config(&c).unwrap());
        let mut child = Command::new("sh")
            .args(["-s", "--", "--test"])
            .env("NT_ALERT_DIR", "/nonexistent-nanotunnel")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
        let o = child.wait_with_output().unwrap();
        let out = String::from_utf8_lossy(&o.stdout);
        assert!(out.contains("test from web-1"), "{out}");
        assert!(out.contains("webhook: FAILED"), "{out}");
    }
}
