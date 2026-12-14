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
   `nanotunnel-sshd-a`, `nanotunnel-sshd-b`, the throwaway `nanotunnel-telnetd` and `nanotunnel-ftpd`, the short-lived `dev/run.sh` containers, and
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

The streaming exec behind "Run on servers" has a live test against both dev servers
(:2222 and :2223, see Test SSH servers); without `NT_TEST_SSHD` it is skipped:

```bash
NT_NET=host NT_TEST_SSHD=127.0.0.1 NT_DOCKER_ARGS="-e NT_TEST_SSHD" dev/run.sh cargo test -p ssh-core broadcast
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

### Telnet and serial live tests

Both live tests are plain unit tests that skip themselves unless their environment
variables are set, so `cargo test` never needs these containers.

```bash
# Telnet: busybox telnetd with /bin/login in a throwaway alpine container (127.0.0.1:2323)
docker run -d --name nanotunnel-telnetd -p 127.0.0.1:2323:23 alpine:3.20 sh -c \
  'apk add --no-cache busybox-extras >/dev/null && adduser -D -s /bin/sh tuser && echo "tuser:tpass123" | chpasswd \
   && echo "PS1=\"\$ \"; export PS1" > /home/tuser/.profile && exec telnetd -F -p 23 -l /bin/login'
# Run the test inside that container's network (its telnetd is 127.0.0.1:23 there):
# auto-login, then `stty size` must show the NAWS size (33 101).
NT_NET=container:nanotunnel-telnetd \
NT_DOCKER_ARGS="-e NT_TELNET_ADDR=127.0.0.1:23 -e NT_TELNET_USER=tuser -e NT_TELNET_PASS=tpass123" \
  dev/run.sh cargo test -p nanotunnel-desktop --lib -- telnet::tests::live
docker rm -f nanotunnel-telnetd
```

busybox telnetd never asks for the terminal type, so `$TERM` stays empty there; TTYPE is
covered by the unit tests.

Serial: the toolchain image has no socat, so build the test binary with dev/run.sh and run
it in a throwaway copy of the toolchain image that installs socat and makes a pty pair:

```bash
bin=$(dev/run.sh cargo test -p nanotunnel-desktop --lib --no-run 2>&1 | sed -n 's/.*(\(target[^)]*\)).*/\1/p')
docker run --rm --name nanotunnel-serialtest -v "$PWD:/work:ro" -w /work nanotunnel-toolchain bash -c "
  apt-get update -qq && apt-get install -y -qq socat >/dev/null
  socat -d -d pty,raw,echo=0 pty,raw,echo=0 2>/tmp/s.log & sleep 2
  a=\$(grep -o '/dev/pts/[0-9]*' /tmp/s.log | sed -n 1p); b=\$(grep -o '/dev/pts/[0-9]*' /tmp/s.log | sed -n 2p)
  NT_SERIAL_PTY=\$a NT_SERIAL_PEER=\$b ./$bin serial::"
```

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

# Remote (-R) + SOCKS (-D) forwarding and drop detection (HTTP request out over SOCKS, back in over -R;
# kills its own sshd process on the server to simulate a drop). Skipped without NT_TEST_SSH.
NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222" dev/run.sh cargo test -p ssh-core --test connectivity

# SSH key manager: install (twice), list, key login, refuse removing the session's key, remove.
# Both dev servers: :2222 uses SFTP, :2223 the exec fallback. Only touches the lines it adds.
NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222,127.0.0.1:2223" dev/run.sh cargo test -p ssh-core --test authkeys_live

# Bulk file actions in a temp folder under /tmp: recursive delete (SFTP walk, rm -rf exec path; a link to
# a folder outside the tree must survive), refused targets (/, home, ..), move, multi-download.
# :2223 (no SFTP) checks the exec fallback.
NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_SSH=127.0.0.1:2222,127.0.0.1:2223" dev/run.sh cargo test -p ssh-core --test files_bulk_live

# Reconnect with the app's backoff: start it, then restart the server while it waits.
# Use a throwaway container so other test runs on :2222 are not cut off:
#   docker run -d --name nanotunnel-sshd-c -p 127.0.0.1:2232:22 nanotunnel-dev-sshd
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example reconnect_probe -- 127.0.0.1 2232 dev dev
#   (other shell) docker restart nanotunnel-sshd-c ; afterwards: docker rm -f nanotunnel-sshd-c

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

# sudo + admin (service action, du, updates, firewall). Needs sudo in nanotunnel-sshd-a: it was
# set up in the RUNNING container only (re-do after dev/sshd/run.sh recreates it):
#   docker exec nanotunnel-sshd-a sh -c 'apt-get update && apt-get install -y sudo &&
#     echo "dev ALL=(ALL) ALL" > /etc/sudoers.d/nanotunnel-dev && chmod 440 /etc/sudoers.d/nanotunnel-dev'
# The 5th argument is the sudo password (tests a wrong one first); --refresh also runs apt-get update.
# NOPASSWD: write "dev ALL=(ALL) NOPASSWD: ALL" to that file (then put it back). :2223 has no sudo (mode missing).
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example sudo_probe -- 127.0.0.1 2222 dev dev dev

# Persistent shells (tmux/screen): no-tool message, survive close + disconnect, reattach, kill.
# Needs tmux/screen in nanotunnel-sshd-a: they were apt-installed into the RUNNING container only
# (docker exec nanotunnel-sshd-a apt-get install -y tmux screen); recreating the container drops them.
# nanotunnel-sshd-b stays bare to test the "neither tmux nor screen" path.
# The attach script prefers nt-keeper: if ~/.nanotunnel/bin/nt-keeper exists on the server
# (left by --keep below, or by the app), this probe exercises the keeper instead of tmux/screen.
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example persist_probe -- 127.0.0.1 2222 dev dev

# Rename + preview (whatever tool the server has; --expect fails on another one): create, peek,
# rename while a terminal is attached, peek the new name, kill. Keeper path: install it first
# (keeper_probe ... --keep on :2223), then remove ~/.nanotunnel afterwards. tmux path: :2222.
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example persist_rename_probe -- 127.0.0.1 2223 dev dev --expect nanotunnel
NT_NET=host dev/run.sh cargo run -q -p ssh-core --example persist_rename_probe -- 127.0.0.1 2222 dev dev --expect tmux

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
3. Secrets: the workflow uses the automatic `GITHUB_TOKEN` and sets
   `permissions: contents: write` itself. For the auto-updater add, under
   repository Settings → Secrets and variables → Actions:
   * `TAURI_SIGNING_PRIVATE_KEY`: the contents of `.cache/updater.key`
   * `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: the contents of `.cache/updater.key.pass`

   Without them releases still build, but with no update files and no
   `latest.json`, so installed apps never see the release. Code-signing secrets
   are listed as comments in the workflow; see "Code signing" below.

Each release:

1. Commit and push. The version comes from the tag: the workflow writes `v1.2.3` into
   `tauri.conf.json` and `package.json` before building (use plain `vX.Y.Z`; Windows MSI
   rejects pre-release suffixes). Each tag must be higher than the last, or the in-app
   updater won't offer it.
2. Tag and push the tag: `git tag v0.1.1 && git push origin v0.1.1`.
3. The workflow runs three jobs:

| Job | Runs on | Produces |
|---|---|---|
| `desktop` | `ubuntu-22.04`, `windows-latest`, `macos-latest` (aarch64), `macos-latest` (x86_64) | Tauri installers for each, uploaded by `tauri-apps/tauri-action` to a **draft** GitHub release named "nanoTunnel vX.Y.Z" (Linux on Ubuntu 22.04 for older glibc → runs on more distros) |
| `android` | `ubuntu-22.04` | The APK as workflow artifact `android-apk`: unsigned, plus a signed `nanoTunnel_android_universal.apk` when the signing secrets are set (below) |
| `android-release` | `ubuntu-22.04` | Tag builds only: attaches the signed APK to the draft release (skipped with a warning when there is no signed APK) |
| `test` | `ubuntu-22.04` | `cargo test -p metrics-core -p ssh-core` |

4. Open the draft release on GitHub, check the files, and publish it by hand. Leave
   **"Set as a pre-release" unticked**: the updater reads `releases/latest/download/latest.json`,
   and GitHub's "latest" skips pre-releases. `latest.json` and the `.sig` files only appear
   when the `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets are set.
5. For Android, either keep using the locally signed APK from `dev/sign-apk.sh`,
   or let CI sign it by adding two repository secrets (Settings → Secrets and
   variables → Actions). This puts your signing key on GitHub, so only do it
   deliberately:
   * `ANDROID_KEYSTORE_B64`: output of `base64 -w0 .cache/android-release.jks`
   * `ANDROID_KS_PASS`: contents of `.cache/android-ks-pass`

   With both set, CI signs with the same key as `dev/sign-apk.sh` (so phones
   accept it as an update) and attaches `nanoTunnel_vX.Y.Z_android_universal.apk`
   to the draft release. Without them, the CI APK stays unsigned.

The workflow can also be started by hand (`workflow_dispatch`); with no tag,
`tauri-action` has no release to attach files to, so use a tag for real
releases. CI uses Rust `stable`, while local builds pin Rust 1.100.0. A first
`keeper` job runs `dev/build-keeper.sh --no-docker` on Ubuntu and passes
`target/keeper/` as an artifact to the desktop and Android jobs, so every
installer embeds nt-keeper.

Without code signing, users will see warnings: Windows SmartScreen ("unknown
publisher"; choose "More info → Run anyway") and macOS Gatekeeper (right-click
→ Open, or `xattr -dr com.apple.quarantine /Applications/nanoTunnel.app`).

### Auto-update (desktop)

The app checks `https://github.com/nafeu-khan/nanoTunnel/releases/latest/download/latest.json`
(Settings → Updates; optionally once a day at startup, on by default). That is one
request to GitHub, never to the managed servers. Code: `src-tauri/src/updater.rs`,
`src/updater.tsx`; config `plugins.updater` in `src-tauri/tauri.conf.json`.

* **Signing key.** Updates are verified with a minisign key pair, separate from
  any OS code signing. The public key is `plugins.updater.pubkey`. The private key
  was generated in Docker with
  `dev/run.sh npx tauri signer generate --ci -w .cache/updater.key -p "<password>"`
  and lives in `.cache/updater.key` (password in `.cache/updater.key.pass`,
  public key in `.cache/updater.key.pub`). Like the Android keystore it is
  git-ignored and must be **backed up off this machine**: if it is lost, already
  installed apps can never accept another update (a new key means a new pubkey,
  which only reaches users through a manual reinstall).
* **CI.** `release.yml` passes the two secrets above, adds
  `--config src-tauri/tauri.updater.conf.json` (sets `bundle.createUpdaterArtifacts`)
  only when the key secret exists, and sets `includeUpdaterJson: true`, so
  tauri-action uploads the `.sig` files and `latest.json` to the release.
  `latest/download/` only resolves to a **published** release (not a draft or
  pre-release), so users see an update once you publish the draft.
* **Local signed build** (optional): `dev/run.sh bash -c 'TAURI_SIGNING_PRIVATE_KEY="$(cat .cache/updater.key)"
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$(cat .cache/updater.key.pass)" npm run tauri build --
  --bundles appimage --config src-tauri/tauri.updater.conf.json'`. Plain local builds don't
  need the key (`createUpdaterArtifacts` is not in `tauri.conf.json`).
* **Linux.** The updater can only replace an **AppImage** (detected by the
  `APPIMAGE` variable). For `.deb`/`.rpm` installs the app still says a new
  version exists but shows "update it with your package manager" instead of
  "Download and restart". Windows (NSIS/MSI, passive installer) and macOS are
  supported. Android has no in-app updater (new APK from the releases page).

### Code signing (Windows, macOS)

No certificates exist yet; nothing below has been set up or tried. The env lines are
commented out in `release.yml` (`tauri-action` step).

**macOS: Developer ID + notarization** (needs an Apple Developer Program membership):

| Secret | What |
|---|---|
| `APPLE_CERTIFICATE` | base64 of the exported "Developer ID Application" certificate + key (`.p12`): `base64 -i cert.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | password chosen when exporting the `.p12` |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | Apple ID email used for notarization |
| `APPLE_PASSWORD` | an app-specific password for that Apple ID (appleid.apple.com) |
| `APPLE_TEAM_ID` | the 10-character team id |

(An App Store Connect API key, `APPLE_API_ISSUER`/`APPLE_API_KEY`/`APPLE_API_KEY_PATH`,
can replace `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID`.) Then uncomment the macOS
matrix entries and the `APPLE_*` lines. Tauri signs and notarizes during the build.

**Windows: Authenticode.** Either:

* **Azure Trusted Signing** (cheapest current option; needs an Azure account and a
  verified identity): create a Trusted Signing account + certificate profile and
  an app registration with the "Trusted Signing Certificate Profile Signer" role,
  add `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` as secrets,
  install the signing tool in the workflow (e.g. `cargo install trusted-signing-cli`)
  and set `bundle.windows.signCommand` to
  `trusted-signing-cli -e <endpoint> -a <account> -c <profile> -d nanoTunnel %1`; or
* **an OV/EV code-signing certificate** from a CA: these now ship on a hardware
  token or cloud HSM, so signing goes through the vendor's tool via
  `bundle.windows.signCommand` (a `.pfx` with `certificateThumbprint` only works if
  the vendor still issues exportable certificates).

Signing removes the "unknown publisher" text; SmartScreen reputation still builds
up over downloads (EV certificates no longer skip that).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| A command in `dev/run.sh` can't reach `127.0.0.1:2222` ("connection refused") | Inside the default bridge network `127.0.0.1` is the container. Prefix with `NT_NET=host`. |
| `NT_IMAGE=nanotunnel-android ...` fails with "Unable to find image" | Build `nanotunnel-toolchain` first, then `docker build -t nanotunnel-android dev/android`. |
| Android build: `Downloading https://services.gradle.org/... failed: timeout (10000ms)` | Java tries IPv6 first and the Docker network has none. The `nanotunnel-android` image sets `JAVA_TOOL_OPTIONS=-Djava.net.preferIPv4Stack=true`; rebuild an older image with `docker build -t nanotunnel-android dev/android`. |
| App window blank/white | (a) The binary was built without the embedded frontend: build with `npm run tauri build`, not plain `cargo build --release`. (b) WebKitGTK rendering in containers/VMs or with some GPU drivers: set `WEBKIT_DISABLE_DMABUF_RENDERER=1` (and in a container also `LIBGL_ALWAYS_SOFTWARE=1`), as `dev/gui.sh`, `dev/test-installers.sh` and `docker/Dockerfile` do. Users seeing this on a real Linux desktop can launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1 nanotunnel-desktop`. |
| AppImage won't start, error mentions `libEGL` / `libGL` | The AppImage relies on the system's GPU driver libraries. Every normal desktop has them; minimal systems/containers need `libegl1 libgl1` (see `dev/test-installers.sh`). |
| AppImage complains about FUSE | Set `APPIMAGE_EXTRACT_AND_RUN=1` (dev/run.sh does), or install `libfuse2` on the user's system. |
| "Remember in the system keychain" checkbox missing | `secrets_available` returned false: no OS credential service. On Linux this needs a running, unlocked Secret Service (GNOME Keyring or KWallet); it is absent in containers, the GUI test harness and headless sessions. On Android it uses the AndroidKeyStore (`SecureStore.kt`); false there means the keystore failed (see `adb logcat -s nanoTunnel`). The app then asks for the password every time. |
| Terminal shows `~/.nanotunnel/shell/start.sh: 13: Syntax error: word unexpected (expecting "in")` and the session ends | The launcher was installed by a Windows build made before the CRLF fix: a Windows checkout gave the embedded scripts CRLF line endings. Fixed by `.gitattributes` (`eol=lf`) and by stripping `\r` before upload (`with_newline` in nthome.rs). Current builds detect a damaged launcher (`sh -n`), print a "nanoTunnel shell could not start" line and fall back to the login shell; press **Update/Repair** in Look to rewrite the files. |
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
| AI helper: "The key was not saved" / "API key was rejected" / "Rate limit reached" / "Could not reach api.anthropic.com" | The key is checked with one `GET /v1/models` before it is saved; a 401 means a wrong or revoked key (create a new one in the Anthropic Console). Rate limits and billing belong to the user's Anthropic account; the message shows the wait from `retry-after`. "Could not reach" = no internet or a proxy (the app calls api.anthropic.com directly, rustls with bundled roots). "Model not found": pick another model in Settings → AI helper. The key is in the keychain under service `com.nanotunnel.app.ai`; "Remove key" deletes it. Not available on Android/iOS yet (no keychain entry there). Unit tests: `dev/run.sh cargo test -p nanotunnel-desktop ai::`. |
| An "are you sure?" was skipped, or a dialog never appeared | Someone used `window.confirm` / `alert` / `prompt`. In the Tauri webview they are not real dialogs (WebKitGTK returns "yes" without showing anything). Use `ask()` from `src/ask.ts` (native dialog, capability `dialog:allow-message`). |
| Android: anything | Untested on a real device (no KVM here, so no emulator). Expect gaps: no SSH agent. Saved passwords (AndroidKeyStore) and File manager downloads (system "save as" picker / Downloads folder) are built but never run on a device. Downloads from the Logs and Docker views and the terminal's "Save output" still write by path and will likely fail there. |
| Android build or `dev/sign-apk.sh` can't find SDK platform 37 / `build-tools/37.0.0` | Your `nanotunnel-android` image predates the SDK bump (it used to install platform 34). Rebuild it: `docker build -t nanotunnel-android dev/android`. The SDK level must match in all of: `compileSdk`/`targetSdk` in `src-tauri/gen/android/app/build.gradle.kts`, `sdkmanager` in `dev/android/Dockerfile`, the setup-android `packages:` list in `.github/workflows/release.yml`, and `BT=` in `dev/sign-apk.sh`. |

### Test FTP / FTPS server (dev/ftpd)

A throwaway vsftpd (Alpine) with a self-signed certificate (CN `nanotunnel-ftpd`),
user `dev`, password `dev`, bound to `127.0.0.1` only:

```bash
dev/ftpd/run.sh
#   nanotunnel-ftpd → 127.0.0.1:2121  plain FTP and explicit FTPS (AUTH TLS)
#                     127.0.0.1:2990  implicit FTPS
#                     passive data ports 127.0.0.1:30000-30009
NT_NET=host NT_DOCKER_ARGS="-e NT_TEST_FTP=127.0.0.1" dev/run.sh cargo test -p ssh-core --test ftp_live
docker rm -f nanotunnel-ftpd          # remove it when done
```

`ftp_live` covers, for each of plain / explicit / implicit: list, upload (binary-safe,
no overwrite), download, resumed download and upload (REST), editor load/save, rename,
`SITE CHMOD`, mkdir, folder download, move, recursive delete (and the refused targets),
the wrong-password error, and the certificate flow (self-signed cert refused until its
fingerprint is trusted; "once" not written to disk, "always" written to `ftps_trusted`
and per host:port). The container runs with `--init` and both vsftpd listeners in the
background: with vsftpd as PID 1 it crashed (segfault) after the first sessions.
vsftpd keeps its default `require_ssl_reuse=YES`, which the client passes (the data
connections reuse the control connection's TLS session). Active mode is not covered:
from a container the server can't connect back to `127.0.0.1`. The FTP Unix/DOS/MLSD
listing parsers have unit tests (`cargo test -p ssh-core ftp::`).

## Current status and known gaps

From the README roadmap and the code:

| Done | Not done |
|---|---|
| Terminal with password/key auth, TOFU host keys, multiple shells per connection | Android: keystore secrets and SAF downloads are built but untested on a device; Logs/Docker downloads still by path |
| Agentless dashboard, adaptive polling (foreground/background/paused) | Remote (`-R`) and dynamic/SOCKS (`-D`) forwarding |
| OS keychain for passwords/passphrases (desktop) | Docker through the socket over `direct-streamlocal` (Docker uses the `docker` CLI over exec instead) |
| Import from `~/.ssh/config` | Code signing (needs Apple/Windows certificates); auto-update is wired but has never run (needs the GitHub secrets and a published release) |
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
