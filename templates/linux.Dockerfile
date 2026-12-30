# Image used by tauri-release-kit to build the Linux packages (AppImage, deb, rpm) of a Tauri 2 app.
# Ubuntu 22.04 because Tauri 2 needs webkit2gtk 4.1 and the AppImage inherits its glibc:
# the older the base, the more distributions it runs on.
FROM ubuntu:22.04

ARG NODE=22
ARG RUST=stable
ARG PACKAGE_MANAGER=npm
ARG APT_EXTRA=""

ENV DEBIAN_FRONTEND=noninteractive \
    APPIMAGE_EXTRACT_AND_RUN=1 \
    CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl build-essential pkg-config file rpm xdg-utils git \
      libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev libssl-dev patchelf \
      ${APT_EXTRA} \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE%%.*}.x" | bash - \
  && apt-get install -y nodejs \
  && rm -rf /var/lib/apt/lists/*

# Corepack only for pnpm. npm ships with Node: installed again only when a version is pinned.
RUN case "$PACKAGE_MANAGER" in \
      pnpm@*) corepack enable && corepack prepare "$PACKAGE_MANAGER" --activate ;; \
      pnpm) corepack enable && corepack prepare pnpm@latest --activate ;; \
      npm@*) npm install -g "$PACKAGE_MANAGER" ;; \
    esac

RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$RUST"

WORKDIR /src
