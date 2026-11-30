# nanoTunnel: project structure

How the code is organised and how data moves through it. For building, testing
and releasing, see [RUNBOOK.md](RUNBOOK.md).

> **Naming:** the app is shown to users as **nanoTunnel** (`productName` and window
> title in `src-tauri/tauri.conf.json`, `index.html`, the sidebar brand in `App.tsx`).
> Internal identifiers keep the old working name *ops* on purpose and must not be
> renamed casually: the bundle id `com.ops.workstation` decides where saved servers,
> known_hosts and keychain entries live (changing it "loses" them for existing users),
> `~/.ops/` and the `# ops-alert` cron marker are already installed on users' servers,
> and crate/package names (`ops-desktop`, `ssh-core`) are just build names.

## Overview

Ops is an SSH client with a server dashboard. It runs on Linux, Windows, macOS
and Android from one codebase. It is a desktop/mobile app that you give to other
people; nothing here is a hosted service.

It has three layers:

1. **Frontend** (`src/`): React + TypeScript running inside the system webview
   (WebKitGTK on Linux, WebView2 on Windows, WKWebView on macOS, Android
   WebView). xterm.js draws the terminal; zustand holds app state.
2. **Tauri shell** (`src-tauri/`): a thin Rust layer. It exposes *commands*
   the frontend calls (`invoke(...)`), streams data back over Tauri *Channels*,
   and stores profiles and secrets. It has no SSH logic of its own.
3. **Rust crates** (`crates/`): `ssh-core` does all the SSH work (russh 0.65 +
   russh-sftp 4); `metrics-core` parses `/proc` files and computes CPU % and
   network rates.

The main design rule: **monitoring must cost the monitored server almost
nothing**. Nothing is installed on the server (agentless). Each server gets
**one** SSH connection, and terminals, SFTP, metrics and tunnels are all
*channels* inside it. Metrics are read from `/proc` over the SFTP channel that
is already open, so a sample starts no process on the server. All maths is done
on the client.

The management views (System, Docker, Logs, Cron, Alerts) follow the same
rule: they run a command on the server only when you open the view or click
something, never on a timer unless you tick an "auto 5s" box (see "On-demand
views and server load" below). Two features **write to the server**, and only
when you ask: the Cron view edits your user crontab, and the opt-in "On server"
alert mode installs a small script plus a crontab line under `~/.ops/`. With
"On server" alerts off (the default), nothing is installed.

## Architecture

```
┌──────────────────────────── Ops app (user's computer / phone) ────────────────────────────┐
│                                                                                             │
│  Frontend (src/, webview)                                                                   │
│   App.tsx · store.ts (zustand) · components/*  ──►  api.ts  (typed invoke wrappers)        │
│        ▲            ▲              ▲                     │                                  │
│        │ events     │ Channel      │ Channel             │ invoke("cmd", args)              │
│        │ (hostkey-  │ (terminal    │ (MonitorEvent,      ▼                                  │
│        │  prompt,   │  bytes)      │  file Progress)                                        │
│        │  window-   │              │                                                        │
│        │  hidden)   │              │                                                        │
│  ┌─────┴────────────┴──────────────┴────────────────────────────────────────────────────┐  │
│  │ Tauri shell (src-tauri/src): lib.rs commands + Registry, servers.rs, secrets.rs,     │  │
│  │ files.rs, sysinfo.rs, docker.rs, logs.rs, cron.rs, alerts.rs (+ notification plugin).│  │
│  │ Registry maps server id → SshSession, terminal id → input, monitors, tunnels         │  │
│  └─────────────────────────────────────┬────────────────────────────────────────────────┘  │
│                                        │ Rust calls                                         │
│  ┌─────────────────────────────────────▼────────────────────────────────────────────────┐  │
│  │ ssh-core: SshSession (session.rs) + hostkey, terminal, monitor, files, tunnel,       │  │
│  │ sysinfo, docker, logs, cron, alerts, ssh_config.  metrics-core: /proc parsers +      │  │
│  │ Sampler (rates computed here)                                                        │  │
│  └─────────────────────────────────────┬────────────────────────────────────────────────┘  │
└────────────────────────────────────────┼────────────────────────────────────────────────────┘
                                         │  ONE TCP connection / one SSH session per server
                                         ▼
┌────────────────────────────── Remote server (sshd) ─────────────────────────────────────────┐
│  session channel + PTY + shell        → one per terminal tab                               │
│  session channel + "sftp" subsystem   → ONE long-lived sftp-server: file manager AND       │
│                                         Tier A metrics (/proc reads, statvfs), log         │
│                                         tail/follow, System inventory, cron/alert files    │
│  session channel + exec               → Tier B metrics loop (one bash) / df fallback /     │
│                                         exec_capture / on-demand commands of the System,   │
│                                         Docker, Logs, Cron and Alerts views (ps, docker,   │
│                                         journalctl, crontab, ...)                          │
│  direct-tcpip channel                 → one per forwarded TCP connection (tunnels), and   │
│                                         one per server reached THROUGH this one (jump host)│
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

Jump hosts (like `ssh -J`): when a profile has `jumpVia` set, the target's SSH
connection is not a TCP socket from your computer. It runs inside a
`direct-tcpip` channel of the (already connected) jump server's session. The
target's host key and authentication are still checked end to end; the jump
host only relays encrypted bytes. Chains (A via B via C) work the same way.

Tauri terms used in this document:

| Term | Meaning |
|---|---|
| Command | A Rust function marked `#[tauri::command]` and registered in `generate_handler![...]`. The frontend calls it with `invoke("name", {args})`. JS `camelCase` argument names map to Rust `snake_case` automatically. |
| Channel | A one-way stream from Rust to JS, passed as a command argument (`Channel<T>`). Used for terminal output, monitor events, transfer progress and followed log lines (Logs view, Docker container logs). |
| Event | A global broadcast (`app.emit` / `listen`). Used for `hostkey-prompt` and `window-hidden`. |
| Capability | `src-tauri/capabilities/default.json`: which built-in Tauri/plugin APIs the window may use. |
| Plugin | A Tauri add-on with a Rust part (`.plugin(...)` in `lib.rs`) and an npm part. Ops uses `tauri-plugin-dialog` (file pickers) and `tauri-plugin-notification` 2.8.1 (OS notifications for alerts). |

## Directory tree

`target/`, `node_modules/`, `.cache/`, `dist/` are build output or caches and
are not shown (see the end of this section).

```
ops/
├── Cargo.toml                 Rust workspace: members metrics-core, ssh-core, src-tauri; shared dep versions
├── Cargo.lock
├── package.json               npm scripts (dev, build, typecheck, tauri) and pinned JS deps
├── package-lock.json
├── index.html                 Vite entry page; loads src/main.tsx
├── vite.config.ts             Vite: fixed port 1420 (Tauri dev URL), target es2021
├── tsconfig.json              Strict TS, no emit (Vite builds; tsc only typechecks)
├── README.md                  Short overview, monitoring design, roadmap
├── .gitignore                 target/ node_modules/ dist/ tsconfig.tsbuildinfo src-tauri/gen/schemas/ .cache/
├── .dockerignore              Keeps target/, node_modules/, dist/, src-tauri/gen/, .git/ out of docker builds
│
├── crates/
│   ├── metrics-core/          Pure Rust, no I/O. /proc parsing + rate maths. Unit-tested.
│   │   └── src/
│   │       ├── lib.rs         TICK_FILES, Snapshot, Metrics, DiskUsage, Sampler (delta/rate maths)
│   │       └── parse.rs       parse_uptime/stat/meminfo/loadavg/net_dev/mounts
│   └── ssh-core/              All SSH logic (russh + russh-sftp). Usable without Tauri.
│       ├── src/
│       │   ├── lib.rs         Module list + public re-exports
│       │   ├── error.rs       Error enum (one place for all user-visible error texts)
│       │   ├── session.rs     SshSession: connect, auth (password/key/agent), channel openers
│       │   ├── hostkey.rs     known_hosts check, TOFU prompt trait, fingerprints
│       │   ├── terminal.rs    PTY channel → output stream + input/resize handle
│       │   ├── monitor.rs     Metrics poller: Tier A (SFTP) / Tier B (exec loop), poll modes, disks
│       │   ├── files.rs       SFTP file manager: list, mkdir, rename, delete, edit, upload, download
│       │   ├── tunnel.rs      Local port forwarding (ssh -L) with traffic counters
│       │   ├── ssh_config.rs  Reads ~/.ssh/config for the Import dialog
│       │   ├── sysinfo.rs     System view: OS/hardware inventory, listening ports, interfaces, ps, kill, systemd services
│       │   ├── procs.rs       Dashboard "Usage by program": on-demand /proc reader (one persistent bash, builtins only), grouping
│       │   ├── docker.rs      Docker view: docker CLI over exec (containers, stats, logs, images, volumes, networks, compose)
│       │   ├── logs.rs        Logs view: /var/log discovery, tail and follow over SFTP; journalctl view/follow
│       │   ├── cron.rs        Cron view: crontab parser/scheduler, safe crontab edit with backups, run now, systemd timers
│       │   └── alerts.rs      "On server" alerts: the alert.sh script, its config, install/uninstall/status/test
│       └── examples/          Command-line probes against a real server (see RUNBOOK)
│           ├── probe.rs        Runs the monitor N samples, counts processes started on the server
│           ├── files_probe.rs  End-to-end SFTP file-manager check
│           ├── tunnel_probe.rs End-to-end port-forward check
│           ├── agent_probe.rs  Log in via a running SSH agent, run whoami
│           ├── jump_probe.rs   Connect to a target through a jump host, run hostname on both
│           ├── hostkey_probe.rs Host keys: known key silent, key-type change refused, pinned type asked first
│           ├── sysinfo_probe.rs System view backend: inventory, interfaces, processes, services
│           ├── procs_probe.rs   Usage-by-program reader: grouping, CPU deltas, constant process count
│           ├── docker_probe.rs  Docker view backend, read-only (never changes containers)
│           ├── logs_probe.rs    Log discovery, tail, follow, journal
│           ├── cron_probe.rs    Cron load/edit/backup/run; `--fake` adds a stand-in crontab for servers without cron
│           └── alerts_probe.rs  On-server alerts: status, test, install, reinstall, uninstall
│
├── src-tauri/                 The Tauri app crate (package "ops-desktop", lib "ops_desktop_lib")
│   ├── Cargo.toml             Deps: tauri 2, tauri-plugin-dialog, tauri-plugin-notification, ssh-core, serde_json, keyring 4 (desktop only)
│   ├── build.rs               tauri_build::build()
│   ├── tauri.conf.json        App name, identifier com.ops.workstation, window, CSP, bundle icons
│   ├── capabilities/
│   │   └── default.json       Window "main" may use core:default + dialog open/save + notification:default only
│   ├── icons/                 App icons for every platform (generated)
│   ├── gen/android/           Generated Android Gradle project (committed; see below)
│   └── src/
│       ├── main.rs            Desktop entry point → ops_desktop_lib::run()
│       ├── lib.rs             AppState/Registry, host-key prompt bridge, connect/terminal/monitor/
│       │                      tunnel commands, window-hidden event, generate_handler! list
│       ├── servers.rs         servers.json load/save (ServerProfile)
│       ├── secrets.rs         OS keychain get/set/delete (stubs on Android/iOS)
│       ├── files.rs           File-manager + ~/.ssh/config import commands, throttled progress
│       ├── sysinfo.rs         sysinfo_* commands; decodes `ip -j addr` JSON
│       ├── procs.rs           procs_sample / procs_stop; one ProcWatch per server, closed after 30 s idle
│       ├── docker.rs          docker_* commands; registry of running `docker logs -f` streams
│       ├── logs.rs            logs_* commands; registry of running follow streams
│       ├── cron.rs            cron_* commands
│       └── alerts.rs          alerts_* commands; alerts.json load/save (0600)
│
├── src/                       Frontend (React 18 + TypeScript)
│   ├── main.tsx               Waits ≤1.5 s for the bundled font, then renders <App/>
│   ├── App.tsx                Layout: sidebar server list, toolbar, view switch, connect logic, starts the alert engine
│   ├── store.ts               zustand store: servers, per-server live state, poll-mode decisions
│   ├── api.ts                 Typed wrappers for the core Tauri commands + shared TS types
│   ├── icons.tsx              Nerd Font icon glyphs (<I n="..."/>), file-type icons
│   ├── styles.css             Shared styling (dark theme, layout, narrow/phone layout)
│   ├── assets/fonts/          JetBrains Mono Nerd Font (OFL licence), bundled for offline use
│   ├── components/
│   │   ├── TerminalView.tsx   One xterm.js terminal bound to one PTY channel; touch key bar
│   │   ├── Dashboard.tsx      Gauges, charts, per-core bars, network (compact/all), filesystems
│   │   ├── UsageBreakdown.tsx "Usage by program" tree in the CPU/Memory cards + useProcUsage polling hook
│   │   ├── FileManager.tsx    SFTP browser, transfers with progress, built-in text editor
│   │   ├── Tunnels.tsx        Port-forward list/form, live counters
│   │   └── Dialogs.tsx        ServerForm, ConnectDialog, ImportDialog, HostKeyDialog
│   └── features/              Newer views, one folder each: own api.ts (invoke wrappers + types) and CSS
│       ├── sysinfo/           SystemView.tsx (overview, interfaces, processes, services)
│       ├── docker/            DockerView.tsx + Containers, ContainerDetail (logs/inspect/shell), Stats,
│       │                      Images, Compose, VolNet, util.tsx (useAutoRefresh, OutputModal)
│       ├── logs/              LogsView.tsx (source list) + LogViewer.tsx (tail/follow/filter), util.ts
│       ├── cron/              CronView.tsx (jobs, system jobs, timers) + JobForm.tsx (schedule builder)
│       └── alerts/            engine.ts (in-app rules), alertsStore.ts, AlertsView.tsx (per server),
│                              AlertsSettings.tsx (global), AlertToasts.tsx, parts.tsx, index.ts
│
├── dev/                       Developer tooling (all Docker-based; see RUNBOOK)
│   ├── run.sh                 Run any command in the toolchain container (CPU/RAM capped)
│   ├── gui.sh                 Run the built app on a virtual display; click/type/screenshot
│   ├── test-installers.sh     Install .deb and AppImage in clean Ubuntu containers + screenshot
│   ├── sign-apk.sh            zipalign + sign the Android APK with the release keystore
│   ├── toolchain/Dockerfile   Image "ops-toolchain": Ubuntu 24.04, Rust 1.100.0, Node 22, Tauri libs
│   ├── android/Dockerfile     Image "ops-android": ops-toolchain + JDK 17 + Android SDK/NDK
│   ├── sshd/                  Throwaway OpenSSH test servers (Dockerfile + run.sh)
│   └── linux-build/           Older build container that reuses the HOST's ~/.cargo (LEGACY, do not use)
│
├── docker/                    Optional: run the app in a container, viewed in a browser via noVNC
│   ├── Dockerfile             3-stage build: frontend → Rust release binary → runtime with Xvfb/noVNC
│   ├── entrypoint.sh          Starts Xvfb, openbox, x11vnc, websockify; restarts app if closed
│   └── openbox-rc.xml         Kiosk window settings
├── docker-compose.yml         Service "ops" (127.0.0.1:6080) + optional "sshd-test" (profile test)
│
├── .github/workflows/
│   └── release.yml            CI: builds Linux/Windows/macOS installers + Android APK on a v* tag
└── docs/                      This documentation
```

Not in git (ignored), but you will see them on disk:

| Path | What it is |
|---|---|
| `target/toolchain/` | Cargo output from `dev/run.sh` (debug/, release/, Android triples, `release/bundle/{deb,rpm,appimage}`) |
| `target/gui-shots/`, `target/installer-tests/` | Screenshots from `dev/gui.sh` and `dev/test-installers.sh` |
| `target/Ops_android_universal.apk` | Signed APK from `dev/sign-apk.sh` |
| `target/linux-docker/`, `target/debug/` | Output of older build paths (safe to delete) |
| `.cache/cargo/`, `.cache/home/` | Cargo registry and the container's `$HOME` (npm cache, Gradle, etc.) |
| `.cache/gui-home/` | `$HOME` of the GUI test container: app data, `app.log` |
| `.cache/android-release.jks`, `.cache/android-ks-pass` | **Android signing key and its password. Back these up.** |
| `.cache/agent-test/` | Test SSH keys for agent-auth tests |
| `node_modules/`, `dist/` | npm packages; built frontend (embedded into the Rust binary at build time) |
| `src-tauri/gen/schemas/` | Generated Tauri capability schemas |

About `src-tauri/gen/android/`: Tauri generated it with `tauri android init`.
It is a normal Gradle project; Tauri's Gradle plugin (`buildSrc/.../RustPlugin.kt`)
calls cargo to build the Rust library for each Android ABI. You normally don't
edit it. Settings worth knowing: `applicationId`/namespace `com.ops.workstation`,
`minSdk = 24` (Android 7.0), `compileSdk`/`targetSdk = 37`, permission
`INTERNET` only.

## Rust modules

### crates/metrics-core

| File | What it does |
|---|---|
| `lib.rs` | `TICK_FILES` = the five files read every sample: `/proc/uptime`, `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/net/dev`. `Snapshot::parse` turns their text into numbers. `Sampler::push(snapshot)` compares with the previous snapshot and returns `Metrics` (CPU %, per-core %, memory, load, per-interface rx/tx bytes/s, blocked processes). The time between samples is taken from the **server's** `/proc/uptime`, so network delay does not distort rates. Uptime going backwards (reboot) resets the baseline. The first sample has `cpu_percent: None`. `DiskUsage` is the disk row type. |
| `parse.rs` | One parser per file. `parse_net_dev` skips `lo`. `parse_mounts` returns real filesystems from `/proc/mounts`, deduplicated by device (bind mounts and btrfs subvolumes count once). |

### crates/ssh-core

| File | What it does |
|---|---|
| `lib.rs` | Declares modules and re-exports the public API (`SshSession`, `ConnectOptions`, `Auth`, `spawn_monitor`, `PollMode`, `Tier`, ...). |
| `error.rs` | `Error` enum. Its `Display` texts are what the user sees (commands convert errors with `to_string()`). Includes `HostKeyChanged`, `HostKeyRejected`, `AuthFailed`, `Agent`, `Jump`, `Timeout`, `TooLarge`, `NotText`, `Exists`, `InvalidName`. Also collapses OpenSSH's doubled SFTP messages ("Permission denied: Permission denied"). |
| `session.rs` | `SshSession` = one authenticated connection (cheap to clone, `Arc` inside). `connect_via(opts, known_hosts, prompt, via)` connects directly, or, when `via` is a jump session, opens a `direct-tcpip` channel on it and runs SSH over that stream (`russh::client::connect_stream`); the target session keeps a clone of the jump session alive. `connect()` is `connect_via(..., None)`. Both set keepalive 45 s (max 3 missed), TCP nodelay, connect timeout 15 s, then authenticates. `Auth` variants: `Password`, `KeyFile` (path, `~` expanded, optional passphrase), `KeyPem` (key text; not used by the UI yet), `Agent`. Agent auth: `SSH_AUTH_SOCK` on Unix; on Windows the OpenSSH agent pipe, then Pageant; tries at most 5 agent keys (servers usually allow ~6 attempts total). Channel openers: `sftp()` (opened once, lazily, shared), `open_terminal()`, `open_exec()`, `open_direct_tcpip()`, `exec_capture()` (on-demand only, never on a timer). `user_names()` reads `/etc/passwd` once via SFTP to show owner names. |
| `hostkey.rs` | `verify()` checks the server key against the app's own `known_hosts` (OpenSSH format): match → accept; unknown → ask via the `HostKeyPrompt` trait and save if accepted; different → `Error::HostKeyChanged` (never auto-accepted); only a key of *another type* known → `Error::HostKeyTypeChanged` (also a hard error: russh reports this case as "unknown", which is what a downgrade attack looks like). `preferred_for()` orders the client's host-key algorithms so the pinned types are asked for first (as OpenSSH does), so a server with several key types presents the trusted one. `AcceptNew` is a prompt that always says yes, used only by the examples. Host certificates are pinned by their key (no CA trust yet). |
| `terminal.rs` | Wraps a PTY channel. A background task reads channel data into a bounded queue (256 messages, so a slow UI slows the SSH window instead of eating memory) and sends `TerminalEvent::Output` / `Exit`. `TerminalInput` writes keystrokes, resizes (`window_change`), closes. |
| `monitor.rs` | The low-overhead poller; see "Monitoring" below. `spawn_monitor()` returns a `MonitorHandle`; `set_mode()` changes poll mode; dropping the handle stops it. Sends `MonitorEvent`: `Started{tier}`, `Metrics`, `Disks`, `Error`, `Stopped`. |
| `files.rs` | File-manager methods on `SshSession` (all over the shared SFTP channel): `list_dir` (dirs first, case-insensitive), `is_dir`, `mkdir`, `rename`, `remove` (file, symlink or **empty** dir only; no recursive delete by design), `open_text` (regular files only, ≤ 2 MiB, UTF-8 only; returns `TextFile { content, real_path }`), `save_text(path, content, opened_as)` (refuses if `path` no longer resolves to `opened_as`; atomic temp-file + rename, falls back to in-place write if ownership would change; see "File transfer" for the symlink-safety rules), `read_text`/`write_text` (same without the path check), `download`/`upload` (256 KiB chunks, progress callback; regular files only; upload refuses to overwrite and creates with O_EXCL). |
| `tunnel.rs` | `forward_local(TunnelSpec)`: listens on a local TCP port (default bind `127.0.0.1`, port 0 = pick free port) and carries each accepted connection over a new `direct-tcpip` channel. Counts active/total/failed connections and bytes in/out. Dropping the `Tunnel` stops it. |
| `ssh_config.rs` | Parses `~/.ssh/config`: `Host` blocks with `HostName`, `User`, `Port`, `IdentityFile`, defaults from `Host *` and the global section; wildcard patterns and `Match` blocks are skipped. Read-only. |
| `procs.rs` | Dashboard "Usage by program". `ProcWatch::start()` opens **one** persistent `bash --noprofile --norc` exec (plus a one-time `getconf PAGESIZE`) that blocks on stdin and, per request, dumps the aggregate `cpu` line of `/proc/stat` and every `/proc/<pid>/stat` + one cgroup line with builtins only (0 processes per sample, about 3 ms on a small host). `sample()` computes CPU % per process as a share of the whole machine (Δ utime+stime / Δ total jiffies, same as the gauge; the first sample after a start has `cpu_ready: false`), memory as RSS, and groups into Containers (per container; names from `docker ps` at most once per 60 s, only for unseen ids) / Services (per systemd unit) / User sessions / Other (per program) / Kernel threads (totals only). Closes its channel explicitly on drop (russh doesn't). |
| `sysinfo.rs` | System view. `sysinfo_inventory()`: OS (`/etc/os-release`), kernel, hostname, uptime, CPU, memory and listening sockets (`/proc/net/{tcp,tcp6,udp,udp6}`), **all by SFTP reads** (one `uname -m` only if the architecture can't be inferred). One exec each, on demand: `sysinfo_interfaces()` (`ip -j addr`, else `ip -o addr`, else `hostname -I`; the JSON is decoded in `src-tauri/src/sysinfo.rs`), `sysinfo_processes()` (GNU `ps -eo ... --sort=-pcpu`, busybox fallback; hides its own probe), `sysinfo_kill(pid, force)` (`kill -TERM` / `-KILL`, pid validated as a number), `sysinfo_services()` (`systemctl list-units --type=service --all`), `sysinfo_service_status(unit)` (`systemctl status -n 30`). Services are shown, not started/stopped. |
| `docker.rs` | Docker view. Agentless: every operation is one `docker` CLI command over exec (`docker version`, `ps -a`, `stats --no-stream`, `inspect`, `logs`, `images`, `rmi`, `image prune -f`, `system df`, `volume ls`, `network ls`, `compose -p ... up -d/down/restart/pull`), output parsed from `--format '{{json .}}'`. Container actions: start, stop, restart, pause, unpause, remove (`rm` without `-f`, so a running container is refused). Container ids/names are validated before use. `docker_follow_logs()` runs ONE `docker logs -f --tail 0` while the user follows. `DockerError` turns "permission denied ... docker.sock" into a hint (add the user to the `docker` group). Needs `serde_json` (now a dependency of ssh-core). |
| `logs.rs` | Logs view. `logs_discover()` lists `/var/log` two levels deep over SFTP (groups, rotated/compressed files) and checks once for `journalctl`. `log_tail()` reads backwards in chunks (≤ 8 MiB, ≤ 5000 lines, lines cut at 64 KiB). `log_follow()` opens the file once and fstat's the **open SFTP handle** every 1.5 s (no process); every 4th poll it also stats the path to detect rotation; truncation is seen on the handle. More than 4 MiB appearing between polls skips to the last 1 MiB. `journal_view()` = one `journalctl -n N` exec; `journal_follow()` = ONE `journalctl -f` while following. `log_download()` copies at most the last 50 MiB (compressed files whole or refused). `friendly_error()` adds the "add the user to adm/systemd-journal" hint. |
| `cron.rs` | Cron view. Pure parts (unit-tested): schedule parser, `next_runs`, human `describe`, `parse_crontab` (keeps unknown lines verbatim; `# ops-name:` above a job names it, `#ops-paused# ` prefix pauses it, lines ending `# ops-alert` are marked *managed* and never changed), `apply_change` (add/update/delete/duplicate/pause). Remote: `cron_load()` = one exec (`date` + `crontab -l`) plus SFTP reads of `/etc/crontab`, `/etc/cron.d/*`, `/etc/cron.{hourly,daily,weekly,monthly}`. `cron_save(base, change)` (see "Cron editing"). `cron_run()` runs a job's command now (`sh -c` in `$HOME`, crontab env vars, 300 s limit via `timeout` if present, output capped at 1 MiB). `cron_timers()` = `systemctl list-timers --all`. |
| `alerts.rs` | "On server" alerts. `ALERT_SCRIPT` (POSIX `sh` + `awk`, version `SCRIPT_VERSION`) checks CPU (1 s sample), memory, swap, load per core and `df` usage, keeps per-rule counters/cooldown in `~/.ops/alert-state/`, and posts to Slack / Telegram / a generic webhook with `curl` (URL and body via `-K -` on stdin, so tokens don't show in `ps`) or `wget`. `validate()` + `render_config()` build `alert.conf` (shell-quoted). `alerts_install()` writes the files by SFTP (`put_private`: refuses symlinks, creates with O_EXCL and the final mode) then one exec that replaces the `# ops-alert` crontab line. `alerts_uninstall()`, `alerts_status()` (one exec each) and `alerts_test()` (runs the script from stdin with the config inlined; writes nothing). |

### src-tauri/src

| File | What it does |
|---|---|
| `main.rs` | Desktop entry point; hides the console window on Windows release builds. |
| `lib.rs` | `run()` builds the Tauri app: dialog and notification plugins, `AppState` (a `Registry` behind a mutex: sessions by server id, terminal inputs by id, monitors by server id, tunnels by id), the host-key prompt bridge (`UiHostKeyPrompt`), a window-event hook that emits `window-hidden` on resize/focus changes, and the command list. Also holds the connect, terminal, monitor and tunnel commands. |
| `servers.rs` | `ServerProfile` (id, name, host, port, user, keyPath, group, useAgent, jumpVia, tunnels) and load/save of `servers.json` (write to temp + rename). |
| `secrets.rs` | Keychain access via the `keyring` crate, service name `com.ops.workstation`, account = server id. On Android/iOS the functions are stubs: `available()` is false, `set` errors. Calls run on a blocking thread. |
| `files.rs` | File-manager commands (thin wrappers over `ssh-core::files`) and `ssh_config_import`. Progress is throttled to about 10 messages/s. |
| `procs.rs` | `procs_sample` / `procs_stop` over `ssh-core::procs`. State lives in its own `ProcsState` (not the Registry); a watch unused for 30 s is closed; `ssh_disconnect` drops it; after an error the same error is returned for 15 s without a new exec. |
| `sysinfo.rs` | `sysinfo_*` commands over `ssh-core::sysinfo`; parses `ip -j addr` JSON with `serde_json`. |
| `docker.rs` | `docker_*` commands over `ssh-core::docker`. Keeps a map of running `docker logs -f` streams (stream id → stop sender); an empty batch on the channel means the stream ended. |
| `logs.rs` | `logs_*` commands over `ssh-core::logs`. Same stream map for file and journal follows; `logs_stream_stop` ends one. |
| `cron.rs` | `cron_*` commands over `ssh-core::cron`. `cron_preview` is pure computation (no server traffic). |
| `alerts.rs` | `alerts.json` in the app data dir: load (missing file = defaults, global mode "In app"), save (keeps the newest 300 history events; write to temp + rename, mode 0600 on Unix because it holds webhook URLs and bot tokens). The `alerts_server_*` commands validate the config, then call `ssh-core::alerts`. |

### Tauri commands (all registered in `src-tauri/src/lib.rs` → `generate_handler!`)

| Feature | Command | Defined in | Notes |
|---|---|---|---|
| Connection | `ssh_connect(serverId, opts, via)` | lib.rs | Returns label `user@host:port` (plus ` via <jump label>`). Reuses an existing open session for the same id. `via` = server id of an **already connected** jump server, or null. |
| | `ssh_disconnect(serverId)` | lib.rs | Also stops that server's monitor and tunnels. |
| | `hostkey_answer(id, accept)` | lib.rs | Answer to a `hostkey-prompt` event. |
| Terminal | `terminal_open(serverId, cols, rows, onOutput: Channel)` | lib.rs | Returns terminal id. Output is raw bytes (ArrayBuffer); exit arrives as JSON `{"exit": code}`. |
| | `terminal_write(id, data)` | lib.rs | Keystrokes (string). |
| | `terminal_resize(id, cols, rows)` | lib.rs | |
| | `terminal_close(id)` | lib.rs | |
| Monitoring | `monitor_start(serverId, mode, onEvent: Channel)` | lib.rs | Replaces any existing monitor for that server. |
| | `monitor_mode(serverId, mode)` | lib.rs | `foreground` / `background` / `paused`. |
| | `monitor_stop(serverId)` | lib.rs | |
| Profiles | `servers_load()`, `servers_save(servers)` | servers.rs | Whole list is saved each time. |
| Secrets | `secrets_available()`, `secret_get(serverId)`, `secret_set(serverId, secret)`, `secret_delete(serverId)` | secrets.rs | |
| Files | `files_list(serverId, path)`, `files_is_dir`, `files_mkdir(serverId, dir, name)`, `files_rename(serverId, path, newName)`, `files_remove`, `files_read_text` → `{content, realPath}`, `files_write_text(serverId, path, content, realPath?)` | files.rs | |
| | `files_download(serverId, remote, local, onProgress)`, `files_upload(serverId, local, remoteDir, onProgress)` | files.rs | Progress `{done, total}`. |
| Import | `ssh_config_import()` | files.rs | Reads `~/.ssh/config` on the user's machine. |
| Tunnels | `tunnel_start(serverId, spec)`, `tunnel_stop(id)`, `tunnel_list(serverId)` | lib.rs | `tunnel_list` is local bookkeeping only (no server traffic). |
| Dashboard | `procs_sample(serverId)` → `ProcUsage` | procs.rs | Starts the server's /proc reader on first use (one persistent bash); then 0 processes per sample. |
| | `procs_stop(serverId)` | procs.rs | Ends the reader (bash exits). |
| System | `sysinfo_inventory(serverId)` | sysinfo.rs | SFTP reads only. |
| | `sysinfo_interfaces(serverId)`, `sysinfo_processes(serverId)`, `sysinfo_services(serverId)`, `sysinfo_service_status(serverId, unit)` | sysinfo.rs | One exec each. |
| | `sysinfo_kill(serverId, pid, force)` | sysinfo.rs | **Changes the server**: SIGTERM, or SIGKILL with `force`. UI asks first. |
| Docker | `docker_status`, `docker_containers`, `docker_stats`, `docker_inspect(serverId, id)`, `docker_logs(serverId, id, tail)`, `docker_images`, `docker_df`, `docker_volumes`, `docker_networks` | docker.rs | Read-only; one `docker` command each. `docker_status` reports missing docker / no permission / daemon down. |
| | `docker_action(serverId, id, action)` | docker.rs | **Changes the server**: `start` / `stop` / `restart` / `pause` / `unpause` / `remove`. |
| | `docker_image_remove(serverId, image)`, `docker_image_prune(serverId)` | docker.rs | **Changes the server**: `docker rmi`, `docker image prune -f` (dangling images only). |
| | `docker_compose(serverId, project, workingDir, configFiles, action)` | docker.rs | **Changes the server**: `up` (-d) / `down` / `restart` / `pull`. Projects come from container labels. Returns the command and its output. |
| | `docker_logs_follow(serverId, id, onLines: Channel)` → stream id, `docker_stream_stop(id)` | docker.rs | One `docker logs -f` process while following. |
| | `docker_logs_download(serverId, id, local)` | docker.rs | Whole container log to a local file (no size cap). |
| Logs | `logs_discover(serverId)`, `logs_stat(serverId, path)`, `logs_tail(serverId, path, lines)` | logs.rs | SFTP only. |
| | `logs_follow(serverId, path, from, onEvent: Channel)` → stream id | logs.rs | fstat of an open SFTP handle every 1.5 s; no process. |
| | `logs_journal_units(serverId)`, `logs_journal_view(serverId, filter, lines)` | logs.rs | One exec each (`systemctl list-units`, `journalctl`). |
| | `logs_journal_follow(serverId, filter, onEvent: Channel)` → stream id | logs.rs | ONE `journalctl -f` while following. |
| | `logs_stream_stop(id)`, `logs_download(serverId, path, local)` | logs.rs | Download = last 50 MiB at most. |
| Cron | `cron_load(serverId)`, `cron_timers(serverId)` | cron.rs | One exec each (+ SFTP reads of system crontabs). |
| | `cron_save(serverId, base, change)` | cron.rs | **Changes the server**: rewrites the user crontab (see "Cron editing"). |
| | `cron_preview(expr, now, offset)` | cron.rs | Pure; no server traffic. |
| | `cron_run(serverId, command, env)` | cron.rs | **Runs the job's command now** (300 s limit). UI asks first. |
| Alerts | `alerts_load()`, `alerts_save(settings)` | alerts.rs | Local `alerts.json` only. |
| | `alerts_server_status(serverId)` | alerts.rs | One exec. |
| | `alerts_server_install(serverId, config)`, `alerts_server_uninstall(serverId)` | alerts.rs | **Write to the server**: `~/.ops/alert.sh`, `alert.conf`, `alert-state/` and a crontab line (see "Alerts"). |
| | `alerts_server_test(serverId, config)` | alerts.rs | Runs the script once from stdin with `--test`; **sends a real message** to every configured channel; writes no files. |

Events from Rust to the UI: `hostkey-prompt` (payload `{id, info}`) and
`window-hidden` (bool).

The newer features have their own invoke wrappers in `src/features/<name>/api.ts`
instead of `src/api.ts`. In total `generate_handler!` lists 42 commands for
them (6 `sysinfo_`, 16 `docker_`, 9 `logs_`, 5 `cron_`, 6 `alerts_`).

## Frontend files

| File | What it does |
|---|---|
| `main.tsx` | Waits up to 1.5 s for the bundled "Ops Mono" font (xterm measures cell size once), then renders `<App/>`. |
| `App.tsx` | Whole-window layout. Sidebar: server list with live CPU/memory mini-bars, Add button, an icon-only Import button and a bell button that opens the global alert settings. Toolbar: Terminal / Dashboard / System / Docker / Logs / Cron / Files / Tunnels / Alerts view tabs, Edit, Remove, Connect/Disconnect. Below 1500 px window width only the active tab shows its label (the others are icon + tooltip; at ≤ 700 px all labels are hidden). Only the selected view is mounted (except terminals), so leaving a view stops its auto-refresh and follow streams. Starts the in-app alert engine once and renders `AlertToasts`. `startConnect()` holds the connect decision logic (jump server first if needed → agent → saved secret → ask). Keeps every connected server's terminal tabs mounted so switching servers never kills a shell. Narrow screens (≤ 700 px, i.e. phones) show either the list or one server. Listens to `visibilitychange` and `window-hidden` to pause monitoring. |
| `store.ts` | zustand store: `servers`, `live[serverId]` (connection state, error, tier, latest metrics, disks, 90-point history arrays for charts), `selected`, `view`, `windowHidden`. `desiredMode()` is the **single place** that decides poll mode (it asks `alertsKeepAwake()` from the alert engine while the window is hidden). `connect()` connects, optionally saves the secret, then starts the monitor. `disconnect()` first disconnects every connected server routed through this one (`jumpVia`). `fail()` marks a server as errored. `syncModes()` pushes mode changes to Rust. |
| `api.ts` | One typed wrapper per Tauri command, plus the TS mirror of the Rust types (`ServerProfile`, `Auth`, `Metrics`, `MonitorEvent`, `TunnelSpec`, ...). `authFor()` picks key-file or password auth from a profile. |
| `icons.tsx` | Icon glyphs from the Nerd Font (now including `bell` and `cog`); `fileIcon()` picks an icon by file name. |
| `styles.css` | Shared CSS, dark theme variables on `:root`, phone layout, the 1500 px tab-label rule. Each feature folder has its own CSS file. |
| `components/TerminalView.tsx` | Creates an xterm.js terminal, opens a PTY via `terminal_open`, writes incoming bytes, sends keystrokes and resizes. Optional `initialInput` prop is typed into the shell once it opens (the Docker "Shell" tab uses it to run `docker exec -it <id> sh -c '... bash || sh'`). On touch screens shows a key bar (Ctrl, Esc, Tab, arrows, Home/End, PgUp/PgDn, `| ~ / -`). |
| `components/Dashboard.tsx` | Renders `Live`: CPU/memory gauges, history charts, per-core bars, network rates, filesystems table, tier badge. Network shows the busiest 4 interfaces plus one summed "containers & bridges" row (veth*, br-*, docker0, cni…); "Show all" expands it, "always" remembers that per viewer (localStorage). Its only own polling is the opt-in usage panel below. |
| `components/UsageBreakdown.tsx` | "Usage by program" panel in the CPU and Memory cards (sorted by that card's metric; group → container/service/program → process, top 8 per level + "N more"). `useProcUsage(serverId, enabled)` calls `procs_sample` every 3 s **only while a panel is open, the Dashboard is shown and the window isn't minimized**, and `procs_stop` as soon as that stops. Both cards share one hook, so one reader per server. Open/closed is remembered per viewer. |
| `components/FileManager.tsx` | Directory browser (path bar, parent, refresh, hidden-file toggle), upload/download with progress list (uses the Tauri dialog plugin for file pickers), mkdir/rename/delete, built-in text editor. |
| `components/Tunnels.tsx` | Add/start/stop/forget port forwards. Saved specs live in the server profile. Refreshes the running list every 2 s from `tunnel_list` (local only). "LAN" checkbox binds to `0.0.0.0`. |
| `components/Dialogs.tsx` | `ServerForm` (add/edit; login method Password / Private key file / SSH agent; "Connect through" jump-server picker that hides choices which would create a loop), `ConnectDialog` (password or passphrase; "Remember in the system keychain" checkbox shown only if the keychain works), `ImportDialog` (pick hosts from `~/.ssh/config`), `HostKeyDialog` (TOFU prompt with fingerprint). |
| `features/sysinfo/SystemView.tsx` | Overview cards (OS, kernel, CPU, memory, virtualisation, listening ports), interfaces, process table (sort/filter, SIGTERM/SIGKILL with confirmation, opt-in "auto 5s"), services table (click a unit for `systemctl status`). |
| `features/docker/*` | `DockerView` detects docker, then loads containers (the "disk used" chip and the Images tab run `docker system df` only when clicked, since it can be slow on big hosts) and has tabs Containers / Stats / Images / Compose / Volumes & networks. `ContainerDetail`: Logs (tail, follow, download), Inspect, Shell (a new PTY with `initialInput`). `Stats` = `docker stats --no-stream`, opt-in "auto 5s". `util.tsx` `useAutoRefresh()` never runs unless enabled, is ≥ 5 s and pauses while the window is hidden. Destructive actions ask first. |
| `features/logs/*` | `LogsView`: grouped `/var/log` sources, extra paths you add (kept in the webview's `localStorage` per server), journal units. `LogViewer`: tail N lines (≤ 5000 kept), text search/highlight (journal: also unit and priority filters), follow, download. |
| `features/cron/*` | `CronView`: your crontab (add/edit/duplicate/pause/delete/run now), read-only system jobs and run-parts folders, systemd timers; "next run" labels re-render every 30 s from the local clock (no server traffic). `JobForm`: schedule presets/custom expression with live `cron_preview`. Managed `# ops-alert` lines are shown read-only. |
| `features/alerts/*` | `engine.ts`: in-app rule evaluation on the existing metrics stream, OS notification via `@tauri-apps/plugin-notification`, `alertsKeepAwake()`. `alertsStore.ts`: settings, history, toasts, debounced save to `alerts.json`. `AlertsView`: per-server mode, rules, on-server install/update/test/uninstall, history. `AlertsSettings`: global default mode, channels (Slack, Telegram, webhook), default rules, cooldown, test notification. |

## Data flows

### Connecting

```
User clicks Connect (App.tsx startConnect)
 ├─ profile.jumpVia set and that server not connected?
 │     → remember this server, startConnect(jump server) first (recursively for chains);
 │       an effect continues with this server once the jump server is "connected"
 │       (gives up if the jump server ends in "error"; deleted jump server → error message)
 ├─ profile.useAgent?  → store.connect(s, {kind:"agent"})
 ├─ keychain available and secret saved? → store.connect(s, authFor(s, saved))
 │     └─ fails → ConnectDialog with "Saved credential did not work: ..."
 └─ otherwise → ConnectDialog asks for password / key passphrase
        └─ doConnect → store.connect(s, auth, remember ? {secret} : undefined)

store.connect
 → api.connect → invoke("ssh_connect", {serverId, opts:{host, port, user, auth}})
   → api.ts sends via = profile.jumpVia ?? null
   → lib.rs ssh_connect: known_hosts = <app data dir>/known_hosts;
       via given → look up that session ("the jump server is not connected" if absent)
     → SshSession::connect_via (session.rs)
        1. Transport (timeout 15 s): direct TCP, or a direct-tcpip channel opened
           on the jump session (failure → "jump: <jump> could not reach host:port")
           then SSH handshake over it
        2. check_server_key → hostkey::verify
             known & same     → continue
             unknown          → UiHostKeyPrompt emits "hostkey-prompt"
                                HostKeyDialog shows fingerprint; user answers
                                → hostkey_answer → saved to known_hosts (or rejected)
                                (no answer in 120 s = reject)
             known, different → Error::HostKeyChanged (hard stop)
        3. authenticate: password | key file (+passphrase) | agent
             agent: Linux/macOS via SSH_AUTH_SOCK; Windows via the OpenSSH agent
             pipe \\.\pipe\openssh-ssh-agent, then Pageant; at most 5 keys tried
     → session stored in Registry.sessions[serverId]
 → if "Remember" ticked: secret_set(serverId, secret) → OS keychain
 → monitor_start(serverId, desiredMode, Channel)  (see Monitoring)
```

If auth fails with a typed password, the dialog re-opens with the error.
Disconnecting a jump server (in the UI) first disconnects every connected server
routed through it. Each server in a chain gets its own host-key check, its own
credentials and its own monitor.

Secrets: one keychain entry per server (service `com.ops.workstation`, account
= server UUID). It holds the password, or the key passphrase when the profile
uses a key file. Removing a server deletes its keychain entry.

### Terminal bytes

```
TerminalView mounts
 → new xterm Terminal + Channel<OutMsg>
 → terminal_open(serverId, cols, rows, channel)
    → SshSession.open_terminal: new session channel, PTY "xterm-256color", shell
    → terminal.rs task: channel data → mpsc(256) → lib.rs task → Channel.send(Raw bytes)
 → JS onmessage: term.write(Uint8Array)          (exit → "[session ended, exit N]")

Keystroke:  xterm onData → terminal_write(id, string) → channel data → server
Resize:     ResizeObserver → fit addon → onResize → terminal_resize → window_change
Tab closed / server disconnected → component unmounts → terminal_close(id)
```

Each "shell N" tab is another channel on the **same** connection.

### Monitoring

Poll mode is decided only in `store.ts` `desiredMode()`:

| Situation | Mode | Interval |
|---|---|---|
| Window minimized / hidden, or Android app in background | `paused` | no traffic at all |
| Window minimized / hidden, but this server's alert mode is set **explicitly** to In app or Both | `background` | every 15 s, no disk sampling |
| This server selected **and** Dashboard view open | `foreground` | every 2 s, disks every 60 s |
| Connected but not on screen | `background` | every 15 s, no disk sampling |

The second row is a deliberate exception to "paused when minimized". In-app
alerts can only judge samples the app receives, so a server you asked to watch
keeps its normal background rate (the same 5 SFTP reads every 15 s, no
process) while the window is hidden. `alertsKeepAwake()` in
`src/features/alerts/engine.ts` decides it, and it only looks at the
**per-server** setting: servers that merely follow the global default ("In
app") still pause when minimized, and get no in-app alerts while minimized.
Servers set to Off or On server only are unaffected.

**Usage by program** (CPU/Memory cards) is separate from the poll mode and off by
default. It exists only while a panel is open on the visible Dashboard: then one
persistent `bash` on the server answers `procs_sample` every 3 s from `/proc`
(builtins, no new process per sample); closing the panel, leaving the
Dashboard, minimizing or disconnecting ends it (and an orphaned reader closes
itself after 30 s without requests).

"Hidden" combines the webview's `document.hidden` and the native
`window-hidden` event that `lib.rs` emits on resize/focus changes (the webview
signal alone is not reliable everywhere). Any mode change triggers an
immediate sample. Intervals are in `MonitorConfig::default()` in `monitor.rs`.

How a sample is taken (`monitor.rs`, `Source::probe` picks the tier at start):

| | Tier A `sftp` (normal) | Tier B `exec_loop` (no SFTP, or SFTP can't read `/proc`) |
|---|---|---|
| Server side | The shared long-lived `sftp-server` process | One `bash --noprofile --norc` started once, using builtins only (`read`, `mapfile`, `printf`); exits when the channel closes |
| Per sample | The 5 `TICK_FILES` stay open; per file seek(0) + read until EOF, each read one SFTP request (≈10 requests per sample, concurrent). Seeking a `/proc` handle to 0 makes the kernel regenerate it. | Client sends a newline; bash prints the 5 files (`mapfile`, not a `while read` loop, which seeks back per line and makes the kernel regenerate `/proc/stat` each time) separated by control characters (RS/GS) |
| Processes started per sample | 0 | 0 |
| Disks (foreground only, every 60 s) | `statvfs@openssh.com` for each mount from `/proc/mounts` (mount list refreshed every 10 min; only directories); falls back to `df` if the extension is missing | `df -P -B1` via exec (one process per 60 s) |

Then `metrics-core::Sampler` computes percentages and rates on the client and
the monitor sends `MonitorEvent::Metrics` over the Channel. `store.ts`
appends to 90-point histories (3 minutes at 2 s) used by the charts and the
sidebar. While paused the sampler resets, so the first sample after resuming
has no CPU % (a rate over a long pause would be misleading). Five consecutive
sample failures, or a closed connection, end the monitor with an `Error` event.

### File transfer

```
FileManager → Tauri dialog (save / open picker) → local path
 download: files_download(serverId, remote, local, Channel<Progress>)
           → refuses anything but a regular file (a link to /dev/zero, a FIFO)
           → ssh-core download: SFTP read 256 KiB chunks → "<local name>.ops-part"
             (created fresh, never through a symlink; removed on error)
             → rename to final name when complete
 upload:   files_upload(serverId, local, remoteDir, Channel<Progress>)
           → refuses if the remote name exists → create with O_EXCL (a planted
             symlink is never followed) → SFTP write 256 KiB chunks
 progress: callback throttled to ~10 msgs/s (src-tauri/src/files.rs) → progress bar
 edit:     files_read_text (regular file, ≤ 2 MiB, UTF-8) → {content, realPath}
           → editor → files_write_text(…, realPath): refused if the path now
             resolves elsewhere (e.g. swapped for a symlink while editing)
           → write "<file>.ops-<random>.tmp" (O_EXCL, mode 0600), copy permissions
             via the open handle, posix-rename over original
             (falls back to in-place rewrite if owner/group would change, the folder
              isn't writable, or posix-rename is unsupported; in place = open without
              truncate, check the handle is still the same file, write, set length);
             symlinks are followed
```

These rules matter when connected as root to a folder other users can write
to: nothing a less-privileged user plants or swaps can redirect a save,
upload or download onto another file.

All file operations use the same SFTP channel as Tier A monitoring.

### Port-forward tunnels

```
Tunnels.tsx "Add & start"
 → spec saved into the server profile (servers.json, via store.upsert)
 → tunnel_start(serverId, spec) → SshSession.forward_local
     bind TcpListener on bindHost:localPort (127.0.0.1, or 0.0.0.0 with "LAN"; 0 = auto)
     for each local connection: open direct-tcpip channel to remoteHost:remotePort
       (resolved *on the server*), then copy bytes both ways and count them
 → Registry.tunnels[id] = (serverId, Tunnel)
Stop / Disconnect → Tunnel dropped → listener and its connections closed
```

Saved tunnels are **not** started automatically on connect; you press Start.
A refused channel (target down, `AllowTcpForwarding no`) shows as "refused by
server".

### On-demand views and server load (System, Docker, Logs, Cron, Alerts)

These views follow the same low-overhead rule as monitoring: **nothing runs on
the server unless the view is open, and almost nothing runs on a timer**. Only
the selected view is mounted, so switching view or server stops everything the
old view was doing.

| View | When you open it | Afterwards | Timers |
|---|---|---|---|
| System | Inventory by SFTP reads (no process) + `ip addr` + `ps` + `systemctl list-units` (one exec each) | `systemctl status` when you click a unit; `kill` when you confirm | Process list "auto 5s": **off by default**; one `ps` per 5 s while ticked and the view is on screen |
| Docker | `docker version`, then `docker ps -a` (`docker system df` only on click) | One `docker` command per click/tab | Stats "auto 5s" (`docker stats --no-stream`): **off by default**, ≥ 5 s, paused while the window is hidden |
| Logs | `/var/log` listing over SFTP (no process) + one check for `journalctl` | Tail = SFTP ranged reads; journal view = one `journalctl` | File follow: fstat on the already-open SFTP handle every 1.5 s, **no process**. Journal / docker-log follow: **one** streaming process (`journalctl -f` / `docker logs -f`) only while "Follow" is on |
| Cron | One exec (`date` + `crontab -l`) + SFTP reads of system crontabs; `systemctl list-timers` | Save = see "Cron editing"; "Run now" runs the command | None (the 30 s re-render uses the local clock) |
| Alerts | One exec for the on-server status | Install / Update / Test / Uninstall on click | None from the app. In-app rules reuse the metrics stream (zero extra load). |

Things that keep running when you minimize the window: a log or container-log
follow you left on (it is tied to the view, not to the window state), any
shell terminal (including a Docker shell), and background sampling for servers
whose alert mode is explicitly In app / Both (see "Monitoring").

### Alerts

Each server has a mode: **Off**, **In app**, **On server** or **Both**. A server
with no explicit choice follows the global default, which is **In app** out of
the box. Rules: CPU %, memory %, swap %, load per core, disk % (per mount) and,
in app only, "server unreachable"; each has a threshold and a count of
consecutive samples (or cron runs) before it fires. A cooldown (default 10 min)
limits repeats.

```
In app (no extra server load)
 store.ts live[serverId] (metrics, disks, connection state)
  → engine.ts scan() (subscribed to the store)
     → step(): count over-threshold samples → "fired" / "recovered"
        → in-app toast + OS notification (tauri-plugin-notification)
        → history event → alertsStore → alerts_save (debounced) → alerts.json
```

* It only sees what the monitor already samples: CPU/memory/swap/load at 2 s or
  15 s, disks **only while that server's Dashboard is open** (disks are not
  sampled in background mode).
* It runs only while the app runs. While minimized it works only for servers
  whose mode is set explicitly to In app / Both (they keep 15 s polling).

```
On server (opt-in; WRITES TO THE SERVER)
 AlertsView "Install" / "Update"  (only on click)
  → alerts_server_install → ssh-core alerts_install
     SFTP: mkdir ~/.ops (700), ~/.ops/alert-state (700)
           write ~/.ops/alert.conf (600: thresholds, webhook URLs, bot tokens)
           write ~/.ops/alert.sh   (700: the script)
     exec: cur=$(crontab -l) — any failure other than "no crontab for <user>" aborts
           with the crontab untouched; back up cur to ~/.ops/crontab.bak.<ts> (600, newest 10);
           then (cur without '# ops-alert' lines; echo LINE) | crontab -
           LINE = */N * * * * $HOME/.ops/alert.sh >/dev/null 2>&1 # ops-alert   (N = 1, 5 or 15)
 cron on the server, every N minutes:
  alert.sh → /proc + df checks (1 s CPU sample) → state in ~/.ops/alert-state/
           → POST to Slack / Telegram / webhook with curl (or wget)
 AlertsView open → alerts_server_status (one exec): crontab line, script version,
           last run, last 50 events → merged into the local history
 "Uninstall" → removes the crontab line, alert.sh, alert.conf, alert-state/
```

* Nothing is installed unless you press Install. Switching a server's mode
  away from On server/Both, or removing the server from Ops, asks whether to
  uninstall it from the server too (if not connected, removal warns that the
  cron job and alert.conf stay behind). Uninstall uses the same safe crontab read.
* "Send test" runs the script once from stdin with the config inlined; it
  writes no files but does send a real message to each configured channel.
* Needs `crontab` on the server (install refuses and removes its files
  otherwise) and `curl` or `wget` to deliver messages. Works with `sh`, `dash`
  or busybox; Linux only (`/proc`).
* The Cron view shows the `# ops-alert` line as managed and never changes it.

### Cron editing

```
CronView change (add / edit / duplicate / pause / delete)
 → cron_save(serverId, base = the exact crontab text the view loaded, change)
    1. re-read `crontab -l`; if it differs from base → "Crontab changed on the
       server — reload" (optimistic concurrency: nothing is written)
    2. apply_change on the text: only the touched job's lines change; unknown
       lines and `# ops-alert` lines are kept byte for byte
    3. back up the old crontab to ~/.ops/crontab.bak.<unix-time> (0600, never
       through a symlink); keep the newest 10
    4. install with `crontab -` (stdin; cron validates and may refuse)
    5. re-read and return the new crontab
```

Ops keeps its metadata in the crontab itself: `# ops-name: <name>` above a job
names it; a paused job is commented out as `#ops-paused# <job line>`. The check
in step 1 and the write in step 4 are separate commands, so an edit made on the
server in between (seconds) would still be overwritten; the backup covers that.

## Where user data is stored

The app data directory is Tauri's `app_data_dir()` for identifier
`com.ops.workstation`:

| Platform | App data directory |
|---|---|
| Linux | `~/.local/share/com.ops.workstation/` |
| macOS | `~/Library/Application Support/com.ops.workstation/` |
| Windows | `%APPDATA%\com.ops.workstation\` |
| Android | The app's private internal storage |
| GUI test container (`dev/gui.sh`) | `.cache/gui-home/.local/share/com.ops.workstation/` in the repo |
| docker-compose container | `/home/app/.local/share/com.ops.workstation/` in volume `ops-data` |

| What | Where | Contents |
|---|---|---|
| `servers.json` | app data dir | Profiles: id, name, host, port, user, key file **path**, group, useAgent, jumpVia (id of another profile), saved tunnel specs. No secrets. |
| `known_hosts` | app data dir | Trusted host keys, OpenSSH format. Separate from `~/.ssh/known_hosts`, which is never modified. |
| Passwords / key passphrases | OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) | Only if "Remember" was ticked. Service `com.ops.workstation`, account = server id. Desktop only. |
| `alerts.json` | app data dir, mode 0600 on Unix | Alert settings: global default mode, **channel secrets (Slack webhook URL, Telegram bot token/chat id, webhook URL) in plain text**, default rules, cooldown; per-server mode/rules/interval and the hash of the last installed config; the newest 300 history events. Written to temp + rename. |
| Extra log paths | webview `localStorage` | Paths you added in the Logs view, per server. |

Files Ops creates **on a server** (only when you use the feature, in the SSH
login user's home):

| What | Created by | Contents / removal |
|---|---|---|
| `~/.ops/` (0700) | Cron save or alert install | Directory for the files below. |
| `~/.ops/crontab.bak.<unix-time>` (0600) | Every Cron view save (if a crontab existed) | The crontab before the change. Newest 10 kept; never removed otherwise. |
| `~/.ops/alert.sh` (0700) | Alerts "Install"/"Update" | The alert script. Removed by Uninstall. |
| `~/.ops/alert.conf` (0600) | Alerts "Install"/"Update" | Thresholds, server name, cooldown **and the channel URLs/tokens**. Removed by Uninstall. |
| `~/.ops/alert-state/` (0700) | Alerts install / each cron run | Per-rule counters, `last-run`, `events.log` (trimmed to 200 lines when it passes 300). Removed by Uninstall. |
| User crontab | Cron view saves; alert install/uninstall | Your jobs (plus `# ops-name:` / `#ops-paused#` markers) and one `# ops-alert` line while alerts are installed. |

Never stored by the app:

* Passwords or passphrases anywhere except the OS keychain (and only when asked).
* Private key contents (only the path to the key file is saved).
* Keys from the SSH agent (they never leave the agent).
* Terminal output/scrollback, metrics history (memory only, 90 points), file contents, log lines.
* Changes to `~/.ssh/config` or `~/.ssh/known_hosts` (config is only read, on Import).

## Where to change X

| I want to... | Change these |
|---|---|
| Add a Tauri command | 1) `#[tauri::command]` fn in `src-tauri/src/lib.rs` (or a module file, then `pub`); 2) add it to `generate_handler![...]` in `lib.rs`; 3) add a typed wrapper to `api` in `src/api.ts`. Put real logic in `ssh-core`, not in `src-tauri`. Commands that only call your own code need no capability change; Tauri plugin APIs do (`capabilities/default.json`). |
| Add a metric from an existing `/proc` file | Parser in `crates/metrics-core/src/parse.rs` → field in `Snapshot` / `Metrics` and maths in `Sampler::push` (`lib.rs`) → TS type `Metrics` in `src/api.ts` → display in `components/Dashboard.tsx` (and history in `store.ts` if charted). Add a unit test in metrics-core. |
| Read an additional `/proc` file each tick | Add it to `TICK_FILES` (array length is fixed at 5: update `Snapshot::parse`, `[String; 5]` in `monitor.rs` incl. `split_exec_sample` and the `try_join!`), **and** add it to `EXEC_LOOP_SCRIPT` so Tier B matches. Keep it a cheap in-memory file. |
| Change poll intervals | `MonitorConfig::default()` in `crates/ssh-core/src/monitor.rs`. Which mode applies: `desiredMode()` in `src/store.ts`. Chart length: `HISTORY` in `store.ts`. |
| Add a UI view (tab next to Files/Tunnels) | Add the name to `View` in `src/store.ts`, a button in the `<nav className="views">` in `src/App.tsx` (label in `<span className="vl">` so the 1500 px rule can hide it), a render line at the bottom of `<main>`, a folder in `src/features/<name>/` (component, `api.ts`, CSS), Rust in `crates/ssh-core/src/<name>.rs` + commands in `src-tauri/src/<name>.rs` (`mod` + `generate_handler!` in `lib.rs`). Only run server commands on open/click; any auto-refresh must be opt-in and ≥ 5 s (see `useAutoRefresh` in `features/docker/util.tsx`). If the view should count as "dashboard visible", update `desiredMode()`. |
| Change the System view (inventory, processes, services) | `crates/ssh-core/src/sysinfo.rs` (what is read/run, parsers) → `src-tauri/src/sysinfo.rs` → `src/features/sysinfo/`. Keep the inventory SFTP-only. |
| Change Docker features | `crates/ssh-core/src/docker.rs` (CLI command, parser, id validation, `ContainerAction`/`ComposeAction`) → `src-tauri/src/docker.rs` → `src/features/docker/`. Docker shell command: `ShellPanel` in `ContainerDetail.tsx`. |
| Change the log viewer | `crates/ssh-core/src/logs.rs` (`FOLLOW_INTERVAL`, `TAIL_CAP`, `MAX_LINES`, `DOWNLOAD_CAP`, `/var/log` grouping in `classify()`, `journal_command()`) → `src-tauri/src/logs.rs` → `src/features/logs/`. |
| Change cron parsing/editing | `crates/ssh-core/src/cron.rs` (`parse_schedule`, `describe`, `apply_change`, `KEEP_BACKUPS`, `RUN_TIMEOUT_SECS`, markers) → `src-tauri/src/cron.rs` → `src/features/cron/`. Keep the `# ops-alert` preservation (unit tests cover it). |
| Change in-app alert rules / defaults | Evaluation: `src/features/alerts/engine.ts`; rule list, labels and default thresholds: `RULE_META` and defaults in `src/features/alerts/api.ts`; what keeps polling while minimized: `alertsKeepAwake()` (engine.ts) + `desiredMode()` (store.ts). Settings file: `src-tauri/src/alerts.rs` (`Global::default()`, `HISTORY_MAX`). |
| Change the on-server alert script | `ALERT_SCRIPT` in `crates/ssh-core/src/alerts.rs`; **bump `SCRIPT_VERSION` and `OPS_ALERT_VERSION`** so the UI offers "Update". Config keys: `render_config()`; crontab line: `cron_line()`; allowed intervals: `validate()`. |
| Change notification behaviour / permissions | `notifyOs()` in `src/features/alerts/engine.ts`; plugin in `src-tauri/src/lib.rs` and `src-tauri/Cargo.toml` + `package.json` (keep both at the same version); permission `notification:default` in `src-tauri/capabilities/default.json`. |
| Add a field to server profiles | `ServerProfile` in `src-tauri/src/servers.rs` (use `#[serde(default)]` so old files still load) and in `src/api.ts`; edit form in `ServerForm` (`components/Dialogs.tsx`). |
| Change jump-host behaviour | Transport: `connect_via()` in `crates/ssh-core/src/session.rs`; command: `ssh_connect` in `src-tauri/src/lib.rs`; ordering: `startConnect()` + the `afterJump` effect in `src/App.tsx`; cascade on disconnect: `disconnect()` in `src/store.ts`; picker: `ServerForm`. |
| Add an auth method | `Auth` enum + `connect_via()` in `crates/ssh-core/src/session.rs`; TS `Auth` type and `authFor()` in `src/api.ts`; login-method select in `ServerForm`; decision logic in `startConnect()` in `src/App.tsx`. |
| Add a file-manager operation | Method on `SshSession` in `crates/ssh-core/src/files.rs` → command in `src-tauri/src/files.rs` (+ `generate_handler!`) → `api.ts` → `FileManager.tsx`. |
| Change user-visible error text | `crates/ssh-core/src/error.rs`. |
| Change host-key behaviour | `crates/ssh-core/src/hostkey.rs`; prompt UI is `HostKeyDialog` in `Dialogs.tsx`; bridge is `UiHostKeyPrompt` in `src-tauri/src/lib.rs`. |
| Change window size, app name, identifier, CSP, icons | `src-tauri/tauri.conf.json` (changing the identifier moves the app data dir and keychain service for existing users). |
| Change the version number | `version` in root `Cargo.toml` (`[workspace.package]`), `package.json` and `src-tauri/tauri.conf.json`. Tauri uses the `tauri.conf.json` one for installers and the Android versionCode. |
| Change Android settings | `src-tauri/gen/android/app/build.gradle.kts` (SDK levels), `AndroidManifest.xml` (permissions). |
| Change the build toolchain (Rust/Node versions, system libs) | `dev/toolchain/Dockerfile` (and `dev/android/Dockerfile`, `docker/Dockerfile`, `.github/workflows/release.yml` to keep them in step). |
