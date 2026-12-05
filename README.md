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
dev/ftpd/             throwaway vsftpd container (FTP, explicit and implicit FTPS) for testing
dev/linux-build/      container with Tauri's Linux libraries (no sudo needed)
extensions/vscode/    the nanoTunnel VS Code extension (TypeScript, ssh2); see below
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

## VS Code extension

`extensions/vscode/` is nanoTunnel as a VS Code extension (it also works in VSCodium and Cursor). It
gives you a Servers explorer, SSH terminals (with persistent sessions), SFTP files as a workspace
folder, tunnels and a dashboard. Its own encrypted vault is kept on this computer only. If Microsoft's
Remote-SSH is installed, the extension can also hand a server over to it: vault keys are served by a
built-in ssh-agent and never written to disk. Import/Export reads and writes the desktop app's
formats, including the encrypted `.ntbackup` (NTBK1). A backup made in one opens in the other.

* Design and security rules: [extensions/vscode/DESIGN.md](extensions/vscode/DESIGN.md). User docs: [extensions/vscode/README.md](extensions/vscode/README.md).
* Build and test in Docker: `NT_NET=host dev/run.sh sh -c 'cd extensions/vscode && npm ci && npm run build && npx tsc --noEmit && npm test'`.
  The integration tests use `dev/sshd/run.sh` (:2222/:2223) and skip themselves when those servers are not running.
* Package: `npm run package` gives a `.vsix`. Node >= 22.12 is needed for `vsce`; with the toolchain's Node 22.11, set
  `NODE_OPTIONS=--experimental-require-module`. CI (`release.yml`, job `vscode-extension`) uploads the `.vsix` as an artifact.

## Security notes

* Host keys: unknown → user confirms the SHA256 fingerprint (TOFU); a **changed** key is a hard error.
* FTPS certificates: validated against the bundled Mozilla roots; one that fails (self-signed, expired, wrong name) is shown
  with its SHA-256 fingerprint and used only after you choose "Trust once" (until the app quits) or "Always trust"
  (saved per host:port in the app's `ftps_trusted`). Plain FTP sends the password unencrypted; prefer FTPS or SFTP.
  Kept in the app's own `known_hosts`; `~/.ssh/known_hosts` is never modified.
* Passwords and key passphrases are stored only if you tick "Remember", and then only in the OS
  keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service; on Android, encrypted
  with a key in the Android Keystore).
  Otherwise they are asked at connect time. `servers.json` holds no secrets.
* Tauri capabilities are limited to `core:default`, dialog open/save/message and `notification:default`, plus the app's own commands.
* The SSH key manager writes outside `~/.nanotunnel` in exactly one place, and only on a click you confirm: it appends a line to
  (or removes one line from) `~/.ssh/authorized_keys`, creating `~/.ssh` (0700) and the file (0600) if missing. Keys it makes
  live in the app's data folder (`keys/`, private keys 0600) unless you pick another place. `.ntbackup` files are encrypted
  (Argon2id + AES-256-GCM) and contain saved passwords only if you ticked "Include saved passwords".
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
- [x] Sidebar **Import / Export** menu: import from `~/.ssh/config`, a `.ntbackup`, or a JSON/CSV file (preview with duplicate check by host+port+user, skip or import all); export an encrypted backup, a plain JSON list or a `~/.ssh/config` snippet (Host/HostName/Port/User/IdentityFile/ProxyJump). Plain files never contain passwords
- [x] Rename terminal tabs (double-click, or right-click → Rename tab…); the name survives a look change and reconnects
- [x] SFTP file manager: browse, upload/download with progress, rename, delete, mkdir, edit text files; multi-select (Ctrl/Shift+click, checkboxes, long-press) with bulk delete (recursive, links never followed), download into a folder, move, copy paths
- [x] FTP and FTPS (explicit `AUTH TLS` and implicit) profiles in the same Files view: MLSD listing with `LIST` fallback (Unix and DOS formats), upload/download with progress and resume (REST), rename, mkdir, move, recursive delete, edit text files, permissions via `SITE CHMOD`. Passive mode by default (active optional). Certificates are validated; a self-signed or invalid one shows its SHA-256 fingerprint and is used only if you trust it once or always (`ftps_trusted`). One control connection per server, re-opened on the next action if the server timed it out (one `NOOP` before an action after 20 s idle, nothing on a timer). Not yet: FTP downloads on Android
- [x] Telnet and serial console profiles (pick the protocol in the server form): Telnet with our own small RFC 854 negotiation (ECHO/SGA accepted, terminal type `xterm-256color`, window size via NAWS, everything else refused) and an optional auto-login helper (user + password from the keychain, typed at `login:`/`Password:`), shown with an "unencrypted" warning; serial ports (desktop only) with a port picker, baud presets or custom, data bits, parity, stop bits and flow control. Both use the same terminal tabs (find, copy/paste, save output); the SSH-only views, monitor, tab limit and persistent sessions are hidden for them. The server list marks non-SSH profiles with a TELNET / SERIAL / FTP badge
- [x] Terminal extras: find bar (Ctrl+Shift+F / ⌘F), clickable links (OSC 8 links ask first), "Save output…" to a local file, drag files onto a terminal to upload them to ~ and paste their paths; drag files onto the Files view to upload; up to 8 shells per server (OpenSSH `MaxSessions`)
- [x] Command palette (Ctrl+K / ⌘K; Ctrl+Shift+K inside a terminal): servers, views, actions; other features add entries via `registerPaletteItems()`
- [x] Snippets: saved commands (stored locally in `snippets.json`, import/export as JSON) with `{name:default}` variables; Insert into / Run in the active terminal from the tab bar or the command palette
- [x] AI helper (off by default; your own Anthropic API key, kept in the OS keychain): right-click in a terminal → "Explain selection / last output with AI", or **Ask AI** in the tab bar / command palette. Sends only the question and the context text you see and can edit (plus the OS name if the System view read it); passwords, tokens, private keys and AWS keys are replaced with `[redacted]` first. Suggested commands get Copy / Insert / Run, and Run always asks first. Model is selectable (default Claude Sonnet 5.5)
- [x] Run on servers: one command (or snippet) on several servers in parallel over their open connections, live output per server with exit code, duration, stop and timeout; asks first for destructive commands or more than 5 servers; copy or save all output
- [x] Linux installers (.deb/.rpm/.AppImage), release workflow for Windows/macOS/Android
- [ ] Android: touch-friendly terminal keys; Keystore-backed saved passwords and downloads via the system
  "save as" picker / Downloads folder are built but not yet tested on a device
- [x] Persistent shells (nanoTunnel's own keeper `nt-keeper`, no tmux needed; tmux/screen fallback): commands keep running after closing the tab, disconnecting or quitting; reattach on reconnect
- [x] Rename persistent sessions and preview the last lines of their screen from the Sessions menu (one command per click, never polled)
- [x] Styled shell (opt-in): zsh + oh-my-zsh + oh-my-posh themes (bash fallback), your own rc files still loaded
- [x] One-click removal of everything in `~/.nanotunnel`
- [x] Dashboard "Usage by program" (Task-Manager style: containers / services / programs → processes), sampled only while open; compact network list
- [x] Port forwarding: local (`ssh -L`), remote (`ssh -R`, the server listens) and SOCKS5 (`ssh -D`), saved per server with live traffic counters; "On connect" starts a saved tunnel after every connect and reconnect
- [x] Auto-reconnect when a connection drops (2 s, 5 s, 10 s, 30 s, then every minute for ~10 minutes; paused while offline, retried at once when the network returns or the computer wakes; saved credentials only, never a prompt). Persistent-session tabs reattach by themselves; plain shells get a new shell on a key press. Can be turned off in Settings
- [x] SSH agent login (ssh-agent, Windows OpenSSH agent, Pageant) and jump hosts (like `ssh -J`)
- [x] SSH key manager (Settings → SSH keys…): make ed25519 keys (optional passphrase) in the app's folder or anywhere, list the app's keys and `~/.ssh/*.pub` with SHA256 fingerprints, copy the public key; install a key on a connected server (ssh-copy-id style, only appends to `~/.ssh/authorized_keys`, asks first) and switch the server to key login; list and remove keys in the server's `authorized_keys` (the key the session logged in with can't be removed)
- [x] Encrypted backup of the server list (Settings → Back up servers… / Restore backup…): one `.ntbackup` file, Argon2id + AES-256-GCM with your passphrase; saved passwords only if you tick the box; restore shows a preview and merges (skip or overwrite by id) or replaces
- [x] System view: OS/hardware inventory, listening ports, interfaces, processes (kill), systemd services (status)
- [x] Server admin through sudo (password asked only when needed, kept in memory for the connection only, "Forget sudo password"; root and NOPASSWD skip the prompt): start/stop/restart/reload/enable/disable systemd units, disk-usage explorer (`du -x -d1` on demand, drill-down), pending package updates (apt/dnf/yum/apk/pacman, security count, reboot-required, refresh lists and apply with streamed output), firewall status (ufw/firewalld/nftables/iptables, read-only)
- [x] Docker: containers, logs/follow, inspect, shell, stats, images, compose, volumes/networks (via the `docker` CLI over SSH, not `direct-streamlocal`)
- [x] Logs: `/var/log` tail/follow over SFTP, systemd journal view and `journalctl -f` follow
- [x] Cron: edit the user crontab safely (backups, conflict check), run now, system jobs and systemd timers
- [x] Alerts: in-app rules with OS notifications, optional on-server script (cron) posting to Slack/Telegram/webhook
- [x] Start/stop systemd services from the UI
- [x] Auto-update from GitHub releases (desktop; AppImage on Linux, .deb/.rpm users are pointed to their
  package manager). Needs the `TAURI_SIGNING_PRIVATE_KEY*` repository secrets, see docs/RUNBOOK.md
- [ ] Code signing (needs Apple/Windows certificates; steps in docs/RUNBOOK.md)
- [ ] AI assistant with per-command approval
