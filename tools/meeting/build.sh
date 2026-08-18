#!/usr/bin/env bash
# Build the MeetingCapture Swift sidecar (macOS only).
# Called from the meeting module's ensureSidecar() and can be run by hand.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "$(uname)" != "Darwin" ]; then
  echo "[meeting] capture sidecar is macOS-only; skipping build on $(uname)"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[meeting] swiftc not found — install Xcode Command Line Tools (xcode-select --install)" >&2
  exit 1
fi

echo "[meeting] building MeetingCapture ..."
swiftc -O -o "$DIR/MeetingCapture" "$DIR/MeetingCapture.swift" \
  -framework ScreenCaptureKit -framework AVFoundation -framework CoreMedia
echo "[meeting] built $DIR/MeetingCapture"
