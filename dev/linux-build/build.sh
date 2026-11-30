#!/usr/bin/env bash
# Usage: dev/linux-build/build.sh [cargo args...]   (default: build the desktop app with embedded frontend)
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
docker build -q -t ops-linux-build "$root/dev/linux-build" >/dev/null
args=("$@"); [ ${#args[@]} -eq 0 ] && args=(build -p ops-desktop --features tauri/custom-protocol)
docker run --rm -u "$(id -u):$(id -g)" --network host \
  -e HOME=/tmp -e CARGO_HOME="$HOME/.cargo" -e RUSTUP_HOME="$HOME/.rustup" -e CARGO_TARGET_DIR=/work/target/linux-docker \
  -v "$HOME/.cargo:$HOME/.cargo" -v "$HOME/.rustup:$HOME/.rustup" -v "$root:/work" -w /work \
  ops-linux-build "$HOME/.cargo/bin/cargo" "${args[@]}"
