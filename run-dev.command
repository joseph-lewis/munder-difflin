#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# run-dev.command — launch Munder Difflin dev from a REAL Terminal session.
#
# WHY a separate launcher: Electron GUI apps must be launched from a proper
# macOS GUI/login session. Launching from inside Cursor's or VS Code's built-in
# terminal (or as a detached background process) makes Electron abort during
# NSApplication init (_RegisterApplication SIGABRT) or exit immediately. Running
# THIS file from Terminal.app (double-click it in Finder, or `bash run-dev.command`
# in Terminal) gives Electron the session it needs.
#
# It writes a full runtime log to ~/munder-difflin-dev.log AND the meeting
# pipeline log to <hive>/meetings/runtime.log. Hand either back for diagnosis.
# ---------------------------------------------------------------------------
set -euo pipefail
cd "$(dirname "$0")"

LOG="$HOME/munder-difflin-dev.log"
echo "==============================================================" | tee "$LOG"
echo " Munder Difflin dev — $(date)"                                   | tee -a "$LOG"
echo " Full runtime log: $LOG"                                         | tee -a "$LOG"
echo " Meeting pipeline log: <your hive>/meetings/runtime.log"         | tee -a "$LOG"
echo " Leave this window OPEN while you test. Ctrl-C here to stop."    | tee -a "$LOG"
echo "==============================================================" | tee -a "$LOG"

# dev-node22.sh already scrubs VSCODE_/CURSOR_/ELECTRON_ env poisoning and pins
# a hermetic Node 22. Run in the FOREGROUND (no & / nohup) so Electron keeps its
# controlling terminal and GUI session.
bash tools/dev-node22.sh dev 2>&1 | tee -a "$LOG"
