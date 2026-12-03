# Self-contained build + runtime for nanoTunnel. The host needs only Docker.
# The desktop app runs on a virtual display and is shown in your browser via noVNC.

# ---------- 1. frontend ----------
FROM node:22.11.0-bookworm-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

# ---------- 2. rust build ----------
FROM ubuntu:24.04 AS build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential pkg-config curl ca-certificates file \
      libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
 && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/opt/rustup CARGO_HOME=/opt/cargo PATH=/opt/cargo/bin:$PATH
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.0
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY src-tauri ./src-tauri
COPY --from=web /src/dist ./dist
RUN --mount=type=cache,target=/opt/cargo/registry --mount=type=cache,target=/src/target \
    cargo build --release --locked -p nanotunnel-desktop --features tauri/custom-protocol \
 && cp target/release/nanotunnel-desktop /nanotunnel-desktop

# ---------- 3. runtime ----------
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 librsvg2-common libxdo3 \
      xvfb openbox x11vnc novnc websockify dbus-x11 fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -m -s /bin/bash app \
 && mkdir -p /home/app/.local/share && chown -R app:app /home/app/.local
COPY --from=build /nanotunnel-desktop /usr/local/bin/nanoTunnel
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/openbox-rc.xml /etc/xdg/openbox/rc.xml
RUN printf '<meta http-equiv="refresh" content="0; url=vnc.html?autoconnect=1&resize=scale&reconnect=1">' \
      > /usr/share/novnc/index.html
RUN mkdir -p /home/app/.local/share && chown -R app:app /home/app/.local
USER app
ENV HOME=/home/app DISPLAY=:0 SCREEN=1440x900x24 \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1
# App data (saved servers, known_hosts) lives here; mount a volume to keep it.
VOLUME /home/app/.local/share
EXPOSE 6080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
