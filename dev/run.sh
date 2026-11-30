#!/usr/bin/env bash
# Run any command inside the Ops toolchain container, as your user, on this project.
#   dev/run.sh cargo test
#   dev/run.sh npm run tauri build
# Resource-capped and low priority so it never disturbs other services on the host.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="${OPS_IMAGE:-ops-toolchain}"
if [ "$image" = ops-toolchain ]; then docker build -q -t ops-toolchain "$root/dev/toolchain" >/dev/null; fi
mkdir -p "$root/.cache/cargo" "$root/.cache/home"
tty=(); [ -t 0 ] && tty=(-it)
exec docker run --rm "${tty[@]}" -u "$(id -u):$(id -g)" \
  --cpus "${OPS_CPUS:-4}" --memory "${OPS_MEM:-6g}" --cpu-shares 256 \
  --network "${OPS_NET:-bridge}" ${OPS_DOCKER_ARGS:-} \
  -e HOME=/work/.cache/home -e CARGO_HOME=/work/.cache/cargo -e CARGO_TARGET_DIR=/work/target/toolchain \
  -e APPIMAGE_EXTRACT_AND_RUN=1 -e KS_PASS -e KEYSTORE -e CARGO_BUILD_JOBS="${OPS_CPUS:-4}" \
  -v "$root:/work" -w /work "$image" nice -n 10 "$@"
