# Build environment for the Linux desktop app (Tauri 2 system libraries).
# Use this when you cannot apt-install the libraries on the host.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential pkg-config curl wget file ca-certificates \
      libwebkit2gtk-4.1-dev libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev \
      xvfb openbox xdotool imagemagick fonts-dejavu-core dbus-x11 \
 && rm -rf /var/lib/apt/lists/*
