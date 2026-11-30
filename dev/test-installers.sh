#!/usr/bin/env bash
# Installs the built Linux packages into fresh containers (like a user's clean machine),
# launches the app on a virtual display and saves a screenshot of each.
#   dev/test-installers.sh [out-dir]
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/target/installer-tests}"; mkdir -p "$out"
b="$root/target/toolchain/release/bundle"
deb=$(ls "$b"/deb/*.deb | head -1); appimage=$(ls "$b"/appimage/*.AppImage | head -1)
cap=(--cpus 2 --memory 2g --cpu-shares 256 --shm-size 256m)

shot='Xvfb :0 -screen 0 1280x800x24 >/dev/null 2>&1 & sleep 1; export DISPLAY=:0 NO_AT_BRIDGE=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1;
  (dbus-run-session -- "$@" >/tmp/app.log 2>&1 &) ; sleep 12;
  import -window root /out/$NAME.png; echo "--- app log:"; tail -5 /tmp/app.log; pgrep -x ops-desktop >/dev/null && echo APP-RUNNING || echo APP-NOT-RUNNING; chown -R 1000:1000 /out'

echo "== .deb on clean Ubuntu 24.04 (apt resolves the package's declared dependencies)"
docker run --rm "${cap[@]}" -e NAME=deb -v "$deb:/pkg.deb:ro" -v "$out:/out" ubuntu:24.04 bash -c "
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq /pkg.deb xvfb imagemagick dbus-x11 >/dev/null 2>&1 && pkg=\$(dpkg-deb -f /pkg.deb Package); bin=\$(dpkg -L \$pkg | grep /usr/bin/ | head -1);
  echo installed: \$pkg \$(dpkg -s \$pkg | grep ^Version) binary \$bin;
  bash -c '$shot' _ \$bin"

echo "== AppImage on clean Ubuntu 24.04 (no WebKit installed: must be bundled)"
docker run --rm "${cap[@]}" -e NAME=appimage -e APPIMAGE_EXTRACT_AND_RUN=1 -v "$appimage:/app.AppImage:ro" -v "$out:/out" ubuntu:24.04 bash -c "
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb imagemagick dbus-x11 libegl1 libgl1 >/dev/null 2>&1;  # GPU driver libs every desktop has
  cp /app.AppImage /tmp/app && chmod +x /tmp/app && cd /tmp && bash -c '$shot' _ /tmp/app"
ls -la "$out"
