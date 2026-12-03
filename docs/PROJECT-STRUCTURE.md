# nanoTunnel: project structure

How the code is organised and how data moves through it. For building, testing
and releasing, see [RUNBOOK.md](RUNBOOK.md).

> **Naming:** the app is shown to users as **nanoTunnel** (`productName` and window
> title in `src-tauri/tauri.conf.json`, `index.html`, the sidebar brand in `App.tsx`).
> Internal identifiers use it too: bundle id `com.nanotunnel.app`, crate
> `nanotunnel-desktop` (lib `nanotunnel_desktop_lib`; the installed executable is
> `nanoTunnel` via `mainBinaryName` in tauri.conf.json), dev images `nanotunnel-*`.
> The old working name *ops* survives only as **legacy** that is still recognised:
> on first start the desktop app moves the old data dir (`com.ops.workstation`) and
> keychain entries to the new identifier (see "Where user data is stored"); Android
> got a new app id, so it installs as a new app. On servers, the legacy `~/.ops/`,
> `# ops-alert`, `# ops-name:` and `#ops-paused#` written by older versions are still
> parsed and migrated/cleaned up (see "nanoTunnel home" below).

## Overview

nanoTunnel is an SSH client with a server dashboard. It runs on Linux, Windows, macOS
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
nothing**. Monitoring installs nothing on the server (agentless). Each server gets
**one** SSH connection, and terminals, SFTP, metrics and tunnels are all
*channels* inside it. Metrics are read from `/proc` over the SFTP channel that
is already open, so a sample starts no process on the server. All maths is done
on the client.

The management views (System, Docker, Logs, Cron, Alerts) follow the same
rule: they run a command on the server only when you open the view or click
something, never on a timer unless you tick an "auto 5s" box (see "On-demand
views and server load" below). Some features **write to the server**, and only
when you ask: the Cron view edits your user crontab (backups in
`~/.nanotunnel/cron-backups/`), the opt-in "On server" alert mode installs a
small script plus a crontab line, and the opt-in persistent sessions
(`nt-keeper`) and styled shell are set up from the "nanoTunnel on <server>"
dialog. Everything nanoTunnel places on a server lives under `~/.nanotunnel`
(0700), so "Remove nanoTunnel from this server" takes all of it away again. If
none of these is used (the default), nothing is installed.

## Architecture

```
┌─────────────────────── nanoTunnel app (user's computer / phone) ────────────────────────────┐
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
│  │ files.rs, sysinfo.rs, docker.rs, logs.rs, cron.rs, alerts.rs, persist.rs, nthome.rs  │  │
│  │ (+ dialog and notification plugins).                                                 │  │
│  │ Registry maps server id → SshSession, terminal id → input, monitors, tunnels         │  │
│  └─────────────────────────────────────┬────────────────────────────────────────────────┘  │
│                                        │ Rust calls                                         │
│  ┌─────────────────────────────────────▼────────────────────────────────────────────────┐  │
│  │ ssh-core: SshSession (session.rs) + hostkey, terminal, monitor, files, tunnel,       │  │
│  │ sysinfo, docker, logs, cron, alerts, persist, procs, nthome, ssh_config.             │  │
│  │ metrics-core: /proc parsers + Sampler (rates computed here)                          │  │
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
│  ~/.nanotunnel (opt-in, 0700)         → nt-keeper daemons (one per persistent session),    │
│                                         styled-shell files, alert script, crontab backups; │
│                                         written over SFTP (exec fallback without SFTP)     │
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
| Plugin | A Tauri add-on with a Rust part (`.plugin(...)` in `lib.rs`) and an npm part. nanoTunnel uses `tauri-plugin-dialog` (file pickers, and the native yes/no dialog behind `src/ask.ts`) and `tauri-plugin-notification` 2.8.1 (OS notifications for alerts). |

## Directory tree

`target/`, `node_modules/`, `.cache/`, `dist/` are build output or caches and
are not shown (see the end of this section).

```
nanotunnel/
├── Cargo.toml                 Rust workspace: members metrics-core, ssh-core, nt-keeper, src-tauri; shared dep
│                              versions; [profile.keeper] (opt-level z, LTO, strip, panic=abort) for nt-keeper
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
│   ├── nt-keeper/             nanoTunnel's session keeper, runs ON SERVERS (static musl; dev/build-keeper.sh)
│   │   └── src/
│   │       ├── main.rs        CLI (attach/list/kill/version); its header documents the wire protocol
│   │       ├── proto.rs       Frames: [type u8][len u32 BE][payload], ≤ 1 MiB
│   │       ├── client.rs      attach / list / kill (the short-lived side)
│   │       ├── daemon.rs      Per-session daemon: PTY + shell, one poll() loop, clients on run/NAME.sock
│   │       ├── redraw.rs      vt100 model → redraw on attach (scrollback, screen, cursor, modes, title)
│   │       └── sys.rs         Thin libc wrappers (Linux only)
│   └── ssh-core/              All SSH logic (russh + russh-sftp). Usable without Tauri.
│       ├── build.rs           Embeds target/keeper/<arch>/nt-keeper (empty placeholder if not built)
│       ├── assets/nthome/     Files installed into ~/.nanotunnel: shell/start.sh, shell/zsh/{zshenv,zprofile,
│       │                      zshrc,zlogin}, shell/bash/bashrc, themes/*.omp.json (5), licenses/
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
│       │   ├── persist.rs     Persistent shells: nt-keeper → tmux → screen attach-or-create script, list, kill
│       │   ├── procs.rs       Dashboard "Usage by program": on-demand /proc reader (one persistent bash, builtins only), grouping
│       │   ├── docker.rs      Docker view: docker CLI over exec (containers, stats, logs, images, volumes, networks, compose)
│       │   ├── logs.rs        Logs view: /var/log discovery, tail and follow over SFTP; journalctl view/follow
│       │   ├── cron.rs        Cron view: crontab parser/scheduler, safe crontab edit with backups, run now, systemd timers
│       │   ├── alerts.rs      "On server" alerts: the alert.sh script, its config, install/uninstall/status/test
│       │   └── nthome.rs      ~/.nanotunnel: status, install/upgrade (client download + upload), shell config, remove
│       └── examples/          Command-line probes against a real server (see RUNBOOK)
│           ├── probe.rs        Runs the monitor N samples, counts processes started on the server
│           ├── files_probe.rs  End-to-end SFTP file-manager check
│           ├── tunnel_probe.rs End-to-end port-forward check
│           ├── agent_probe.rs  Log in via a running SSH agent, run whoami
│           ├── jump_probe.rs   Connect to a target through a jump host, run hostname on both
│           ├── hostkey_probe.rs Host keys: known key silent, key-type change refused, pinned type asked first
│           ├── sysinfo_probe.rs System view backend: inventory, interfaces, processes, services
│           ├── persist_probe.rs Persistent shells: survive close + disconnect, reattach, kill (tmux and screen;
│           │                    nt-keeper instead if ~/.nanotunnel/bin/nt-keeper exists on the server)
│           ├── procs_probe.rs   Usage-by-program reader: grouping, CPU deltas, constant process count
│           ├── docker_probe.rs  Docker view backend, read-only (never changes containers)
│           ├── logs_probe.rs    Log discovery, tail, follow, journal
│           ├── cron_probe.rs    Cron load/edit/backup/run; `--fake` adds a stand-in crontab for servers without cron
│           ├── alerts_probe.rs  On-server alerts: status, test, install, reinstall, uninstall
│           ├── keeper_probe.rs  nt-keeper end to end: detach/reattach, redraw, resize, alt-screen, kill, idle cost
│           └── nthome_probe.rs  ~/.nanotunnel install → styled PTY → persistent styled session → remove
│
├── src-tauri/                 The Tauri app crate (package "nanotunnel-desktop", lib "nanotunnel_desktop_lib")
│   ├── Cargo.toml             Deps: tauri 2, tauri-plugin-dialog, tauri-plugin-notification, ssh-core, serde_json, keyring 4 (desktop only)
│   ├── build.rs               tauri_build::build()
│   ├── tauri.conf.json        App name, identifier com.nanotunnel.app, window, CSP, bundle icons
│   ├── capabilities/
│   │   └── default.json       Window "main" may use core:default + dialog open/save/message + notification:default
│   │                          (+ webview zoom) only
│   ├── icons/                 App icons for every platform (generated)
│   ├── gen/android/           Generated Android Gradle project (committed; see below)
│   └── src/
│       ├── main.rs            Desktop entry point → nanotunnel_desktop_lib::run()
│       ├── lib.rs             AppState/Registry, host-key prompt bridge, connect/terminal/monitor/
│       │                      tunnel commands, window-hidden event, generate_handler! list
│       ├── servers.rs         servers.json load/save (ServerProfile)
│       ├── secrets.rs         OS keychain get/set/delete (stubs on Android/iOS)
│       ├── migrate.rs         First start after the rename: move com.ops.workstation folders to com.nanotunnel.app
│       ├── files.rs           File-manager + ~/.ssh/config import commands, throttled progress
│       ├── sysinfo.rs         sysinfo_* commands; decodes `ip -j addr` JSON
│       ├── persist.rs         persist_list / persist_kill
│       ├── procs.rs           procs_sample / procs_stop; one ProcWatch per server, closed after 30 s idle
│       ├── docker.rs          docker_* commands; registry of running `docker logs -f` streams
│       ├── logs.rs            logs_* commands; registry of running follow streams
│       ├── cron.rs            cron_* commands
│       ├── alerts.rs          alerts_* commands; alerts.json load/save (0600)
│       └── nthome.rs          nthome_* commands; download cache <app data>/cache/nthome
│
├── src/                       Frontend (React 18 + TypeScript)
│   ├── main.tsx               Waits ≤1.5 s for the bundled font, then renders <App/>
│   ├── App.tsx                Layout: sidebar server list, toolbar, view switch, connect logic, starts the alert engine
│   ├── store.ts               zustand store: servers, per-server live state, poll-mode decisions
│   ├── storage.ts             getItemMigrated(): read a localStorage key, moving a legacy ops.* key once
│   ├── api.ts                 Typed wrappers for the core Tauri commands + shared TS types
│   ├── ask.ts                 ask(): native yes/no dialog. Never use window.confirm/alert/prompt
│   ├── clipboard.ts           copyText()/pasteText() via tauri-plugin-clipboard-manager (navigator.clipboard only as fallback)
│   ├── icons.tsx              Nerd Font icon glyphs (<I n="..."/>), file-type icons
│   ├── styles.css             Shared styling (dark theme, layout, narrow/phone layout)
│   ├── assets/fonts/          JetBrains Mono Nerd Font (OFL licence), bundled for offline use
│   ├── components/
│   │   ├── TerminalView.tsx   One xterm.js terminal bound to one PTY channel; touch key bar
│   │   ├── Dashboard.tsx      Gauges, charts, per-core bars, network (compact/all), filesystems
│   │   ├── PersistentSessions.tsx "Sessions" menu (start/attach/end sessions, "Set up…") + reattach banner on connect
│   │   ├── UsageBreakdown.tsx "Usage by program" tree in the CPU/Memory cards + useProcUsage polling hook
│   │   ├── FileManager.tsx    SFTP browser, transfers with progress, built-in text editor
│   │   ├── Tunnels.tsx        Port-forward list/form, live counters
│   │   ├── ServerHome.tsx     "nanoTunnel on <server>" dialog: sessions setup, shell look, status, remove
│   │   └── Dialogs.tsx        Modal (exported), ServerForm, ConnectDialog, ImportDialog, HostKeyDialog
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
│   ├── build-keeper.sh        Build nt-keeper for x86_64/aarch64/armv7 → target/keeper/ (run before the app build)
│   ├── gui.sh                 Run the built app on a virtual display; click/type/screenshot
│   ├── test-installers.sh     Install .deb and AppImage in clean Ubuntu containers + screenshot
│   ├── sign-apk.sh            zipalign + sign the Android APK with the release keystore
│   ├── toolchain/Dockerfile   Image "nanotunnel-toolchain": Ubuntu 24.04, Rust 1.100.0, Node 22, Tauri libs, musl targets
│   ├── android/Dockerfile     Image "nanotunnel-android": nanotunnel-toolchain + JDK 17 + Android SDK/NDK
│   ├── sshd/                  Throwaway OpenSSH test servers (Dockerfile + run.sh)
│   └── linux-build/           Older build container that reuses the HOST's ~/.cargo (LEGACY, do not use)
│
├── docker/                    Optional: run the app in a container, viewed in a browser via noVNC
│   ├── Dockerfile             3-stage build: frontend → Rust release binary → runtime with Xvfb/noVNC
│   ├── entrypoint.sh          Starts Xvfb, openbox, x11vnc, websockify; restarts app if closed
│   └── openbox-rc.xml         Kiosk window settings
├── docker-compose.yml         Service "nanotunnel" (127.0.0.1:6080) + optional "sshd-test" (profile test)
│
├── .github/workflows/
│   └── release.yml            CI: builds Linux/Windows/macOS installers + Android APK on a v* tag
└── docs/                      This documentation
```

Not in git (ignored), but you will see them on disk:

| Path | What it is |
|---|---|
| `target/toolchain/` | Cargo output from `dev/run.sh` (debug/, release/, Android triples, `release/bundle/{deb,rpm,appimage}`) |
| `target/keeper/` | `{x86_64,aarch64,armv7}/nt-keeper` + `SHA256SUMS` from `dev/build-keeper.sh`. `crates/ssh-core/build.rs` embeds them into the app (override the folder with `NT_KEEPER_DIR`); if missing, the app builds but installing the keeper fails with "nt-keeper not built (run dev/build-keeper.sh)". |
| `target/gui-shots/`, `target/installer-tests/` | Screenshots from `dev/gui.sh` and `dev/test-installers.sh` |
| `target/nanoTunnel_android_universal.apk` | Signed APK from `dev/sign-apk.sh` |
| `target/linux-docker/`, `target/debug/` | Output of older build paths (safe to delete) |
| `.cache/cargo/`, `.cache/home/` | Cargo registry and the container's `$HOME` (npm cache, Gradle, etc.) |
| `.cache/gui-home/` | `$HOME` of the GUI test container: app data, `app.log` |
| `.cache/android-release.jks`, `.cache/android-ks-pass` | **Android signing key and its password. Back these up.** |
| `.cache/agent-test/` | Test SSH keys for agent-auth tests |
| `.cache/nthome-probe-cache/` | oh-my-posh / oh-my-zsh downloads of `nthome_probe` (the app uses `<app data>/cache/nthome`) |
| `node_modules/`, `dist/` | npm packages; built frontend (embedded into the Rust binary at build time) |
| `src-tauri/gen/schemas/` | Generated Tauri capability schemas |

About `src-tauri/gen/android/`: Tauri generated it with `tauri android init`.
It is a normal Gradle project; Tauri's Gradle plugin (`buildSrc/.../RustPlugin.kt`)
calls cargo to build the Rust library for each Android ABI. You normally don't
edit it. Settings worth knowing: `applicationId`/namespace `com.nanotunnel.app`,
`minSdk = 24` (Android 7.0), `compileSdk`/`targetSdk = 37`, permission
`INTERNET` only.

## Rust modules

### crates/metrics-core

| File | What it does |
|---|---|
| `lib.rs` | `TICK_FILES` = the five files read every sample: `/proc/uptime`, `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/net/dev`. `Snapshot::parse` turns their text into numbers. `Sampler::push(snapshot)` compares with the previous snapshot and returns `Metrics` (CPU %, per-core %, memory, load, per-interface rx/tx bytes/s, blocked processes). The time between samples is taken from the **server's** `/proc/uptime`, so network delay does not distort rates. Uptime going backwards (reboot) resets the baseline. The first sample has `cpu_percent: None`. `DiskUsage` is the disk row type. |
| `parse.rs` | One parser per file. `parse_net_dev` skips `lo`. `parse_mounts` returns real filesystems from `/proc/mounts`, deduplicated by device (bind mounts and btrfs subvolumes count once). |

### crates/nt-keeper

Runs **on servers**, not in the app: a minimal tmux/dtach replacement so
persistent sessions need nothing but this one file in `~/.nanotunnel/bin/`.
Static musl binaries (x86_64 551,000 B, aarch64 491,696 B, armv7 523,332 B),
built by `dev/build-keeper.sh`. Idle cost: about 600 KB RSS and 0 CPU per
session (`poll()` without timers, one housekeeping wake-up every 10 min).

| File | What it does |
|---|---|
| `main.rs` | CLI: `attach NAME [--cols N --rows N] [-- CMD...]` (connect to `$NT_HOME/run/NAME.sock`; if nobody listens, bind it, which is the lock, then double-fork + setsid a daemon that runs CMD, default the login shell, with `TERM=xterm-256color`, `COLORTERM=truecolor`, `NT_SESSION=NAME`), `list` (JSON array of `{name, pid, clients, created, activity, cmd}`), `kill NAME` (SIGHUP+SIGTERM, SIGKILL after 2 s), `version`. Names `[A-Za-z0-9_-]{1,48}`. `$NT_HOME` defaults to `$HOME/.nanotunnel`; nothing is written outside it (`run/` sockets 0600, `log/keeper.log` truncated past 256 KB). **The header comment is the wire-protocol reference.** |
| `proto.rs` | Frames `[type u8][len u32 BE][payload]`, payload ≤ 1 MiB. Client → daemon: `H` hello (cols, rows), `D` keyboard data, `W` window size, `X` detach, `Q` query (→ one `I` INFO JSON), `K` kill. Daemon → client: `O` output, `E` exit status, `I` info. |
| `client.rs` | The short-lived side: `attach` relays the local terminal to the socket, `list`, `kill`. |
| `daemon.rs` | One daemon per session: owns the PTY and the shell, feeds a vt100 model, serves any number of clients (same output to all; the latest attaching/resizing client sets the size). Every connection's peer uid (`SO_PEERCRED`) must equal its own. A stuck client is throttled, then dropped. Exits when the shell exits and removes its socket. |
| `redraw.rs` | What a freshly attached client gets: reset, up to 1000 lines of scrollback, the exact screen, cursor, SGR, input modes, title. Alt-screen apps (vi, top) also get a SIGWINCH so they repaint. |
| `sys.rs` | Thin libc wrappers (PTY, unix sockets, signals); Linux only. |

Limitations: while an alt-screen app runs, the primary screen underneath can't be
replayed; no reflow when the width changes; the session's environment is the one
of the first attach. Tests: `dev/run.sh cargo test -p nt-keeper` (8).

### crates/ssh-core

| File | What it does |
|---|---|
| `lib.rs` | Declares modules and re-exports the public API (`SshSession`, `ConnectOptions`, `Auth`, `spawn_monitor`, `PollMode`, `Tier`, ...). |
| `../build.rs` | Copies `target/keeper/<arch>/nt-keeper` (or `$NT_KEEPER_DIR/<arch>/nt-keeper`) into `OUT_DIR` for `nthome.rs` to embed; a missing file becomes an empty placeholder, so the crate still builds and installing the keeper fails at run time with "nt-keeper not built (run dev/build-keeper.sh)". |
| `error.rs` | `Error` enum. Its `Display` texts are what the user sees (commands convert errors with `to_string()`). Includes `HostKeyChanged`, `HostKeyRejected`, `AuthFailed`, `Agent`, `Jump`, `Timeout`, `TooLarge`, `NotText`, `Exists`, `InvalidName`. Also collapses OpenSSH's doubled SFTP messages ("Permission denied: Permission denied"). |
| `session.rs` | `SshSession` = one authenticated connection (cheap to clone, `Arc` inside). `connect_via(opts, known_hosts, prompt, via)` connects directly, or, when `via` is a jump session, opens a `direct-tcpip` channel on it and runs SSH over that stream (`russh::client::connect_stream`); the target session keeps a clone of the jump session alive. `connect()` is `connect_via(..., None)`. Both set keepalive 45 s (max 3 missed), TCP nodelay, connect timeout 15 s, then authenticates. `Auth` variants: `Password`, `KeyFile` (path, `~` expanded, optional passphrase), `KeyPem` (key text; not used by the UI yet), `Agent`. Agent auth: `SSH_AUTH_SOCK` on Unix; on Windows the OpenSSH agent pipe, then Pageant; tries at most 5 agent keys (servers usually allow ~6 attempts total). Channel openers: `sftp()` (opened once, lazily, shared), `open_terminal()`, `open_exec()`, `open_direct_tcpip()`, `exec_capture()` (on-demand only, never on a timer). `user_names()` reads `/etc/passwd` once via SFTP to show owner names. |
| `hostkey.rs` | `verify()` checks the server key against the app's own `known_hosts` (OpenSSH format): match → accept; unknown → ask via the `HostKeyPrompt` trait and save if accepted; different → `Error::HostKeyChanged` (never auto-accepted); only a key of *another type* known → `Error::HostKeyTypeChanged` (also a hard error: russh reports this case as "unknown", which is what a downgrade attack looks like). `preferred_for()` orders the client's host-key algorithms so the pinned types are asked for first (as OpenSSH does), so a server with several key types presents the trusted one. `AcceptNew` is a prompt that always says yes, used only by the examples. Host certificates are pinned by their key (no CA trust yet). |
| `terminal.rs` | Wraps a PTY channel. A background task reads channel data into a bounded queue (256 messages, so a slow UI slows the SSH window instead of eating memory) and sends `TerminalEvent::Output` / `Exit`. `TerminalInput` writes keystrokes, resizes (`window_change`), closes. |
| `monitor.rs` | The low-overhead poller; see "Monitoring" below. `spawn_monitor()` returns a `MonitorHandle`; `set_mode()` changes poll mode; dropping the handle stops it. Sends `MonitorEvent`: `Started{tier}`, `Metrics`, `Disks`, `Error`, `Stopped`. |
| `files.rs` | File-manager methods on `SshSession` (all over the shared SFTP channel): `list_dir` (dirs first, case-insensitive), `is_dir`, `mkdir`, `rename`, `remove` (file, symlink or **empty** dir only; no recursive delete by design), `open_text` (regular files only, ≤ 2 MiB, UTF-8 only; returns `TextFile { content, real_path }`), `save_text(path, content, opened_as)` (refuses if `path` no longer resolves to `opened_as`; atomic temp-file + rename, falls back to in-place write if ownership would change; see "File transfer" for the symlink-safety rules), `read_text`/`write_text` (same without the path check), `download`/`upload` (256 KiB chunks, progress callback; regular files only; upload refuses to overwrite and creates with O_EXCL). |
| `tunnel.rs` | `forward_local(TunnelSpec)`: listens on a local TCP port (default bind `127.0.0.1`, port 0 = pick free port) and carries each accepted connection over a new `direct-tcpip` channel. Counts active/total/failed connections and bytes in/out. Dropping the `Tunnel` stops it. |
| `ssh_config.rs` | Parses `~/.ssh/config`: `Host` blocks with `HostName`, `User`, `Port`, `IdentityFile`, defaults from `Host *` and the global section; wildcard patterns and `Match` blocks are skipped. Read-only. |
| `persist.rs` | Persistent shells. `attach_command_ex(name, cols, rows, styled)` builds ONE `sh -c` script run as the PTY exec, trying in order: **nt-keeper** if `~/.nanotunnel/bin/nt-keeper` exists (`exec nt-keeper attach NAME --cols --rows`), else tmux (create detached if missing, `mouse on` for that session only, `exec tmux attach-session -t =NAME`), else GNU screen (exact-name match via `screen -ls`, reattach or create), else a clear "needs tmux or screen" message and exit 127. With `styled`, a **new** session runs `~/.nanotunnel/shell/start.sh` (if present); existing sessions keep their shell. `list()` is one exec (tool `nanotunnel` / `tmux` / `screen` + sessions with attached clients/windows/created/activity); `kill()` ends one; both prefer the keeper. Names: `[A-Za-z0-9_-]` (the UI forbids dots: tmux and nt-keeper turn them into `_`). Closing the PTY channel detaches the client; the session keeps running. |
| `procs.rs` | Dashboard "Usage by program". `ProcWatch::start()` opens **one** persistent `bash --noprofile --norc` exec (plus a one-time `getconf PAGESIZE`) that blocks on stdin and, per request, dumps the aggregate `cpu` line of `/proc/stat` and every `/proc/<pid>/stat` + one cgroup line with builtins only (0 processes per sample, about 3 ms on a small host). `sample()` computes CPU % per process as a share of the whole machine (Δ utime+stime / Δ total jiffies, same as the gauge; the first sample after a start has `cpu_ready: false`), memory as RSS, and groups into Containers (per container; names from `docker ps` at most once per 60 s, only for unseen ids) / Services (per systemd unit) / User sessions / Other (per program) / Kernel threads (totals only). Closes its channel explicitly on drop (russh doesn't). |
| `sysinfo.rs` | System view. `sysinfo_inventory()`: OS (`/etc/os-release`), kernel, hostname, uptime, CPU, memory and listening sockets (`/proc/net/{tcp,tcp6,udp,udp6}`), **all by SFTP reads** (one `uname -m` only if the architecture can't be inferred). One exec each, on demand: `sysinfo_interfaces()` (`ip -j addr`, else `ip -o addr`, else `hostname -I`; the JSON is decoded in `src-tauri/src/sysinfo.rs`), `sysinfo_processes()` (GNU `ps -eo ... --sort=-pcpu`, busybox fallback; hides its own probe), `sysinfo_kill(pid, force)` (`kill -TERM` / `-KILL`, pid validated as a number), `sysinfo_services()` (`systemctl list-units --type=service --all`), `sysinfo_service_status(unit)` (`systemctl status -n 30`). Services are shown, not started/stopped. |
| `docker.rs` | Docker view. Agentless: every operation is one `docker` CLI command over exec (`docker version`, `ps -a`, `stats --no-stream`, `inspect`, `logs`, `images`, `rmi`, `image prune -f`, `system df`, `volume ls`, `network ls`, `compose -p ... up -d/down/restart/pull`), output parsed from `--format '{{json .}}'`. Container actions: start, stop, restart, pause, unpause, remove (`rm` without `-f`, so a running container is refused). Container ids/names are validated before use. `docker_follow_logs()` runs ONE `docker logs -f --tail 0` while the user follows. `DockerError` turns "permission denied ... docker.sock" into a hint (add the user to the `docker` group). Needs `serde_json` (now a dependency of ssh-core). |
| `logs.rs` | Logs view. `logs_discover()` lists `/var/log` two levels deep over SFTP (groups, rotated/compressed files) and checks once for `journalctl`. `log_tail()` reads backwards in chunks (≤ 8 MiB, ≤ 5000 lines, lines cut at 64 KiB). `log_follow()` opens the file once and fstat's the **open SFTP handle** every 1.5 s (no process); every 4th poll it also stats the path to detect rotation; truncation is seen on the handle. More than 4 MiB appearing between polls skips to the last 1 MiB. `journal_view()` = one `journalctl -n N` exec; `journal_follow()` = ONE `journalctl -f` while following. `log_download()` copies at most the last 50 MiB (compressed files whole or refused). `friendly_error()` adds the "add the user to adm/systemd-journal" hint. |
| `cron.rs` | Cron view. Pure parts (unit-tested): schedule parser, `next_runs`, human `describe`, `parse_crontab` (keeps unknown lines verbatim; `# nanotunnel-name:` above a job names it, `#nanotunnel-paused# ` prefix pauses it (the legacy `# ops-name:` / `#ops-paused# ` are still parsed), lines ending `# nanotunnel-alert` or the legacy `# ops-alert` are marked *managed* and never changed), `apply_change` (add/update/delete/duplicate/pause). Remote: `cron_load()` = one exec (`date` + `crontab -l`) plus SFTP reads of `/etc/crontab`, `/etc/cron.d/*`, `/etc/cron.{hourly,daily,weekly,monthly}`. `cron_save(base, change)` (see "Cron editing"). `cron_run()` runs a job's command now (`sh -c` in `$HOME`, crontab env vars, 300 s limit via `timeout` if present, output capped at 1 MiB). `cron_timers()` = `systemctl list-timers --all`. |
| `alerts.rs` | "On server" alerts. `ALERT_SCRIPT` (POSIX `sh` + `awk`, version `SCRIPT_VERSION`) checks CPU (1 s sample), memory, swap, load per core and `df` usage, keeps per-rule counters/cooldown in `~/.nanotunnel/alerts/alert-state/`, and posts to Slack / Telegram / a generic webhook with `curl` (URL and body via `-K -` on stdin, so tokens don't show in `ps`) or `wget`. `validate()` + `render_config()` build `alert.conf` (shell-quoted). `alerts_install()` writes the files by SFTP (`put_private`: refuses symlinks, creates with O_EXCL and the final mode) then one exec that replaces the alerts crontab line (`cron_line()`, marker `CRON_MARKER` = `# nanotunnel-alert`; `CRON_MARKER_RE` also matches the legacy `# ops-alert`) and migrates a legacy `~/.ops` install (`MIGRATE_LEGACY`). `alerts_uninstall()`, `alerts_status()` (one exec each; both understand the legacy install, which status reports as outdated) and `alerts_test()` (runs the script from stdin with the config inlined; writes nothing). |
| `nthome.rs` | "nanoTunnel home" (`~/.nanotunnel`). Pinned downloads (`Asset`: URL, SHA-256, size): oh-my-posh `POSH_VERSION` v33.4.1 (`posh-linux-amd64/arm64/arm`, ~14 MB each) and oh-my-zsh `OMZ_COMMIT` (codeload tarball, ~3.5 MB). `fetch()` downloads into the **client's** cache dir with reqwest + rustls (bundled webpki roots, no OpenSSL) and verifies size + hash. Embeds the five themes, the shell files from `assets/nthome/` and the nt-keeper binaries (`include_bytes!` of `build.rs` output). `status()` = one exec (`STATUS_SCRIPT`: `uname -sm`, manifest, which parts exist, `du -sk`, keeper sessions). `install(components ["keeper","shell"], config?)` compares the manifest's component versions and uploads only what changed (oh-my-posh gzipped, ~9 MB total), then one exec unpacks/verifies (`finish_script`) and the manifest is written last. Transport `Remote::Sftp` (temp name `*.nt-part` + rename) or `Remote::Exec` for servers without SFTP (data on stdin into `cat`, small files as one `sh -s` heredoc batch); detecting no-SFTP takes ~10 s (russh-sftp init timeout). `configure()` rewrites `shell/config` only. `remove()` = two execs (`list` keeper sessions; then `remove_script`: kill them, drop the alerts cron line with either marker using the safe crontab read, `rm -rf ~/.nanotunnel`, delete our files from a legacy `~/.ops` and `rmdir` it if empty). `styled_shell_command()` = PTY command for a styled tab without persistence. |

### src-tauri/src

| File | What it does |
|---|---|
| `main.rs` | Desktop entry point; hides the console window on Windows release builds. |
| `lib.rs` | `run()` builds the Tauri app: dialog and notification plugins, `AppState` (a `Registry` behind a mutex: sessions by server id, terminal inputs by id, monitors by server id, tunnels by id), the host-key prompt bridge (`UiHostKeyPrompt`), a window-event hook that emits `window-hidden` on resize/focus changes, and the command list. Also holds the connect, terminal, monitor and tunnel commands. |
| `servers.rs` | `ServerProfile` (id, name, host, port, user, keyPath, group, useAgent, jumpVia, tunnels, styledShell) and load/save of `servers.json` (write to temp + rename). |
| `secrets.rs` | Keychain access via the `keyring` crate, service name `com.nanotunnel.app`, account = server id (entries saved under the legacy service `com.ops.workstation` are carried over on first start). On Android/iOS the functions are stubs: `available()` is false, `set` errors. Calls run on a blocking thread. |
| `files.rs` | File-manager commands (thin wrappers over `ssh-core::files`) and `ssh_config_import`. Progress is throttled to about 10 messages/s. |
| `persist.rs` | `persist_list` / `persist_kill` over `ssh-core::persist`. `terminal_open` (lib.rs) takes an optional `persist` session name and `styled` flag. |
| `nthome.rs` | `nthome_*` commands over `ssh-core::nthome`. `nthome_install` downloads into `<app data>/cache/nthome` and throttles `InstallProgress` to ~10 messages/s (every step change still goes through). Strips the "io: " prefix from errors. |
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
| | `terminal_open(…, persist?, styled?)` with `styled` | lib.rs | Runs `~/.nanotunnel/shell/start.sh` instead of the plain login shell (falls back to the login shell with a note if it is missing). With `persist`, only a **new** session gets the styled shell. |
| Monitoring | `monitor_start(serverId, mode, onEvent: Channel)` | lib.rs | Replaces any existing monitor for that server. |
| | `monitor_mode(serverId, mode)` | lib.rs | `foreground` / `background` / `paused`. |
| | `monitor_stop(serverId)` | lib.rs | |
| Profiles | `servers_load()`, `servers_save(servers)` | servers.rs | Whole list is saved each time. |
| Secrets | `secrets_available()`, `secret_get(serverId)`, `secret_set(serverId, secret)`, `secret_delete(serverId)` | secrets.rs | |
| Files | `files_list(serverId, path)`, `files_is_dir`, `files_mkdir(serverId, dir, name)`, `files_rename(serverId, path, newName)`, `files_remove`, `files_read_text` → `{content, realPath}`, `files_write_text(serverId, path, content, realPath?)` | files.rs | |
| | `files_download(serverId, remote, local, onProgress)`, `files_upload(serverId, local, remoteDir, onProgress)` | files.rs | Progress `{done, total}`. |
| Import | `ssh_config_import()` | files.rs | Reads `~/.ssh/config` on the user's machine. |
| Tunnels | `tunnel_start(serverId, spec)`, `tunnel_stop(id)`, `tunnel_list(serverId)` | lib.rs | `tunnel_list` is local bookkeeping only (no server traffic). |
| Terminal | `terminal_open(serverId, cols, rows, onOutput, persist?, styled?)` with `persist` | lib.rs | Same PTY, but runs the nt-keeper → tmux → screen attach-or-create script: one channel, no extra exec. |
| | `persist_list(serverId)` | persist.rs | One exec, on demand (menu open, refresh, or once on connect if this server used persistent shells before). `tool` is `nanotunnel` when the keeper is installed. |
| | `persist_kill(serverId, name)` | persist.rs | **Changes the server**: ends that session and everything in it. UI asks first. |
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
| | `alerts_server_install(serverId, config)`, `alerts_server_uninstall(serverId)` | alerts.rs | **Write to the server**: `~/.nanotunnel/alerts/alert.sh`, `alert.conf`, `alert-state/` and a crontab line (see "Alerts"). |
| | `alerts_server_test(serverId, config)` | alerts.rs | Runs the script once from stdin with `--test`; **sends a real message** to every configured channel; writes no files. |
| nanoTunnel home | `nthome_status(serverId)` → `NtHomeStatus` | nthome.rs | One exec. `{installed, version, up_to_date, os, arch, supported, keeper, shell, size_kb, sessions, config}`. |
| | `nthome_install(serverId, components, config?, onProgress: Channel<InstallProgress>)` → `NtHomeStatus` | nthome.rs | **Writes to the server**. `components` ⊆ `["keeper","shell"]`; progress `{step, done, total}`. Downloads on the client first (nothing touches the server if a download fails), then uploads only changed parts. See "nanoTunnel home". |
| | `nthome_configure(serverId, config)` | nthome.rs | **Writes to the server**: `~/.nanotunnel/shell/config` only (refused if the styled shell isn't installed). |
| | `nthome_remove(serverId)` | nthome.rs | **Changes the server**: two execs; ends keeper sessions, removes the alerts cron line (both markers), deletes `~/.nanotunnel` and the legacy `~/.ops` files. UI asks first. |
| | `nthome_themes()` | nthome.rs | Bundled theme names, default first. No server traffic. |

Events from Rust to the UI: `hostkey-prompt` (payload `{id, info}`) and
`window-hidden` (bool).

The newer features have their own invoke wrappers in `src/features/<name>/api.ts`
instead of `src/api.ts`. In total `generate_handler!` lists 42 commands for
them (6 `sysinfo_`, 16 `docker_`, 9 `logs_`, 5 `cron_`, 6 `alerts_`).

## Frontend files

| File | What it does |
|---|---|
| `main.tsx` | Waits up to 1.5 s for the bundled "nanoTunnel Mono" font (xterm measures cell size once), then renders `<App/>`. |
| `App.tsx` | Whole-window layout. Sidebar: server list with live CPU/memory mini-bars, Add button, an icon-only Import button and a bell button that opens the global alert settings. Toolbar: Terminal / Dashboard / System / Docker / Logs / Cron / Files / Tunnels / Alerts view tabs, Edit, Remove, Connect/Disconnect. Below 1500 px window width only the active tab shows its label (the others are icon + tooltip; at ≤ 700 px all labels are hidden). Only the selected view is mounted (except terminals), so leaving a view stops its auto-refresh and follow streams. Starts the in-app alert engine once and renders `AlertToasts`. `startConnect()` holds the connect decision logic (jump server first if needed → agent → saved secret → ask). Keeps every connected server's terminal tabs mounted so switching servers never kills a shell. Narrow screens (≤ 700 px, i.e. phones) show either the list or one server. Listens to `visibilitychange` and `window-hidden` to pause monitoring. |
| `store.ts` | zustand store: `servers`, `live[serverId]` (connection state, error, tier, latest metrics, disks, 90-point history arrays for charts), `selected`, `view`, `windowHidden`. `desiredMode()` is the **single place** that decides poll mode (it asks `alertsKeepAwake()` from the alert engine while the window is hidden). `connect()` connects, optionally saves the secret, then starts the monitor. `disconnect()` first disconnects every connected server routed through this one (`jumpVia`). `fail()` marks a server as errored. `syncModes()` pushes mode changes to Rust. |
| `api.ts` | One typed wrapper per Tauri command, plus the TS mirror of the Rust types (`ServerProfile` incl. `styledShell`, `Auth`, `Metrics`, `MonitorEvent`, `TunnelSpec`, `NtHomeStatus`, `ShellConfig`, `InstallProgress`, ...). `authFor()` picks key-file or password auth from a profile. |
| `ask.ts` | `ask(message, {title, ok, danger})` → `Promise<boolean>`: a native yes/no dialog via `@tauri-apps/plugin-dialog` `confirm` (capability `dialog:allow-message`). **Rule: never use `window.confirm` / `alert` / `prompt`.** In the Tauri webview they are not real dialogs (WebKitGTK answered "yes" without showing anything, so every "are you sure?" was skipped on Linux; WKWebView answers "no"). All confirmations go through `ask()`. Known gap: `FileManager.tsx` still uses `prompt()` for New folder and Rename, and `App.tsx` uses `alert()` for an import error. |
| `clipboard.ts` | `copyText`, `pasteText` through `@tauri-apps/plugin-clipboard-manager` (capabilities `clipboard-manager:allow-read-text` / `allow-write-text`); WebKitGTK's `navigator.clipboard` refuses reads, so it is only the fallback. Used by the terminal and the Docker/Logs "copy" buttons. |
| `icons.tsx` | Icon glyphs from the Nerd Font (now including `bell`, `cog`, `brush` and `home`); `fileIcon()` picks an icon by file name. |
| `styles.css` | Shared CSS, dark theme variables on `:root`, phone layout, the 1500 px tab-label rule. Each feature folder has its own CSS file. |
| `components/TerminalView.tsx` | Creates an xterm.js terminal, opens a PTY via `terminal_open`, writes incoming bytes, sends keystrokes and resizes. `styled` prop opens the styled shell (`App.tsx` `TerminalTabs` sets it per tab from the profile's `styledShell` when the tab opens, changing the look later restarts open plain tabs after asking, see ServerHome.tsx). The tab bar (App.tsx `.tab-strip` + `.tab-tools`): tabs shrink to 104 px, then scroll sideways (mouse wheel works); +, Sessions, Look and zoom always stay visible). Optional `initialInput` prop is typed into the shell once it opens (the Docker "Shell" tab uses it to run `docker exec -it <id> sh -c '... bash || sh'`). On touch screens shows a key bar (Ctrl, Esc, Tab, arrows, Home/End, PgUp/PgDn, `| ~ / -`). Copy/paste: Ctrl+Shift+C / Ctrl+Shift+V (⌘C / ⌘V on macOS), plain Ctrl+C copies while text is selected (else it interrupts), Shift+Insert pastes, right-click menu (Copy, Paste, Select all, Clear scrollback), a Paste key on the phone key bar; pastes go through `term.paste` (bracketed paste). Plain Ctrl+V is left to the shell/vim. A refused channel (OpenSSH `MaxSessions`, default 10 per connection) prints an explanation. |
| `components/Dashboard.tsx` | Renders `Live`: CPU/memory gauges, history charts, per-core bars, network rates, filesystems table, tier badge. Network shows the busiest 4 interfaces plus one summed "containers & bridges" row (veth*, br-*, docker0, cni…); "Show all" expands it, "always" remembers that per viewer (localStorage). Its only own polling is the opt-in usage panel below. |
| `components/PersistentSessions.tsx` | `PersistMenu`: the tab-bar "Sessions" popover (start `nt-N`, attach/show, end; when no keeper/tmux/screen is available, "Set up…" opens `ServerHomeDialog`; on tmux/screen servers a "Use nanoTunnel's own keeper instead" link does the same). `PersistBanner`: on connect, if this viewer used persistent shells on the server before (localStorage `persist.used.<id>`), one `persist_list` and a "still running: … Reattach" banner for detached `nt-*` sessions. Persistent tabs (in `App.tsx` `TerminalTabs`) show a pin and the session name; their ✕ detaches. |
| `components/UsageBreakdown.tsx` | "Usage by program" panel in the CPU and Memory cards (sorted by that card's metric; group → container/service/program → process, top 8 per level + "N more"). `useProcUsage(serverId, enabled)` calls `procs_sample` every 3 s **only while a panel is open, the Dashboard is shown and the window isn't minimized**, and `procs_stop` as soon as that stops. Both cards share one hook, so one reader per server. Open/closed is remembered per viewer. |
| `components/FileManager.tsx` | Directory browser (path bar, parent, refresh, hidden-file toggle), upload/download with progress list (uses the Tauri dialog plugin for file pickers), mkdir/rename/delete, built-in text editor. |
| `components/Tunnels.tsx` | Add/start/stop/forget port forwards. Saved specs live in the server profile. Refreshes the running list every 2 s from `tunnel_list` (local only). "LAN" checkbox binds to `0.0.0.0`. |
| `components/ServerHome.tsx` | `ServerHomeDialog`, titled "nanoTunnel on <server>", opened from the terminal tab bar's **Look** button (focus "look") or Sessions → Set up… (focus "sessions"). Sections: Persistent sessions (install the keeper), Shell look (Default / Styled, theme, zsh/bash, "load my rc"; Apply installs the shell if needed, else `nthome_configure`, and saves `styledShell` in the profile), On the server (size, version, Update when not up to date, **Remove nanoTunnel from this server** after `ask()`). Shows install progress. Nothing is written without a click here. After a successful Apply (or Remove) it calls `onApplied(styled)`; `TerminalTabs` (App.tsx) then asks once and restarts the open plain tabs with the new look (new key ⇒ remount; the tab keeps its label). Persistent sessions are left running unchanged. |
| `components/Dialogs.tsx` | `Modal` (exported, reused by `ServerHome.tsx`), `ServerForm` (add/edit; login method Password / Private key file / SSH agent; "Connect through" jump-server picker that hides choices which would create a loop), `ConnectDialog` (password or passphrase; "Remember in the system keychain" checkbox shown only if the keychain works), `ImportDialog` (pick hosts from `~/.ssh/config`), `HostKeyDialog` (TOFU prompt with fingerprint). |
| `features/sysinfo/SystemView.tsx` | Overview cards (OS, kernel, CPU, memory, virtualisation, listening ports), interfaces, process table (sort/filter, SIGTERM/SIGKILL with confirmation, opt-in "auto 5s"), services table (click a unit for `systemctl status`). |
| `features/docker/*` | `DockerView` detects docker, then loads containers (the "disk used" chip and the Images tab run `docker system df` only when clicked, since it can be slow on big hosts) and has tabs Containers / Stats / Images / Compose / Volumes & networks. `ContainerDetail`: Logs (tail, follow, download), Inspect, Shell (a new PTY with `initialInput`). `Stats` = `docker stats --no-stream`, opt-in "auto 5s". `util.tsx` `useAutoRefresh()` never runs unless enabled, is ≥ 5 s and pauses while the window is hidden. Destructive actions ask first. |
| `features/logs/*` | `LogsView`: grouped `/var/log` sources, extra paths you add (kept in the webview's `localStorage` per server), journal units. `LogViewer`: tail N lines (≤ 5000 kept), text search/highlight (journal: also unit and priority filters), follow, download. |
| `features/cron/*` | `CronView`: your crontab (add/edit/duplicate/pause/delete/run now), read-only system jobs and run-parts folders, systemd timers; "next run" labels re-render every 30 s from the local clock (no server traffic). `JobForm`: schedule presets/custom expression with live `cron_preview`. Managed `# nanotunnel-alert` (and legacy `# ops-alert`) lines are shown read-only. |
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

Secrets: one keychain entry per server (service `com.nanotunnel.app`, account
= server UUID). It holds the password, or the key passphrase when the profile
uses a key file. Removing a server deletes its keychain entry.

### Terminal bytes

```
TerminalView mounts
 → new xterm Terminal + Channel<OutMsg>
 → terminal_open(serverId, cols, rows, channel)
    → SshSession.open_terminal_cmd: new session channel, PTY "xterm-256color", then
      the login shell, or (styled) start.sh, or (persist) the attach script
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
           → ssh-core download: SFTP read 256 KiB chunks → "<local name>.nanotunnel-part"
             (created fresh, never through a symlink; removed on error)
             → rename to final name when complete
 upload:   files_upload(serverId, local, remoteDir, Channel<Progress>)
           → refuses if the remote name exists → create with O_EXCL (a planted
             symlink is never followed) → SFTP write 256 KiB chunks
 progress: callback throttled to ~10 msgs/s (src-tauri/src/files.rs) → progress bar
 edit:     files_read_text (regular file, ≤ 2 MiB, UTF-8) → {content, realPath}
           → editor → files_write_text(…, realPath): refused if the path now
             resolves elsewhere (e.g. swapped for a symlink while editing)
           → write "<file>.nanotunnel-<random>.tmp" (O_EXCL, mode 0600), copy permissions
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
     SFTP: mkdir ~/.nanotunnel (700), ~/.nanotunnel/alerts (700), alerts/alert-state (700)
           write ~/.nanotunnel/alerts/alert.conf (600: thresholds, webhook URLs, bot tokens)
           write ~/.nanotunnel/alerts/alert.sh   (700: the script)
     exec: cur=$(crontab -l) — any failure other than "no crontab for <user>" aborts
           with the crontab untouched; back up cur to
           ~/.nanotunnel/cron-backups/crontab.bak.<unix-time> (600, newest 10);
           then (cur without lines matching '# (nanotunnel|ops)-alert$'; echo LINE) | crontab -
           LINE = */N * * * * $HOME/.nanotunnel/alerts/alert.sh >/dev/null 2>&1 # nanotunnel-alert
                  (N = 1, 5 or 15)
           migrate a legacy install: rm ~/.ops/alert.sh, alert.conf, alert-state/;
           move ~/.ops/crontab.bak.* to ~/.nanotunnel/cron-backups/; rmdir ~/.ops if empty
 cron on the server, every N minutes:
  alert.sh → /proc + df checks (1 s CPU sample) → state in ~/.nanotunnel/alerts/alert-state/
           → POST to Slack / Telegram / webhook with curl (or wget)
 AlertsView open → alerts_server_status (one exec): crontab line, script version,
           last run, last 50 events → merged into the local history
           (a legacy ~/.ops / '# ops-alert' install is reported as outdated → "Update")
 "Uninstall" → removes the crontab line (either marker), alert.sh, alert.conf,
           alert-state/ (current and legacy), backing up the crontab first
```

* Nothing is installed unless you press Install. Switching a server's mode
  away from On server/Both, or removing the server from nanoTunnel, asks whether to
  uninstall it from the server too (if not connected, removal warns that the
  cron job and alert.conf stay behind). Uninstall uses the same safe crontab read.
* "Send test" runs the script once from stdin with the config inlined; it
  writes no files but does send a real message to each configured channel.
* Needs `crontab` on the server (install refuses and removes its files
  otherwise) and `curl` or `wget` to deliver messages. Works with `sh`, `dash`
  or busybox; Linux only (`/proc`).
* The Cron view shows the `# nanotunnel-alert` (or legacy `# ops-alert`) line
  as managed and never changes it.
* "Remove nanoTunnel from this server" also removes the cron line and the files
  (see "nanoTunnel home").

### Cron editing

```
CronView change (add / edit / duplicate / pause / delete)
 → cron_save(serverId, base = the exact crontab text the view loaded, change)
    1. re-read `crontab -l`; if it differs from base → "Crontab changed on the
       server — reload" (optimistic concurrency: nothing is written)
    2. apply_change on the text: only the touched job's lines change; unknown
       lines and `# nanotunnel-alert` / `# ops-alert` lines are kept byte for byte
    3. back up the old crontab to ~/.nanotunnel/cron-backups/crontab.bak.<unix-time>
       (0600, never through a symlink; the folders are created 0700); keep the newest 10
    4. install with `crontab -` (stdin; cron validates and may refuse)
    5. re-read and return the new crontab
```

nanoTunnel keeps its metadata in the crontab itself: `# nanotunnel-name: <name>` above a job
names it; a paused job is commented out as `#nanotunnel-paused# <job line>` (the legacy
`# ops-name:` / `#ops-paused#` markers of older versions are still parsed). The check
in step 1 and the write in step 4 are separate commands, so an edit made on the
server in between (seconds) would still be overwritten; the backup covers that.

### nanoTunnel home (~/.nanotunnel): install / styled shell / persistent sessions / remove

Everything nanoTunnel ever places on a server lives in one owner-only folder,
so one click removes it all. Nothing is installed system-wide, nothing needs
root or a package manager, and the user's dotfiles are never modified.

```
~/.nanotunnel/                (0700; every sub-folder 0700, never a symlink)
  manifest.json               {"version", "components": {keeper, oh-my-posh, oh-my-zsh, shell}, "installed"}
  bin/nt-keeper bin/oh-my-posh                          (0755)
  shell/start.sh shell/config shell/zsh/.z* shell/bash/bashrc  [shell/zsh_history, shell/bash_history]
  themes/*.omp.json           night-owl (default), atomic, jandedobbeleer, paradox, powerlevel10k_rainbow
  oh-my-zsh/                  pinned commit, unpacked on the server
  cache/                      oh-my-posh/, oh-my-zsh/, zcompdump-*
  run/ log/                   nt-keeper sockets (0600) and keeper.log
  alerts/                     alert.sh (700), alert.conf (600), alert-state/
  cron-backups/               crontab.bak.<unix-time> (600, newest 10)
  licenses/                   oh-my-posh and oh-my-zsh licences
```

```
Install (ServerHomeDialog: "Set up persistent sessions" / Shell look "Apply" / "Update")
 → nthome_install(serverId, components ["keeper"|"shell"], config?, Channel<InstallProgress>)
    1. exec STATUS_SCRIPT: uname -sm (x86_64 / aarch64 / armv7 Linux only), manifest,
       which parts exist → compare component versions → only changed parts are sent
    2. CLIENT side (nothing touches the server yet; the server needs no internet):
       oh-my-posh v33.4.1 posh-linux-<arch> (~14 MB) and the oh-my-zsh codeload tarball
       (~3.5 MB) → <app data>/cache/nthome via reqwest + rustls, size + SHA-256 pinned
       in nthome.rs; oh-my-posh gzipped for upload (~9 MB uploaded in total)
    3. prepare ~/.nanotunnel layout; upload nt-keeper (embedded in the app),
       oh-my-posh.gz, oh-my-zsh.tar.gz and the small shell files:
         SFTP: temp name *.nt-part (O_EXCL, final mode, size check) + rename
         no SFTP subsystem: exec with the data on stdin into `cat` (noclobber),
           small files as one `sh -s` here-document batch. Finding out that SFTP
           is missing takes ~10 s (russh-sftp init timeout).
    4. one exec (finish_script): gunzip + size/sha256sum check of oh-my-posh, untar
       oh-my-zsh, then status
    5. manifest.json written last (never claims something that isn't in place)
 → ~27 MB on the server with the styled shell
 nthome_configure(config): rewrites shell/config only (STYLE, PREFER, THEME, INCLUDE_USER_RC)

Styled shell (opt-in per server profile: styledShell in servers.json)
 new tab → terminal_open(…, styled=true) → PTY runs sh ~/.nanotunnel/shell/start.sh
   start.sh reads shell/config (never sourced) → STYLE=styled:
     export NANOTUNNEL_SHELL=styled, OMP_CACHE_DIR=~/.nanotunnel/cache/oh-my-posh
     zsh present and PREFER=zsh → ZDOTDIR=~/.nanotunnel/shell/zsh, exec zsh -l
        .zshenv/.zprofile/.zshrc/.zlogin: with INCLUDE_USER_RC=1 (default) the user's own
        ~/.zshenv, .zprofile, .zshrc, .zlogin are sourced first; our oh-my-zsh loads only
        if theirs didn't; powerlevel10k / starship prompts are neutralised; then
        oh-my-posh init with the chosen theme
     else bash → bash --rcfile ~/.nanotunnel/shell/bash/bashrc -i
        (/etc/profile, first of ~/.bash_profile|.bash_login|.profile, ~/.bashrc, then oh-my-posh)
     neither, or STYLE=default → the normal login shell
   history: the user's ~/.zsh_history / ~/.bash_history if present, else inside shell/
   start.sh missing → the login shell, with a one-line note
 Open tabs keep the shell they started with; the setting applies to new tabs.

Persistent sessions (Sessions menu)
 terminal_open(…, persist=NAME, styled) → ONE sh -c attach script (persist.rs):
   ~/.nanotunnel/bin/nt-keeper exists → exec nt-keeper attach NAME --cols C --rows R
                                         [-- sh start.sh   for a new styled session]
   else tmux → else screen → else "needs tmux or screen" (exit 127)
 closing the tab / disconnecting only detaches; reattach redraws scrollback + screen
 persist_list / persist_kill prefer the keeper (tool "nanotunnel")

Remove ("Remove nanoTunnel from this server", after ask())
 → nthome_remove: exec 1: nt-keeper list
                  exec 2: kill those sessions; if the crontab has a '# nanotunnel-alert'
                          or '# ops-alert' line, rewrite it without them (same safe read
                          as Alerts); rm -rf ~/.nanotunnel; delete alert.sh, alert.conf,
                          alert-state/, crontab.bak.* from a legacy ~/.ops and rmdir it
                          if empty
```

## Where user data is stored

The app data directory is Tauri's `app_data_dir()` for identifier
`com.nanotunnel.app`:

| Platform | App data directory |
|---|---|
| Linux | `~/.local/share/com.nanotunnel.app/` |
| macOS | `~/Library/Application Support/com.nanotunnel.app/` |
| Windows | `%APPDATA%\com.nanotunnel.app\` |
| Android | The app's private internal storage |
| GUI test container (`dev/gui.sh`) | `.cache/gui-home/.local/share/com.nanotunnel.app/` in the repo |
| docker-compose container | `/home/app/.local/share/com.nanotunnel.app/` in volume `nanotunnel-data` |

Migration from the old identifier: builds before the rename used `com.ops.workstation`.
On first start (`src-tauri/src/migrate.rs`, run after `Builder::build()` and before
`App::run`, because the webview creates the new folders during setup) the desktop app
moves each legacy folder (`app_data_dir`, `app_local_data_dir`, `app_config_dir`;
sibling `com.ops.workstation`) to the new name if the new one is missing or empty:
rename, else copy to `<new>.migrating` and rename (the old folder is never deleted
on a failed copy). The keychain moves lazily: `secret_get` falls back to the legacy
service `com.ops.workstation`, re-saves under the new one and deletes the old entry.
localStorage keys `ops.*` move lazily to `nanotunnel.*` (`src/storage.ts`
`getItemMigrated`). On macOS, WKWebView keys localStorage by bundle id, so theme,
zoom and log filters reset once.
Android has no migration: the new app id `com.nanotunnel.app` installs as a separate
app (servers must be added again; uninstall the old build). The docker-compose volume
was renamed from `ops-data` to `nanotunnel-data`; copy the old volume's contents
over if you want to keep data from an older compose setup.

| What | Where | Contents |
|---|---|---|
| `servers.json` | app data dir | Profiles: id, name, host, port, user, key file **path**, group, useAgent, jumpVia (id of another profile), saved tunnel specs, styledShell (new tabs use the styled shell). No secrets. |
| `cache/nthome/` | app data dir | Verified downloads of oh-my-posh (per architecture, ~14 MB each) and the oh-my-zsh tarball, reused for every server. Safe to delete (downloaded again when needed). |
| `known_hosts` | app data dir | Trusted host keys, OpenSSH format. Separate from `~/.ssh/known_hosts`, which is never modified. |
| Passwords / key passphrases | OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service) | Only if "Remember" was ticked. Service `com.nanotunnel.app`, account = server id. Desktop only. |
| `alerts.json` | app data dir, mode 0600 on Unix | Alert settings: global default mode, **channel secrets (Slack webhook URL, Telegram bot token/chat id, webhook URL) in plain text**, default rules, cooldown; per-server mode/rules/interval and the hash of the last installed config; the newest 300 history events. Written to temp + rename. |
| Extra log paths | webview `localStorage` | Paths you added in the Logs view, per server. |

Files nanoTunnel creates **on a server** (only when you use the feature, in the
SSH login user's home). Everything is inside `~/.nanotunnel`, and "Remove
nanoTunnel from this server" (terminal tab bar → Look) deletes all of it:

| What | Created by | Contents / removal |
|---|---|---|
| `~/.nanotunnel/` (0700) | Any feature below | Directory for everything else; sub-folders 0700. |
| `manifest.json`, `bin/nt-keeper`, `run/`, `log/` | "Set up persistent sessions" | Installed component versions; the keeper binary; its sockets and log. |
| `bin/oh-my-posh`, `oh-my-zsh/`, `shell/`, `themes/`, `cache/`, `licenses/` | Shell look → Styled → Apply | The styled shell (~27 MB in total). `shell/config` holds your choices; `shell/zsh_history` / `bash_history` only if you had no history file of your own. |
| `cron-backups/crontab.bak.<unix-time>` (0600) | Every Cron view save (if a crontab existed), alert install/uninstall | The crontab before the change. Newest 10 kept. |
| `alerts/alert.sh` (0700) | Alerts "Install"/"Update" | The alert script. Removed by Uninstall. |
| `alerts/alert.conf` (0600) | Alerts "Install"/"Update" | Thresholds, server name, cooldown **and the channel URLs/tokens**. Removed by Uninstall. |
| `alerts/alert-state/` (0700) | Alerts install / each cron run | Per-rule counters, `last-run`, `events.log` (trimmed to 200 lines when it passes 300). Removed by Uninstall. |
| User crontab | Cron view saves; alert install/uninstall; removal | Your jobs (plus `# nanotunnel-name:` / `#nanotunnel-paused#` markers; legacy `# ops-name:` / `#ops-paused#` still parsed) and one `# nanotunnel-alert` line while alerts are installed. |
| Legacy `~/.ops/` | Older versions (`alert.sh`, `alert.conf`, `alert-state/`, `crontab.bak.*`, cron marker `# ops-alert`) | Still recognised. An alert reinstall/uninstall migrates it (backups moved to `cron-backups/`, the rest deleted, folder removed if empty); "Remove nanoTunnel" deletes it too. |

Never stored by the app:

* Passwords or passphrases anywhere except the OS keychain (and only when asked).
* Private key contents (only the path to the key file is saved).
* Keys from the SSH agent (they never leave the agent).
* Terminal output/scrollback, metrics history (memory only, 90 points), file contents, log lines.
* Changes to `~/.ssh/config` or `~/.ssh/known_hosts` (config is only read, on Import).
* Changes to the server user's dotfiles (`~/.zshrc`, `~/.bashrc`, `~/.profile`, ...); the styled shell only reads them.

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
| Change cron parsing/editing | `crates/ssh-core/src/cron.rs` (`parse_schedule`, `describe`, `apply_change`, `KEEP_BACKUPS`, `RUN_TIMEOUT_SECS`, markers) → `src-tauri/src/cron.rs` → `src/features/cron/`. Keep the `# nanotunnel-alert` / legacy `# ops-alert` preservation (unit tests cover it). |
| Change in-app alert rules / defaults | Evaluation: `src/features/alerts/engine.ts`; rule list, labels and default thresholds: `RULE_META` and defaults in `src/features/alerts/api.ts`; what keeps polling while minimized: `alertsKeepAwake()` (engine.ts) + `desiredMode()` (store.ts). Settings file: `src-tauri/src/alerts.rs` (`Global::default()`, `HISTORY_MAX`). |
| Change the on-server alert script | `ALERT_SCRIPT` in `crates/ssh-core/src/alerts.rs`; **bump `SCRIPT_VERSION` and `NT_ALERT_VERSION`** (installed scripts are detected via `alert.sh --version`, so older `OPS_*`-era v2 scripts still show as outdated) so the UI offers "Update". Config keys: `render_config()`; crontab line: `cron_line()` (markers `CRON_MARKER`, `LEGACY_CRON_MARKER`, `CRON_MARKER_RE`); legacy migration: `MIGRATE_LEGACY`; allowed intervals: `validate()`. |
| Change what goes into ~/.nanotunnel | `crates/ssh-core/src/nthome.rs` (layout `SUBDIRS`, `shell_files()`, `STATUS_SCRIPT`, `finish_script`, `remove_script`; bump `HOME_VERSION` for a layout change) → `src-tauri/src/nthome.rs` → `src/components/ServerHome.tsx`. Anything new on a server must live under `~/.nanotunnel` so removal takes it. |
| Update oh-my-posh / oh-my-zsh / themes | `POSH_VERSION`, `POSH_*` and `OMZ_COMMIT`, `OMZ` in `nthome.rs` (URL, SHA-256 from the release's `checksums.txt` or of the codeload tarball, exact size); themes in `crates/ssh-core/assets/nthome/themes/` + `THEMES`. The manifest version change makes the UI offer "Update". |
| Change the styled shell startup | `crates/ssh-core/assets/nthome/shell/` (`start.sh`, `zsh/*`, `bash/bashrc`); their hash is the `shell` component version, so servers get "Update". Test with `nthome_probe`. |
| Change nt-keeper | `crates/nt-keeper/src/` (protocol in the `main.rs` header), then `dev/build-keeper.sh` and rebuild the app (the binaries are embedded via `crates/ssh-core/build.rs`); its version is the binary's hash, so servers get "Update". Test: `cargo test -p nt-keeper` + `keeper_probe`. The attach script is in `crates/ssh-core/src/persist.rs`. |
| Ask the user "are you sure?" | `await ask(message, {ok, danger})` from `src/ask.ts`. Never `window.confirm`/`alert`/`prompt`: they don't work in the Tauri webview. |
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
