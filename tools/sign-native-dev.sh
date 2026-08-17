#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# sign-native-dev.sh — ad-hoc re-sign native .node addons for macOS 26 dev.
#
# WHY: macOS 26 (Tahoe) hardened-runtime SIGKILLs Electron ("Code Signature
# Invalid / Invalid Page") the moment it dlopen()s a native addon that carries
# only a *linker-signed* ad-hoc signature (flags 0x20002) — which is exactly what
# `npm install` / `electron-rebuild` produce for better-sqlite3, node-pty, etc.
# Re-signing them with a PROPER ad-hoc signature (flags 0x2) satisfies the loader.
#
# This is DEV-ONLY and idempotent. Packaged/notarized builds sign everything
# properly via electron-builder, so this script is not used there. Safe to re-run
# after every `npm install` / `electron-rebuild` (the launcher calls it).
# ---------------------------------------------------------------------------
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Only meaningful on macOS.
[ "$(uname -s)" = "Darwin" ] || { echo "[sign-native] not macOS; skipping"; exit 0; }

signed=0
# Every darwin-arm64/x64 *.node under node_modules that is linker-signed, plus our
# Swift sidecar. We deliberately skip win32/*.node (irrelevant on macOS) and any
# file already carrying a proper (non-linker) ad-hoc/real signature.
while IFS= read -r f; do
  [ -e "$f" ] || continue
  # Skip windows prebuilds.
  case "$f" in *win32*) continue ;; esac
  flags="$(codesign -dv "$f" 2>&1 | sed -n 's/.*flags=\([^ ]*\).*/\1/p')"
  # Re-sign if it is linker-signed (0x20002) OR unsigned (no flags line).
  if [ -z "$flags" ] || printf '%s' "$flags" | grep -q "linker-signed"; then
    if codesign --force --sign - --timestamp=none "$f" >/dev/null 2>&1; then
      signed=$((signed+1))
    else
      echo "[sign-native] WARN: failed to sign $f" >&2
    fi
  fi
done < <(find node_modules -name '*.node' 2>/dev/null)

# The Swift capture sidecar (built by tools/meeting/build.sh) also needs a proper
# ad-hoc signature to be spawnable + to request TCC mic/screen on macOS 26.
if [ -e tools/meeting/MeetingCapture ]; then
  if codesign --force --sign - --timestamp=none tools/meeting/MeetingCapture >/dev/null 2>&1; then
    signed=$((signed+1))
  fi
fi

echo "[sign-native] re-signed $signed native binaries for macOS-26 dev."
