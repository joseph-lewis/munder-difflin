#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# dev-node22.sh — launch Munder Difflin with a hermetic Node 22.
#
# WHY: this repo pins electron ^32.2.0 + better-sqlite3 ^11.10.0. Those native
# addons do NOT compile against Node 24/26 (V8 header incompatibility) — a plain
# `npm install` on a Node 26 machine aborts before electron-rebuild even runs.
# Node 22 has prebuilt binaries and matches Electron 32's ABI, so we pin a
# standalone Node 22 just for this repo WITHOUT touching the user's global Node
# or editing package.json (keeps upstream rebases clean).
#
# It downloads Node 22 once into tools/.node22/ (gitignored) and re-uses it.
#
# Usage:
#   tools/dev-node22.sh            # runs `npm run dev`
#   tools/dev-node22.sh install    # runs `npm install`
#   tools/dev-node22.sh typecheck  # runs `npm run typecheck`
#   tools/dev-node22.sh <anything> # runs `npm run <anything>`
# ---------------------------------------------------------------------------
set -euo pipefail

NODE_VER="v22.14.0"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64) NODE_ARCH="darwin-arm64" ;;
  x86_64) NODE_ARCH="darwin-x64" ;;
  *) echo "unsupported arch: $ARCH" >&2; exit 1 ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_DIR="$REPO_ROOT/tools/.node22"
NODE_BIN="$NODE_DIR/bin"

if [ ! -x "$NODE_BIN/node" ]; then
  echo "[dev-node22] fetching Node $NODE_VER ($NODE_ARCH) into tools/.node22 ..."
  TARBALL="node-${NODE_VER}-${NODE_ARCH}.tar.xz"
  URL="https://nodejs.org/dist/${NODE_VER}/${TARBALL}"
  TMP="$(mktemp -d)"
  curl -fsSL -o "$TMP/$TARBALL" "$URL"
  rm -rf "$NODE_DIR" && mkdir -p "$NODE_DIR"
  tar -xf "$TMP/$TARBALL" -C "$NODE_DIR" --strip-components=1
  rm -rf "$TMP"
  echo "[dev-node22] Node $("$NODE_BIN/node" --version) ready."
fi

export PATH="$NODE_BIN:$PATH"
hash -r 2>/dev/null || true
cd "$REPO_ROOT"

CMD="${1:-dev}"
case "$CMD" in
  install) exec npm install ;;
  ci) exec npm ci ;;
  *) exec npm run "$CMD" ;;
esac
