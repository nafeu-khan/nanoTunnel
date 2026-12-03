#!/usr/bin/env bash
# Builds nt-keeper (the tiny server-side session keeper) as small static musl
# binaries for x86_64, aarch64 and armv7, inside the toolchain container.
#   dev/build-keeper.sh               (in the toolchain container, the normal way)
#   dev/build-keeper.sh --no-docker   (directly on this machine: CI runners only; needs
#                                      the three rustup musl targets and `file`)
# Output: target/keeper/{x86_64,aarch64,armv7}/nt-keeper + target/keeper/SHA256SUMS
# Linking uses rustup's rust-lld with the musl CRT objects that ship with the
# rustup musl targets (no C cross compiler needed). Profile: [profile.keeper]
# in the workspace Cargo.toml (opt-level z, LTO, strip, panic=abort, 1 CGU).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
script='
set -euo pipefail
out="$KEEPER_OUT"
mkdir -p "$out"
for pair in x86_64:x86_64-unknown-linux-musl aarch64:aarch64-unknown-linux-musl armv7:armv7-unknown-linux-musleabihf; do
  arch=${pair%%:*}; triple=${pair#*:}
  T=$(echo "$triple" | tr a-z- A-Z_)
  echo "== $arch ($triple)"
  env "CARGO_TARGET_${T}_LINKER=rust-lld" \
      "CARGO_TARGET_${T}_RUSTFLAGS=-C link-self-contained=yes -C target-feature=+crt-static" \
      cargo build -q -p nt-keeper --profile keeper --target "$triple"
  mkdir -p "$out/$arch"
  install -m 0755 "$CARGO_TARGET_DIR/$triple/keeper/nt-keeper" "$out/$arch/nt-keeper"
done
cd "$out"
sha256sum x86_64/nt-keeper aarch64/nt-keeper armv7/nt-keeper > SHA256SUMS
echo
for arch in x86_64 aarch64 armv7; do
  printf "%-8s %8s bytes  %s\n" "$arch" "$(stat -c %s $arch/nt-keeper)" "$(file -b $arch/nt-keeper | cut -d, -f1-5)"
  f=$(file -b $arch/nt-keeper)
  case "$arch:$f" in
    x86_64:*x86-64*|aarch64:*aarch64*|armv7:*ARM,*) ;;
    *) echo "wrong architecture for $arch: $f" >&2; exit 1 ;;
  esac
  case "$f" in *"statically linked"*|*"static-pie linked"*) ;; *) echo "$arch is not static: $f" >&2; exit 1 ;; esac
done
echo
cat SHA256SUMS
'
if [ "${1:-}" = "--no-docker" ]; then
  cd "$root"
  export KEEPER_OUT="$root/target/keeper" CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/target}"
  exec bash -c "$script"
fi
exec env NT_DOCKER_ARGS="${NT_DOCKER_ARGS:-${OPS_DOCKER_ARGS:-}} -e KEEPER_OUT=/work/target/keeper" "$root/dev/run.sh" bash -c "$script"
