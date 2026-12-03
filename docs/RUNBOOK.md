# nanoTunnel: runbook

How to build, run, test and release nanoTunnel. For how the code is organised, see
[PROJECT-STRUCTURE.md](PROJECT-STRUCTURE.md).

All commands are run from the repository root (`/home/bdren/Download/ops/nanotunnel`).

## Golden rules

1. **This host is a production server.** It runs other containers (names
   starting with `mindspear-`, `bdren-sso-` and `monitoring-`). Never stop, restart, remove,
   prune or rebuild them. Don't run `docker system prune`, `docker container
   prune`, `docker compose down` in other directories, or anything with
   `$(docker ps -q)`. nanoTunnel's own containers are: `nanotunnel-gui-test`,
   `nanotunnel-sshd-a`, `nanotunnel-sshd-b`, the short-lived `dev/run.sh` containers, and
   (only if you use docker-compose) `nanotunnel` / `sshd-test`.
2. **Everything builds and runs in Docker.** Nothing is installed on the host:
   no Rust, Node, Android SDK or system libraries. Use `dev/run.sh`, which caps
   CPU and RAM and runs at low priority. nanoTunnel is distributed as installers for
   other people's machines; it is **not** deployed or hosted on this server.
3. **Protect the Android signing key.** `.cache/android-release.jks` and
   `.cache/android-ks-pass` are created by `dev/sign-apk.sh`. They are
   git-ignored (all of `.cache/` is) and must stay out of git. Back both up
   somewhere safe off this machine. If you lose them, you can never publish an
   update to the Android app under the same identity; every user would have to
   uninstall and reinstall. Never run `git clean -fdx` (it deletes `.cache/`).

## Prerequisites

* Docker with BuildKit (default in current Docker). Your user must be able to
  run `docker` (the scripts call it directly, without `sudo`).
* Internet access for the first image builds, `npm ci`, cargo downloads, and
  AppImage tooling.
* Disk space: several GB for the toolchain and Android images plus `target/`.

## First-time setup

```bash
# 1. Toolchain image "nanotunnel-toolchain" (Ubuntu 24.04, Rust 1.100.0 + clippy/rustfmt,
#    Node 22.11, Tauri's Linux libraries, Xvfb/xdotool for GUI tests, openssh-client).
#    dev/run.sh builds it automatically on first use; to do it explicitly:
docker build -t nanotunnel-toolchain dev/toolchain

# 2. JavaScript dependencies (into node_modules/)
dev/run.sh npm ci

# 3. Optional: Android image "nanotunnel-android" (JDK 17, Android SDK platform 37 + build-tools 37.0.0,
#    NDK 27.2, Rust Android targets).
#    Must be built AFTER nanotunnel-toolchain, because it starts FROM nanotunnel-toolchain.
docker build -t nanotunnel-android dev/android

# 4. Optional: test SSH servers on 127.0.0.1:2222 and :2223
dev/sshd/run.sh
```

Note: `docker build` itself is **not** CPU/RAM-capped by these scripts. Run
image builds when the host is quiet.

## dev/run.sh

Runs any command inside a throwaway container, as your own user, with the
repository mounted at `/work`.

```bash
dev/run.sh <command> [args...]
dev/run.sh cargo test -p metrics-core
dev/run.sh bash                      # interactive shell in the toolchain
```

What it does (read `dev/run.sh` for the exact line):

* If the image is `nanotunnel-toolchain`, runs `docker build -q` first (fast when cached).
* `docker run --rm -u <your uid:gid> --cpus $NT_CPUS --memory $NT_MEM --cpu-shares 256`, then `nice -n 10 <command>`.
* `-it` only when stdin is a terminal, so it also works from scripts.
* Inside the container: `HOME=/work/.cache/home`, `CARGO_HOME=/work/.cache/cargo`,
  `CARGO_TARGET_DIR=/work/target/toolchain`, `CARGO_BUILD_JOBS=$NT_CPUS`,
  `APPIMAGE_EXTRACT_AND_RUN=1` (AppImage tools work without FUSE).
  `KS_PASS` and `KEYSTORE` are passed through from your shell if set.

| Variable | Default | Purpose |
|---|---|---|
| `NT_IMAGE` | `nanotunnel-toolchain` | Image to run. Use `nanotunnel-android` for Android builds. |
| `NT_CPUS` | `4` | `--cpus` limit and cargo's parallel jobs. |
| `NT_MEM` | `6g` | `--memory` limit. |
| `NT_NET` | `bridge` | Docker network. Use `host` when the command must reach the test sshd on `127.0.0.1:2222/2223` (inside a bridge container, `127.0.0.1` is the container itself). |
| `NT_DOCKER_ARGS` | empty | Extra `docker run` arguments (word-split, so no spaces inside a single argument). |

The pre-rename names `OPS_IMAGE`, `OPS_CPUS`, `OPS_MEM`, `OPS_NET` and `OPS_DOCKER_ARGS`
are still accepted as fallbacks for now (the `NT_*` name wins if both are set).

Example: `NT_CPUS=2 NT_MEM=4g dev/run.sh cargo build -p nanotunnel-desktop` for a
gentler build while the host is busy.

## Everyday tasks

### Frontend

```bash
dev/run.sh npm run typecheck        # tsc -b, no output files
dev/run.sh npm run build            # tsc + vite build → dist/ (embedded into the release binary)
```

There are no frontend unit tests.

### Rust: build, lint, test

```bash
dev/run.sh cargo test -p metrics-core -p ssh-core     # unit tests (what CI runs)
dev/run.sh cargo test -p nt-keeper                    # session keeper tests (8; Linux only)
dev/run.sh cargo clippy --workspace --all-targets     # lints, incl. the Tauri crate
dev/run.sh cargo fmt --all --check                    # formatting check (drop --check to fix)
dev/run.sh cargo build -p nanotunnel-desktop                 # debug build of the app crate
```

If a build of `nanotunnel-desktop` complains that `../dist` does not exist, run
`dev/run.sh npm run build` first. The unit tests in `metrics-core` and
`ssh-core` need no server and no frontend.

### Build nt-keeper (before building the app)

`nt-keeper` is nanoTunnel's own session keeper. It runs **on servers**, so it is
built separately as small static musl binaries and embedded into the app:

```bash
dev/build-keeper.sh               # in the toolchain container (use this)
dev/build-keeper.sh --no-docker   # directly on the machine: CI runners only (same bytes)
#   → target/keeper/{x86_64,aarch64,armv7}/nt-keeper + target/keeper/SHA256SUMS
#     (x86_64 551,000 B, aarch64 491,696 B, armv7 523,332 B at the time of writing)
```

* Runs inside the toolchain container (`dev/run.sh`); links with rustup's
  `rust-lld` and the self-contained musl CRT, so no C cross compiler is needed.
  The musl targets are the last `RUN` layer of `dev/toolchain/Dockerfile`
  (an older `nanotunnel-toolchain` image without them is rebuilt automatically by
  `dev/run.sh`). Profile `[profile.keeper]` in the workspace `Cargo.toml`.
* The script checks that each binary has the right architecture and is static.
* **Run it before building the app** (and again after changing
  `crates/nt-keeper/`). `crates/ssh-core/build.rs` embeds whatever is in
  `target/keeper/` (or `$NT_KEEPER_DIR`) at build time. If the binaries are
  missing the app still builds, but "Set up persistent sessions" fails at run
  time with "nt-keeper not built (run dev/build-keeper.sh)".

### Release build of the desktop app (Linux)

```bash
# Just the binary (fastest): target/toolchain/release/nanoTunnel
dev/run.sh npm run tauri build -- --no-bundle

# Binary + Linux installers
dev/run.sh npm run tauri build -- --bundles deb,rpm,appimage
```

`npm run tauri build` runs `npm run build` first (see `beforeBuildCommand` in
`src-tauri/tauri.conf.json`) and compiles with the frontend embedded. It does
**not** build nt-keeper: run `dev/build-keeper.sh` first (see above). Outputs:

| File | Path |
|---|---|
| Binary | `target/toolchain/release/nanoTunnel` (Tauri `mainBinaryName`; plain `cargo build` still writes `nanotunnel-desktop`) |
| .deb | `target/toolchain/release/bundle/deb/*.deb` |
| .rpm | `target/toolchain/release/bundle/rpm/*.rpm` |
| AppImage | `target/toolchain/release/bundle/appimage/*.AppImage` |

Do not use a plain `cargo build --release -p nanotunnel-desktop` for a runnable app:
without `--features tauri/custom-protocol` the binary tries to load the Vite
dev server at `http://localhost:1420` and shows a blank window.

### Test the Linux installers on clean systems

```bash
dev/test-installers.sh                 # results in target/installer-tests/
dev/test-installers.sh /some/out/dir   # or choose the output directory
```

It takes the first `.deb` and `.AppImage` from `target/toolchain/release/bundle/`
and, each in a fresh `ubuntu:24.04` container (2 CPUs, 2 GB):

* `.deb`: `apt-get install` the package (checks its declared dependencies), launch it.
* AppImage: installs only Xvfb/ImageMagick/dbus plus `libegl1 libgl1` (GPU
  libraries every desktop has) to prove WebKit is bundled, then launches it.

For each it saves `deb.png` / `appimage.png`, prints the last log lines and
`APP-RUNNING` or `APP-NOT-RUNNING`. The `.rpm` is not tested.

### Android APK

```bash
# Build (unsigned) — needs the nanotunnel-android image (see First-time setup)
NT_IMAGE=nanotunnel-android dev/run.sh npm run tauri android build -- --apk
#   → src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk

# Sign (creates the keystore on first run!)
dev/sign-apk.sh
#   → target/nanoTunnel_android_universal.apk
```

The APK is "universal": arm64, armv7, x86 and x86_64 in one file; Android 7.0+
(`minSdk 24`).

What `dev/sign-apk.sh` does:

* Keystore: `$KEYSTORE`, default `.cache/android-release.jks`; password:
  `$KS_PASS`, default the contents of `.cache/android-ks-pass`.
* **If the keystore file does not exist it silently creates a new one** (RSA
  4096, alias `nanotunnel` (keystores created before the rename use alias `ops`;
  `apksigner` uses the only key either way), valid 10 000 days, random password written to
  `.cache/android-ks-pass`). So if you are restoring from backup, put the
  backup files back **before** running the script, or you will sign with a new,
  incompatible key.
* Runs `zipalign`, `apksigner sign`, `apksigner verify --print-certs`, and
  prints package/SDK/ABI info from `aapt2`, all inside `nanotunnel-android`.

To publish an update, the version must go up (see "Version numbers" below):
Android refuses to install an APK whose versionCode is not higher than the
installed one, or that is signed with a different key.

Installing on a phone: copy `target/nanoTunnel_android_universal.apk` to the device
and open it (allow "install unknown apps"), or `adb install` from a machine
that has `adb`. There is no emulator on this host (no KVM), so the APK has only
been built and inspected, never run.

### GUI testing with dev/gui.sh

Runs the built app on a virtual X display (`:77`) inside a container named
`nanotunnel-gui-test` (toolchain image, host network so it can reach the test sshd, 2
CPUs, 2 GB). You drive it with `xdotool` and take screenshots.

```bash
dev/run.sh npm run tauri build -- --no-bundle     # build the binary it runs
dev/sshd/run.sh                                    # something to connect to

dev/gui.sh start                       # default binary: target/toolchain/release/nanoTunnel
dev/gui.sh start path/to/other/binary  # or another binary (path inside the repo)
AGENT_KEY=.cache/agent-test/k1 dev/gui.sh start   # also start an ssh-agent holding this key

dev/gui.sh shot 01-start               # → target/gui-shots/01-start.png
dev/gui.sh do 'c 120 60'               # click at x=120 y=60
dev/gui.sh do 't "127.0.0.1"; k Tab'   # type text, press keys
dev/gui.sh log                         # last 20 lines of .cache/gui-home/app.log
dev/gui.sh stop                        # remove the container
```

Helpers available inside `do`: `c X Y` (reliable click: moves the mouse
nearby, then onto the point, then clicks), `t "text"` (types slowly), `k
keys...` (`xdotool key`, e.g. `k ctrl+c Return`). Any other shell/xdotool
command also works. The window is placed at 0,0 and sized 1280x780, so
coordinates from a screenshot map directly.

The app's data in this container (`servers.json`, `known_hosts`, `alerts.json`) lives in
`.cache/gui-home/.local/share/com.nanotunnel.app/` and persists between runs.
The container sets `WEBKIT_DISABLE_DMABUF_RENDERER=1`, `LIBGL_ALWAYS_SOFTWARE=1`
and `NO_AT_BRIDGE=1`, and runs the app under `dbus-run-session`; there is no
keychain service, so the "Remember" checkbox is hidden there.

### Test SSH servers (dev/sshd)

```bash
dev/sshd/run.sh
#   nanotunnel-sshd-a  → 127.0.0.1:2222  with SFTP     (Tier A monitoring)
#   nanotunnel-sshd-b  → 127.0.0.1:2223  without SFTP  (Tier B exec-loop fallback)
#   user dev, password dev

docker rm -f nanotunnel-sshd-a nanotunnel-sshd-b     # stop them
```

Both are bound to `127.0.0.1` only. Never expose them. Re-running `run.sh`
replaces the two containers. In the app (or `dev/gui.sh`) use host
`127.0.0.1`, port 2222 or 2223.

Testing Cron and on-server Alerts live: the image (`dev/sshd/Dockerfile`)
installs only `openssh-server` and `procps`, so it has **no `cron`/`crontab`
and no `curl`**. For the live tests they were `apt-get install`ed into the
running `nanotunnel-sshd-a` container only, so they **disappear whenever the container
is recreated** (`dev/sshd/run.sh`). To add them again:

```bash
docker exec nanotunnel-sshd-a sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends cron curl ca-certificates'
docker exec nanotunnel-sshd-a cron      # optional: start the cron daemon so installed alert jobs actually fire
```

The container's command starts only `sshd`, so without the second line
`crontab` works (the Cron view and alert install succeed) but no job ever runs.

The styled shell's zsh path needs `zsh` on the server; the image has only
bash. Add it the same way (running container only):
`docker exec nanotunnel-sshd-a apt-get install -y zsh`. Without it, the styled shell
uses the bash fallback (which is what `nanotunnel-sshd-b` on :2223 tests, together
with the no-SFTP upload path).
Docker, journald and systemd are not in the test image either: the Docker view
shows "not installed" and the journal, services and timers parts report that
`journalctl`/`systemctl` is missing, which is the expected result. Test those against a real
machine you control.

### Probe examples (command-line end-to-end checks)

These connect to a real server and accept any host key (`AcceptNew`), so use
them only against the test servers. Because the test sshd listens on the
host's `127.0.0.1`, they need **`NT_NET=host`**.

```bash
# Monitoring: runs N samples, prints tier and metrics, and counts processes the
# monitoring started on the server (expect 1 for Tier A: the sftp-server)
NT_NET=host dev/run.sh cargo run -p ssh-core --example probe -- 127.0.0.1 2222 dev dev 120
NT_NET=host dev/run.sh cargo run -p ssh-core --example probe -- 127.0.0.1 2223 dev dev 30   # Tier B

# File manager end to end (prints ok/FAIL per check)
NT_NET=host dev/run.sh cargo run -p ssh-core --example files_probe -- 127.0.0.1 2222 dev dev

# Port forwarding: forwards a local port to the server's own sshd and reads its banner
NT_NET=host dev/run.sh cargo run -p ssh-core --example tunnel_probe -- 127.0.0.1 2222 dev dev

# SSH agent login (no password): <host> <port> <user>   (setup below)
NT_NET=host dev/run.sh cargo run -p ssh-core --example agent_probe -- 127.0.0.1 2222 dev

# Jump host (like ssh -J): <jump-host> <jump-port> <target-host> <target-port> <user> <password>
# Uses nanotunnel-sshd-a as the jump host and reaches nanotunnel-sshd-b by its Docker-internal IP,
# which only the jump host can see.
B_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' nanotunnel-sshd-b)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example jump_probe -- 127.0.0.1 2222 "$B_IP" 22 dev dev

# Host keys: known key accepted silently, a pinned key of another type is a hard
# error, and (with the server's RSA key given) the pinned type is negotiated first
RSA=$(docker exec nanotunnel-sshd-a cat /etc/ssh/ssh_host_rsa_key.pub)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example hostkey_probe -- 127.0.0.1 2222 dev dev "$RSA"

# System view backend: inventory, interfaces, processes, services (read-only)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example sysinfo_probe -- 127.0.0.1 2222 dev dev

# Persistent shells (tmux/screen): no-tool message, survive close + disconnect, reattach, kill.
# Needs tmux/screen in nanotunnel-sshd-a: they were apt-installed into the RUNNING container only
# (docker exec nanotunnel-sshd-a apt-get install -y tmux screen); recreating the container drops them.
# nanotunnel-sshd-b stays bare to test the "neither tmux nor screen" path.
# The attach script prefers nt-keeper: if ~/.nanotunnel/bin/nt-keeper exists on the server
# (left by --keep below, or by the app), this probe exercises the keeper instead of tmux/screen.
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example persist_probe -- 127.0.0.1 2222 dev dev

# nt-keeper (needs dev/build-keeper.sh first): uploads the binary to ~/.nanotunnel/bin (SFTP;
# on :2223, which has no SFTP, through exec + base64), then
# detach/disconnect/reattach with redraw, resize, two clients, alt-screen apps, exit status,
# kill, idle RSS/CPU, no leftover processes, nothing written outside ~/.nanotunnel.
# Removes ~/.nanotunnel at the end unless --keep; --bin PATH picks another binary
# (default target/keeper/x86_64/nt-keeper).
NT_NET=host dev/run.sh cargo run -p ssh-core --example keeper_probe -- 127.0.0.1 2223 dev dev

# nanoTunnel home (~/.nanotunnel): INSTALLS AND REMOVES on the test server. Removes a previous
# install, installs the styled shell (+ nt-keeper when built), reinstall uploads nothing, styled
# PTY (oh-my-posh prompt; zsh or bash answers), persistent styled session, nothing written
# outside ~/.nanotunnel, remove → gone. --keep leaves it installed. :2223 tests the no-SFTP
# upload path and the bash fallback; for the zsh path use :2222 after
# `docker exec nanotunnel-sshd-a apt-get install -y zsh` (running container only).
# Downloads (oh-my-posh ~14 MB, oh-my-zsh ~3.5 MB; needs internet) are cached in
# .cache/nthome-probe-cache/ (the app uses <app data>/cache/nthome).
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example nthome_probe -- 127.0.0.1 2223 dev dev

# Dashboard "Usage by program" reader: 3 samples, CPU deltas, server process count must stay constant,
# reader exits on close (works on both :2222 and :2223; --burn adds a CPU-busy process to see CPU %)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example procs_probe -- 127.0.0.1 2222 dev dev

# Docker view backend (read-only: never changes containers; reports "not installed" on the test sshd)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example docker_probe -- 127.0.0.1 2222 dev dev

# Log viewer: /var/log discovery, tail, follow, journal
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example logs_probe -- 127.0.0.1 2222 dev dev

# Cron: load, edit, backups, run now. WRITES the user's crontab and
# ~/.nanotunnel/cron-backups/crontab.bak.*.
# --fake puts a stand-in `crontab` on PATH via ~/.bashrc for servers without cron, and at the
# end removes it together with ~/.nanotunnel/cron-backups/crontab.bak.* (test servers only!)
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example cron_probe -- 127.0.0.1 2222 dev dev --fake

# On-server alerts: status, test (to a dead local webhook), install, reinstall, uninstall.
# WRITES ~/.nanotunnel/alerts/alert.* and a `# nanotunnel-alert` crontab line, then removes
# them. Without crontab on the server it checks that install fails cleanly and leaves no
# files behind.
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example alerts_probe -- 127.0.0.1 2222 dev dev
```

`cron_probe`, `alerts_probe`, `keeper_probe` and `nthome_probe` change the
server. Run them only against the test containers (or a machine whose crontab
and `~/.nanotunnel` you don't care about).

`probe`'s process count is only meaningful against a container (it uses the
PID namespace's last PID).

`agent_probe` needs an agent with a key that the server accepts. The test
sshd only has a password, so add a public key first. One way (adjust the key
path; create a key with `dev/run.sh ssh-keygen -t ed25519 -N '' -f .cache/agent-test/k1`
if there is none):

```bash
docker exec -i nanotunnel-sshd-a sh -c 'mkdir -p /home/dev/.ssh && cat >> /home/dev/.ssh/authorized_keys \
  && chown -R dev:dev /home/dev/.ssh && chmod 700 /home/dev/.ssh && chmod 600 /home/dev/.ssh/authorized_keys' \
  < .cache/agent-test/k1.pub
NT_NET=host dev/run.sh bash -c 'eval "$(ssh-agent -s)" >/dev/null; ssh-add -q .cache/agent-test/k1; \
  cargo run -p ssh-core --example agent_probe -- 127.0.0.1 2222 dev'
```

The key is lost when `dev/sshd/run.sh` recreates the container.

### Optional: run the app in a browser (docker/ + docker-compose.yml)

`docker compose up -d --build` builds the app into an image and runs it on a
virtual display you view through noVNC at `127.0.0.1:6080` (reach it with
`ssh -L 6080:localhost:6080 <host>`). Data is kept in the `nanotunnel-data` volume;
`--profile test` adds a throwaway sshd at host `sshd-test`. The container is
limited to 1 CPU / 1 GiB but has `restart: unless-stopped`, so it keeps running
on this production host until you stop it (`docker compose --profile test down`
from **this** directory). It is a preview tool, not how nanoTunnel is delivered, and
its image build is not resource-capped. Prefer `dev/gui.sh` for testing.

### Legacy, do not use: dev/linux-build

`dev/linux-build/build.sh` is an older build container, superseded by `dev/run.sh`. It mounts the host's
`~/.cargo` and `~/.rustup`, so it needs Rust installed on the host, which
breaks rule 2. Use `dev/run.sh` instead; `dev/linux-build/` and
`target/linux-docker/` can be ignored (or deleted).

## Version numbers

The version is written in three places; keep them equal:

* `Cargo.toml` → `[workspace.package] version`
* `package.json` → `version`
* `src-tauri/tauri.conf.json` → `version` (used for installer names and the Android versionCode)

## Releasing

### Linux and Android (from this host)

1. Bump the version (above).
2. `dev/run.sh npm ci` (if dependencies changed), then the tests and lints above.
3. `dev/build-keeper.sh`, then `dev/run.sh npm run tauri build -- --bundles deb,rpm,appimage` and `dev/test-installers.sh`.
4. `NT_IMAGE=nanotunnel-android dev/run.sh npm run tauri android build -- --apk` and `dev/sign-apk.sh`.
5. Hand out the files from `target/toolchain/release/bundle/` and `target/nanoTunnel_android_universal.apk`.

### Windows and macOS (GitHub Actions; currently untested)

Windows and macOS installers can't be built on Linux. `.github/workflows/release.yml`
builds them on GitHub's machines. The repository currently has **no commits
and no remote**, so this has never run.

One-time:

1. Make the first commit (everything is staged now). Check that `.cache/` and
   `target/` are not included: `git status --ignored` should list them as ignored.
2. Create a GitHub repository (private is fine) and push: `git remote add origin
   <url>` and `git push -u origin main`.
3. Secrets: none are required. The workflow uses the automatic `GITHUB_TOKEN`
   and sets `permissions: contents: write` itself. Code-signing secrets
   (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
   `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, and for a future auto-updater
   `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`) are listed
   only as comments; to use them, add them under repository Settings → Secrets
   and uncomment/add them to the `env:` of the `tauri-action` step.

Each release:

1. Bump the version, commit, push.
2. Tag and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.
3. The workflow runs three jobs:

| Job | Runs on | Produces |
|---|---|---|
| `desktop` | `ubuntu-22.04`, `windows-latest`, `macos-latest` (aarch64), `macos-latest` (x86_64) | Tauri installers for each, uploaded by `tauri-apps/tauri-action` to a **draft** GitHub release named "nanoTunnel vX.Y.Z" (Linux on Ubuntu 22.04 for older glibc → runs on more distros) |
| `android` | `ubuntu-22.04` | An **unsigned** APK, uploaded as a workflow artifact `android-apk` (not attached to the release) |
| `test` | `ubuntu-22.04` | `cargo test -p metrics-core -p ssh-core` |

4. Open the draft release on GitHub, check the files, and publish it by hand.
5. For Android, keep using the locally signed APK from `dev/sign-apk.sh` (the
   CI one is unsigned and the keystore must not be uploaded unless you
   deliberately set that up).

The workflow can also be started by hand (`workflow_dispatch`); with no tag,
`tauri-action` has no release to attach files to, so use a tag for real
releases. CI uses Rust `stable`, while local builds pin Rust 1.100.0. A first
`keeper` job runs `dev/build-keeper.sh --no-docker` on Ubuntu and passes
`target/keeper/` as an artifact to the desktop and Android jobs, so every
installer embeds nt-keeper.

Without code signing, users will see warnings: Windows SmartScreen ("unknown
publisher"; choose "More info → Run anyway") and macOS Gatekeeper (right-click
→ Open, or `xattr -dr com.apple.quarantine /Applications/nanoTunnel.app`).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| A command in `dev/run.sh` can't reach `127.0.0.1:2222` ("connection refused") | Inside the default bridge network `127.0.0.1` is the container. Prefix with `NT_NET=host`. |
| `NT_IMAGE=nanotunnel-android ...` fails with "Unable to find image" | Build `nanotunnel-toolchain` first, then `docker build -t nanotunnel-android dev/android`. |
| App window blank/white | (a) The binary was built without the embedded frontend: build with `npm run tauri build`, not plain `cargo build --release`. (b) WebKitGTK rendering in containers/VMs or with some GPU drivers: set `WEBKIT_DISABLE_DMABUF_RENDERER=1` (and in a container also `LIBGL_ALWAYS_SOFTWARE=1`), as `dev/gui.sh`, `dev/test-installers.sh` and `docker/Dockerfile` do. Users seeing this on a real Linux desktop can launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1 nanotunnel-desktop`. |
| AppImage won't start, error mentions `libEGL` / `libGL` | The AppImage relies on the system's GPU driver libraries. Every normal desktop has them; minimal systems/containers need `libegl1 libgl1` (see `dev/test-installers.sh`). |
| AppImage complains about FUSE | Set `APPIMAGE_EXTRACT_AND_RUN=1` (dev/run.sh does), or install `libfuse2` on the user's system. |
| "Remember in the system keychain" checkbox missing | `secrets_available` returned false: no OS credential service. On Linux this needs a running, unlocked Secret Service (GNOME Keyring or KWallet); it is absent in containers, the GUI test harness and headless sessions. On Android it is not implemented yet. The app then asks for the password every time. |
| `HOST KEY CHANGED for host:port (known_hosts line N)` | Hard error by design. Find out why the key changed (reinstalled server? new IP owner? attack?). If legitimate, delete line N from the **app's** `known_hosts` (paths in PROJECT-STRUCTURE.md: Linux `~/.local/share/com.nanotunnel.app/known_hosts`, macOS `~/Library/Application Support/com.nanotunnel.app/known_hosts`, Windows `%APPDATA%\com.nanotunnel.app\known_hosts`), or `ssh-keygen -R '[host]:port' -f <that file>` (plain `host` for port 22). Reconnect and accept the new fingerprint. Editing `~/.ssh/known_hosts` does nothing; the app doesn't use it. |
| `HOST KEY TYPE CHANGED for host:port: a X key is already trusted …` | Also a hard error by design: the server no longer offers any key of the type you trusted (the client always asks for the trusted types first). An attacker offering only another key type looks exactly like this. If the server really dropped that key type, remove the line as for `HOST KEY CHANGED` and accept the new key. |
| Editor save fails "… was replaced or moved since it was opened" | The file (or a link on its path) now points somewhere else than when it was opened, e.g. another user swapped it for a symlink. Close the editor, check the file, reopen it. |
| Editor/download says "… is not a regular file" | The path is (or links to) a device, FIFO or socket, e.g. `/dev/zero`. Reading it would never end or would block the shared SFTP channel, so it is refused. |
| Same error in GUI tests after rebuilding the test sshd image | New host keys in the new image. `dev/run.sh ssh-keygen -R '[127.0.0.1]:2222' -f .cache/gui-home/.local/share/com.nanotunnel.app/known_hosts` (and/or `2223`). |
| Unknown-host prompt disappears and connect fails "was not trusted" | No answer within 120 s counts as "reject". Connect again. |
| "the jump server is not connected" | The profile has a jump server (`jumpVia`) that isn't connected. The UI normally connects it first; connect the jump server manually and retry. |
| `jump: <jump> could not reach host:port` | The jump server couldn't open a TCP connection to the target: wrong host/port (it is resolved **by the jump server**), firewall, or `AllowTcpForwarding no` on the jump server's sshd. |
| Servers suddenly disconnected together | Disconnecting a jump server also disconnects every server routed through it (by design). |
| "authentication failed" with the agent | The agent has no key the server accepts, or the right key is beyond the first 5 keys in the agent. Errors starting with `ssh agent:` mean no agent was found (`SSH_AUTH_SOCK` not set; on Windows, start the "OpenSSH Authentication Agent" service or Pageant). |
| Dashboard shows tier `exec_loop` | The server has no SFTP subsystem (or it can't read `/proc`). Works, but disks use one `df` per minute. |
| Dashboard stops updating with an error | Five failed samples in a row or the connection closed. Disconnect and reconnect. |
| Port forward shows "refused by server" | The server couldn't reach the target, or sshd has `AllowTcpForwarding no`. |
| Saving a file in the editor: "file is too large" / "not UTF-8 text" | Editor limit is 2 MiB of UTF-8 text. Download the file instead. |
| Upload fails "... already exists" | Uploads never overwrite. Rename or delete the remote file first. |
| Docker view: "permission denied … docker.sock" | The SSH user isn't in the `docker` group. On the server: `sudo usermod -aG docker $USER`, then disconnect and reconnect. nanoTunnel never uses `sudo` itself. |
| Logs view: a file or the journal says the user can't read it | Add the SSH user to the log groups: `sudo usermod -aG adm,systemd-journal $USER`, then reconnect. |
| Cron save: "Crontab changed on the server — reload" | Someone (or the alert install) changed the crontab since the view loaded it. Reload and redo the change; nothing was written. The previous versions are in `~/.nanotunnel/cron-backups/crontab.bak.*` on the server (older versions used `~/.ops/crontab.bak.*`; an alert reinstall moves them). |
| Cron or Alerts: "crontab is not installed on this server" | Install `cron` (Debian/Ubuntu) or `cronie` (RHEL/Fedora/Arch). On the test sshd see "Test SSH servers". |
| On-server alert test: "neither curl nor wget is installed" | Install `curl` (or `wget`) on the server. |
| No OS notification for an alert (toast shows) | The OS denied notification permission, or the plugin isn't available on that platform. In-app toasts and history still work. Alert settings → "Test notification" checks it. |
| In-app alerts silent while minimized | Expected for servers that only follow the global default: polling pauses when minimized. Set that server's mode to In app or Both explicitly (Alerts view) to keep 15 s polling, or use On server. |
| Disk alert never fires in app | In-app disk checks only get data while that server's Dashboard is open (disks are sampled every 60 s in foreground only). Use On server mode for disks. |
| "nt-keeper not built (run dev/build-keeper.sh)" | The app was built without `target/keeper/`. Run `dev/build-keeper.sh`, then rebuild the app. |
| Styled shell install: "… failed verification (SHA-256 …)" for oh-my-zsh | GitHub regenerated the codeload tarball of the pinned commit, so its hash changed. Check the new file, then update `OMZ` (sha256, size) in `crates/ssh-core/src/nthome.rs`. For oh-my-posh compare with the release's `checksums.txt`. |
| Styled shell install: "could not download … (is this computer online?)" | The **app's** computer downloads oh-my-posh / oh-my-zsh (the server needs no internet). Check its network/proxy. Verified files are kept in `<app data>/cache/nthome`. |
| "persistent sessions/styled shell need a Linux server (x86_64, aarch64, armv7)" | `uname -sm` reported another OS or architecture. Use tmux/screen there. |
| Setting up nanoTunnel on a server hangs ~10 s before anything happens | The server has no SFTP subsystem; detecting that waits for the russh-sftp init timeout. The exec fallback then works normally. |
| Styled shell shows the old prompt or no oh-my-posh | Your own rc runs a prompt nanoTunnel doesn't neutralise. Guard it with `[ -z "$NANOTUNNEL_SHELL" ] && …`, or untick "load my rc" in Shell look. Open tabs keep their shell: open a new tab after changing the look. |
| An "are you sure?" was skipped, or a dialog never appeared | Someone used `window.confirm` / `alert` / `prompt`. In the Tauri webview they are not real dialogs (WebKitGTK returns "yes" without showing anything). Use `ask()` from `src/ask.ts` (native dialog, capability `dialog:allow-message`). |
| Android: anything | Untested on a real device (no KVM here, so no emulator). Expect gaps: no keychain, no SSH agent, file downloads likely fail (needs the Storage Access Framework). |
| Android build or `dev/sign-apk.sh` can't find SDK platform 37 / `build-tools/37.0.0` | Your `nanotunnel-android` image predates the SDK bump (it used to install platform 34). Rebuild it: `docker build -t nanotunnel-android dev/android`. The SDK level must match in all of: `compileSdk`/`targetSdk` in `src-tauri/gen/android/app/build.gradle.kts`, `sdkmanager` in `dev/android/Dockerfile`, the setup-android `packages:` list in `.github/workflows/release.yml`, and `BT=` in `dev/sign-apk.sh`. |

## Current status and known gaps

From the README roadmap and the code:

| Done | Not done |
|---|---|
| Terminal with password/key auth, TOFU host keys, multiple shells per connection | Android: keychain, file downloads via Storage Access Framework (touch key bar exists) |
| Agentless dashboard, adaptive polling (foreground/background/paused) | Remote (`-R`) and dynamic/SOCKS (`-D`) forwarding |
| OS keychain for passwords/passphrases (desktop) | Docker through the socket over `direct-streamlocal` (Docker uses the `docker` CLI over exec instead) |
| Import from `~/.ssh/config` | Code signing and auto-update (needs Apple/Windows certificates) |
| SFTP file manager: browse, upload/download, rename, delete (non-recursive), mkdir, edit text | AI assistant with per-command approval |
| Linux installers (.deb/.rpm/AppImage), signed Android APK, release workflow | Windows/macOS builds never run (no GitHub repo yet) |
| Local port forwarding, saved per server, live counters | Android never run on a device (notifications there untested too) |
| SSH agent login (Linux/macOS `SSH_AUTH_SOCK`; Windows OpenSSH agent, then Pageant) | Saved tunnels are not auto-started on connect |
| Jump hosts (`jumpVia`, chains allowed; probes `agent_probe`, `jump_probe`) | Agent login on Android (no agent there) |
| System view: inventory, listening ports, interfaces, processes (kill), systemd services (status only) | Starting/stopping systemd services from the UI |
| Docker view: containers (start/stop/restart/pause/remove, logs, follow, inspect, shell), stats, images, compose up/down/restart/pull, volumes/networks | Docker, journal, systemd parts not testable on the test sshd (not in its image) |
| Logs view: `/var/log` tail/follow over SFTP, systemd journal view and `journalctl -f` follow, download | Cron daemon and `curl` not in the test sshd image (see "Test SSH servers") |
| Cron view: edit user crontab with backups and conflict check, run now, system jobs (read-only), systemd timers | No `sudo`: root's crontab, other users' jobs, root-only logs and `docker` without group membership are out of reach |
| Alerts: in-app rules + OS notifications, opt-in on-server script via cron to Slack/Telegram/webhook (probes `alerts_probe`, `cron_probe`) | Alerts: if a server is removed while disconnected, its on-server script stays (nanoTunnel warns) |
| nanoTunnel home `~/.nanotunnel`: everything on a server in one folder, one-click removal, legacy `~/.ops` migration (probe `nthome_probe`) | oh-my-zsh is pinned to a codeload tarball hash; if GitHub regenerates it, installs fail verification until `OMZ` is updated |
| Persistent sessions via nanoTunnel's own `nt-keeper` (tmux/screen fallback; probes `keeper_probe`, `persist_probe`) | nt-keeper: primary screen not replayable while an alt-screen app runs; no reflow on width change; environment comes from the first attach |
| Styled shell (zsh + oh-my-zsh + oh-my-posh, bash fallback; user rc files loaded first) | Servers without SFTP: ~10 s delay detecting that before the exec fallback |
| Native confirmations via `ask()` (all 20 former `window.confirm` call sites) | `prompt()` still used in `FileManager.tsx` (New folder, Rename) and `alert()` in `App.tsx` (import error): probably broken the same way in the webview |

Other things to know:

* No git commits and no remote yet; all files are staged.
* No frontend tests; Rust unit tests cover `metrics-core` parsing/maths and
  pure helpers in `ssh-core` (including the cron, docker, logs, sysinfo and
  alerts parsers, the alert script/install commands against a fake
  `crontab`, and the `nthome` status/upload scripts), plus `nt-keeper`'s
  protocol and redraw. End-to-end checks are the probe examples and
  `dev/gui.sh` screenshots, both run by hand.
* The CI workflow runs Rust tests only (no typecheck, clippy or probes).
