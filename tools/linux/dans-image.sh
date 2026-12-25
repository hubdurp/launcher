#!/bin/bash
# Lance une commande dans l'image de construction Linux, depuis la copie des sources.
#   tools/linux/dans-image.sh 'cargo test'
# Les compilations restent dans src-tauri/target-linux, les telechargements de
# cargo dans un volume : seule la premiere construction est longue.
set -euo pipefail
cd "$(dirname "$0")/../.."
IMAGE=launcher-linux:1
DOCKER=docker; docker info >/dev/null 2>&1 || DOCKER='sudo -n docker'
$DOCKER image inspect "$IMAGE" >/dev/null 2>&1 || $DOCKER build --build-arg UID="$(id -u)" -t "$IMAGE" tools/linux
# Un umask strict sur la machine rendrait l'icone illisible : l'AppImage serait refusee.
umask 022; chmod -R a+rX build tools src
exec $DOCKER run --rm --init --memory 9g --cpus 5 --security-opt seccomp=unconfined \
  -v "$PWD:/src" -v launcher-linux-cargo:/home/joueur/.cargo/registry -v launcher-linux-cache:/home/joueur/.cache \
  -e CARGO_TARGET_DIR=/src/src-tauri/target-linux "$IMAGE" bash -c "umask 022; cd src-tauri && $1"
