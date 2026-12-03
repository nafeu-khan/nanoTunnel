# Complete build/test toolchain for nanoTunnel. Nothing needs to be installed on the host.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential pkg-config curl wget file ca-certificates xz-utils git \
      libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
      xvfb openbox xdotool imagemagick fonts-dejavu-core dbus-x11 \
 && rm -rf /var/lib/apt/lists/*
# Node 22 LTS
RUN curl -fsSL https://nodejs.org/dist/v22.11.0/node-v22.11.0-linux-x64.tar.xz | tar -xJ -C /opt \
 && ln -s /opt/node-v22.11.0-linux-x64/bin/* /usr/local/bin/
# Rust (toolchain in the image; registry/target caches are mounted from the project's .cache/)
ENV RUSTUP_HOME=/opt/rustup PATH=/opt/cargo/bin:$PATH
RUN curl -sSf https://sh.rustup.rs | CARGO_HOME=/opt/cargo sh -s -- -y --profile minimal \
      --default-toolchain 1.100.0 --component clippy,rustfmt \
 && chmod -R a+rwX /opt/rustup /opt/cargo
# ssh-keygen / ssh-agent for the agent-auth tests
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
# Static musl targets for nt-keeper (the tiny server-side session keeper); linked with rust-lld.
RUN rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl armv7-unknown-linux-musleabihf \
 && chmod -R a+rwX /opt/rustup /opt/cargo
