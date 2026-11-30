#!/usr/bin/env bash
set -euo pipefail
Xvfb "$DISPLAY" -screen 0 "$SCREEN" -nolisten tcp >/tmp/xvfb.log 2>&1 &
sleep 1
openbox >/tmp/openbox.log 2>&1 &

# VNC listens only inside the container; the browser reaches it through websockify.
vnc_auth=(-nopw)
if [ -n "${VNC_PASSWORD:-}" ]; then
  x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null 2>&1
  vnc_auth=(-rfbauth /tmp/vncpass)
fi
x11vnc -display "$DISPLAY" -localhost -forever -shared -quiet "${vnc_auth[@]}" >/tmp/x11vnc.log 2>&1 &
websockify --web /usr/share/novnc 6080 localhost:5900 >/tmp/websockify.log 2>&1 &

# Restart the app if its window is closed.
while true; do
  dbus-run-session -- ops-desktop || true
  sleep 1
done
