# nanoTunnel

A local-first, agentless SSH workstation: terminal, server management and a
low-overhead monitoring dashboard. Targets Linux, Windows, macOS and Android
from one codebase (Tauri 2 + Rust + React).

## Documentation

* [docs/PROJECT-STRUCTURE.md](docs/PROJECT-STRUCTURE.md): how the code is organised, data flows, where to change things.
* [docs/RUNBOOK.md](docs/RUNBOOK.md): build, run, test and release (all in Docker), troubleshooting.

## Layout

```
crates/metrics-core   /proc parsers + client-side rate math (no deps, unit-tested)
crates/ssh-core       russh session manager: terminals, SFTP, monitor tiers, system/docker/logs/cron/alerts, ~/.nanotunnel
crates/nt-keeper      nanoTunnel's own session keeper (static musl binary placed in ~/.nanotunnel on servers, opt-in)
src-tauri/            thin Tauri IPC layer (commands, host-key prompt, window events, alerts.json)
src/                  React UI: server list, xterm.js terminals, dashboard; src/features/ = newer views
dev/sshd/             throwaway OpenSSH containers for testing
dev/linux-build/      container with Tauri's Linux libraries (no sudo needed)
```

## How monitoring stays cheap for the server

| Rule | Mechanism |
|---|---|
| One connection per server | Terminals, SFTP and metrics are channels on one SSH session |
| No process per sample | Tier A reads `/proc/*` through the long-lived `sftp-server`; Tier B (no SFTP) is one persistent bash using builtins only |
| Server does no math | It serves raw kernel counters; CPU % and rates are computed on the client using the server's own `/proc/uptime` as the clock |
| Poll only what is seen | 2 s when the dashboard is visible, 15 s otherwise, **0 when minimized** (exception: servers you explicitly set to in-app alerts keep 15 s) |
| No `df`, `ps`, `top` on a timer | Disks via `statvfs@openssh.com` every 60 s; mounts read from `/proc/mounts` |
| Management views run on demand | System, Docker, Logs, Cron and Alerts run commands only when opened or clicked; "auto 5s" refresh (processes, docker stats) is opt-in; following a log file polls the open SFTP handle (no process); journal/docker log follow is one process only while following |

Measured against OpenSSH 9 in Docker (`dev/sshd`):

* Processes started on the server: **1 for the whole session** (the `sftp-server`), the same for 10 or 120 samples. Exec-loop fallback: 4, also constant.
* `sftp-server` wakeups per 30 s: dashboard visible ≈ 100, background ≈ 12, minimized **0**.

Reproduce: `dev/sshd/run.sh`, then
`NT_NET=host dev/run.sh cargo run -p ssh-core --example probe -- 127.0.0.1 2222 dev dev 120` (see [docs/RUNBOOK.md](docs/RUNBOOK.md) for all probes).

## Run in Docker (nothing installed on the host)

The app runs on a virtual display inside a container and is shown in your
browser through noVNC. The port is bound to `127.0.0.1` only.

```bash
docker compose up -d --build                 # first build takes ~10 min
ssh -L 6080:localhost:6080 user@this-server  # from your laptop
# open http://localhost:6080
```

* Saved servers and `known_hosts` live in the `nanotunnel-data` volume.
* Optional: `VNC_PASSWORD=secret docker compose up -d` adds a VNC password.
* Try it safely: `docker compose --profile test up -d`, then add host `sshd-test`, port 22, user/password `dev`.
* Limits: 1 CPU, 1 GiB RAM (`docker-compose.yml`). Idle use is about 2% CPU and 170 MiB.
* Stop: `docker compose --profile test down` (add `-v` to also delete saved data).
* Servers on the Docker host itself: use the host's LAN IP (not `127.0.0.1`).

## Develop (everything runs in Docker)

The host needs only Docker. `dev/run.sh` runs any command in the toolchain container
(Rust 1.100, Node 22, Tauri libraries), as your user, CPU/RAM-capped and low priority.
Caches live in `.cache/` and `target/` inside the project.

```bash
dev/run.sh npm ci
dev/run.sh cargo test -p metrics-core -p ssh-core
dev/build-keeper.sh                                             # nt-keeper binaries (before building the app)
dev/run.sh npm run tauri build -- --bundles deb,rpm,appimage   # Linux installers
dev/test-installers.sh                                          # install them in clean containers + screenshot
dev/sshd/run.sh                                                 # test SSH servers on :2222 / :2223
```

Android APK (Android 7.0+, arm64/armv7/x86/x86_64):

```bash
docker build -t nanotunnel-android dev/android                              # once (SDK + NDK)
NT_IMAGE=nanotunnel-android dev/run.sh npm run tauri android build -- --apk
dev/sign-apk.sh                                                             # -> target/nanoTunnel_android_universal.apk
```

`dev/sign-apk.sh` creates `.cache/android-release.jks` on first run. **Back it up**: Android
only accepts updates signed with the same key, so losing it means users must reinstall.
The Android app id is `com.nanotunnel.app` (older builds used `com.ops.workstation`): it installs
as a new app next to an old build, which can then be uninstalled; saved servers do not carry over on Android.

Windows and macOS installers cannot be built on Linux: push a `v*` tag and
`.github/workflows/release.yml` builds every platform and attaches the files to a draft release.

## Security notes

* Host keys: unknown → user confirms the SHA256 fingerprint (TOFU); a **changed** key is a hard error.
  Kept in the app's own `known_hosts`; `~/.ssh/known_hosts` is never modified.
* Passwords and key passphrases are stored only if you tick "Remember", and then only in the OS
  keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service; not on Android yet).
  Otherwise they are asked at connect time. `servers.json` holds no secrets.
* Tauri capabilities are limited to `core:default`, dialog open/save/message and `notification:default`, plus the app's own commands.
* Writes to servers happen only when you ask, and everything nanoTunnel places on a server lives under
  `~/.nanotunnel` (0700): Cron view edits (old crontab backed up to `~/.nanotunnel/cron-backups/crontab.bak.*`),
  the opt-in "On server" alert mode (`~/.nanotunnel/alerts/alert.sh`, `alert.conf` with your webhook/bot tokens,
  one `# nanotunnel-alert` crontab line), and the opt-in persistent sessions (`nt-keeper`) and styled shell
  (oh-my-zsh + oh-my-posh, downloaded by the app, SHA-256 checked, then uploaded; the server needs no internet).
  Your own dotfiles are never modified. "Remove nanoTunnel from this server" (terminal tab bar → Look) ends the
  keeper sessions, removes the alert cron line and deletes `~/.nanotunnel`. Legacy installs from before the rename
  (`~/.ops`, `# ops-alert`) are still recognised and migrated. Alert channel secrets are also kept locally in `alerts.json` (mode 0600), not the keychain.

## Roadmap

- [x] SSH terminal: password/key auth, host-key verification (TOFU), multiple shells per connection
- [x] Agentless dashboard with adaptive polling
- [x] Saved passwords/passphrases in the OS keychain (desktop)
- [x] Import hosts from `~/.ssh/config`
- [x] SFTP file manager: browse, upload/download with progress, rename, delete, mkdir, edit text files
- [x] Linux installers (.deb/.rpm/.AppImage), release workflow for Windows/macOS/Android
- [ ] Android: keychain storage, touch-friendly terminal keys, downloads via the Storage Access Framework
- [x] Persistent shells (nanoTunnel's own keeper `nt-keeper`, no tmux needed; tmux/screen fallback): commands keep running after closing the tab, disconnecting or quitting; reattach on reconnect
- [x] Styled shell (opt-in): zsh + oh-my-zsh + oh-my-posh themes (bash fallback), your own rc files still loaded
- [x] One-click removal of everything in `~/.nanotunnel`
- [x] Dashboard "Usage by program" (Task-Manager style: containers / services / programs → processes), sampled only while open; compact network list
- [x] Port forwarding (local, like `ssh -L`), saved per server, live traffic counters
- [x] SSH agent login (ssh-agent, Windows OpenSSH agent, Pageant) and jump hosts (like `ssh -J`)
- [ ] Remote/dynamic (SOCKS) forwarding, auto-start saved tunnels on connect
- [x] System view: OS/hardware inventory, listening ports, interfaces, processes (kill), systemd services (status)
- [x] Docker: containers, logs/follow, inspect, shell, stats, images, compose, volumes/networks (via the `docker` CLI over SSH, not `direct-streamlocal`)
- [x] Logs: `/var/log` tail/follow over SFTP, systemd journal view and `journalctl -f` follow
- [x] Cron: edit the user crontab safely (backups, conflict check), run now, system jobs and systemd timers
- [x] Alerts: in-app rules with OS notifications, optional on-server script (cron) posting to Slack/Telegram/webhook
- [ ] Start/stop systemd services from the UI
- [ ] Code signing + auto-update (needs Apple/Windows certificates)
- [ ] AI assistant with per-command approval
