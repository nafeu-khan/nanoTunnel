#!/usr/bin/env bash
# Run any command inside the nanoTunnel toolchain container, as your user, on this project.
#   dev/run.sh cargo test
#   dev/run.sh npm run tauri build
# Resource-capped and low priority so it never disturbs other services on the host.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
# Settings: NT_IMAGE, NT_CPUS, NT_MEM, NT_NET, NT_DOCKER_ARGS (the old OPS_* names still work for now).
image="${NT_IMAGE:-${OPS_IMAGE:-nanotunnel-toolchain}}"
cpus="${NT_CPUS:-${OPS_CPUS:-4}}"
if [ "$image" = nanotunnel-toolchain ]; then docker build -q -t nanotunnel-toolchain "$root/dev/toolchain" >/dev/null; fi
mkdir -p "$root/.cache/cargo" "$root/.cache/home"
tty=(); [ -t 0 ] && tty=(-it)
exec docker run --rm "${tty[@]}" -u "$(id -u):$(id -g)" \
  --cpus "$cpus" --memory "${NT_MEM:-${OPS_MEM:-6g}}" --cpu-shares 256 \
  --network "${NT_NET:-${OPS_NET:-bridge}}" ${NT_DOCKER_ARGS:-${OPS_DOCKER_ARGS:-}} \
  -e HOME=/work/.cache/home -e CARGO_HOME=/work/.cache/cargo -e CARGO_TARGET_DIR=/work/target/toolchain \
  -e APPIMAGE_EXTRACT_AND_RUN=1 -e KS_PASS -e KEYSTORE -e CARGO_BUILD_JOBS="$cpus" \
  -v "$root:/work" -w /work "$image" nice -n 10 "$@"
