//! Embeds the static `nt-keeper` binaries (built by `dev/build-keeper.sh` into
//! `target/keeper/<arch>/nt-keeper`) so the app can install them on servers.
//! A missing binary becomes an empty placeholder: the crate still compiles and
//! installing the keeper fails at run time with "nt-keeper not built".
//! `NT_KEEPER_DIR` overrides the directory (e.g. for CI).

use std::path::PathBuf;

const ARCHES: [&str; 3] = ["x86_64", "aarch64", "armv7"];

fn main() {
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let dir = match std::env::var_os("NT_KEEPER_DIR") {
        Some(d) => PathBuf::from(d),
        None => manifest.join("../../target/keeper"),
    };
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    println!("cargo:rerun-if-env-changed=NT_KEEPER_DIR");
    for arch in ARCHES {
        let src = dir.join(arch).join("nt-keeper");
        // A missing path keeps the build script "dirty", so a keeper built
        // later is picked up without touching this file.
        println!("cargo:rerun-if-changed={}", src.display());
        let bytes = std::fs::read(&src).unwrap_or_default();
        std::fs::write(out.join(format!("nt-keeper-{arch}")), bytes).expect("write OUT_DIR");
    }
}
