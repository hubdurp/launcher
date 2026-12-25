# Construction et essais de la version Linux du launcher.
#
# Ubuntu 22.04 expres : une AppImage tourne a partir de la glibc de la machine
# qui l'a construite. Plus recent, elle refuserait de s'ouvrir chez une partie des joueurs.
FROM ubuntu:22.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl file wget xdg-utils pkg-config patchelf \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
      squashfs-tools desktop-file-utils \
      xvfb xauth openbox xdotool imagemagick dbus-x11 gnome-keyring libgl1-mesa-dri fonts-noto-core pciutils \
    && rm -rf /var/lib/apt/lists/*
# Le meme numero que le compte de la machine : les fichiers construits lui appartiennent.
ARG UID=1000
RUN useradd -m -u $UID joueur
USER joueur
ENV PATH=/home/joueur/.cargo/bin:$PATH CARGO_INCREMENTAL=0 APPIMAGE_EXTRACT_AND_RUN=1
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal && cargo install tauri-cli --version '^2' --locked --root /home/joueur/.cargo && rm -rf /home/joueur/.cargo/registry && mkdir -p /home/joueur/.cargo/registry /home/joueur/.cache
WORKDIR /src
