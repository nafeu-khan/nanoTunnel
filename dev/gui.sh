#!/usr/bin/env bash
# GUI test harness: runs the app on a virtual display inside the toolchain container.
#   dev/gui.sh start [binary]     launch (default: release build), host network for test servers
#                                 AGENT_KEY=path/in/repo also starts an ssh-agent holding that key
#   dev/gui.sh do '<shell>'       run xdotool etc. inside; helper `c X Y` = reliable click
#   dev/gui.sh shot NAME          screenshot -> target/gui-shots/NAME.png
#   dev/gui.sh log | stop
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; name=nanotunnel-gui-test
case "${1:-}" in
  start)
    bin="${2:-target/toolchain/release/nanoTunnel}"
    docker rm -f $name >/dev/null 2>&1 || true
    mkdir -p "$root/.cache/gui-home" "$root/target/gui-shots"
    docker run -d --name $name -u "$(id -u):$(id -g)" --network host --cpus 2 --memory 2g --cpu-shares 256 --shm-size 256m \
      -e HOME=/work/.cache/gui-home -e DISPLAY=:77 -e NO_AT_BRIDGE=1 -e WEBKIT_DISABLE_DMABUF_RENDERER=1 -e LIBGL_ALWAYS_SOFTWARE=1 -e AGENT_KEY="${AGENT_KEY:-}" \
      -v "$root:/work" -w /work nanotunnel-toolchain \
      bash -c "Xvfb :77 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 & sleep 1; openbox >/dev/null 2>&1 & sleep 0.5; if [ -n \"\$AGENT_KEY\" ]; then eval \$(ssh-agent -s) >/dev/null; ssh-add -q \"\$AGENT_KEY\"; fi; exec dbus-run-session -- $bin >/work/.cache/gui-home/app.log 2>&1" >/dev/null
    for _ in $(seq 30); do docker exec $name xdotool search --name '^nanoTunnel$' >/dev/null 2>&1 && break; sleep 1; done
    docker exec $name sh -c 'W=$(xdotool search --name "^nanoTunnel$" | head -1); xdotool windowmove $W 0 0 windowsize $W 1280 780'; sleep 3 ;;
  do)
    docker exec $name bash -c 'c(){ xdotool mousemove $(($1-25)) $(($2+15)); sleep 0.15; xdotool mousemove $1 $2; sleep 0.15; xdotool click 1; sleep 0.3; }; t(){ xdotool type --delay 50 "$1"; }; k(){ xdotool key "$@"; }; '"$2" ;;
  shot) docker exec $name import -window root "/work/target/gui-shots/$2.png" ;;
  log) docker exec $name tail -20 /work/.cache/gui-home/app.log ;;
  stop) docker rm -f $name >/dev/null ;;
  *) sed -n 2,7p "$0"; exit 2 ;;
esac
