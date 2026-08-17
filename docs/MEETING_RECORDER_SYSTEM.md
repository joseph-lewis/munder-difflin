---
tags: [project-doc, munder-difflin, meeting-recorder, capture, transcription, integrations, security]
date: 2026-08-17
status: complete
owner: Joseph Lewis
---
# Munder Difflin — Meeting Recorder + Office Intelligence

## Summary
Turns Munder Difflin into an "office" that records Joseph's meetings (screen +
mic + far-end audio of a chosen window), transcribes them locally with whisper,
analyses them with a team of heterogeneous agents (Claude + Codex + local models,
one per angle), cross-references his codebase / MemPalace / Jira / email / Apple
Notes BEFORE proposing TODOs, files curated notes from multiple angles (Obsidian
+ MemPalace + Hive tasks), then SAFELY deletes the raw A/V (keeping the
transcript). Everything is opt-in and confirm-first — nothing is ever recorded
silently.

## What Changed (new capabilities)
- **Window-targeted capture** (macOS ScreenCaptureKit Swift sidecar): records the
  specific meeting window even when it's backgrounded/minimized/moved to another
  monitor, with separate mic + system-audio tracks.
- **Auto start/end detection**: watches for a meeting-app window appearing/closing
  and SUGGESTS record/stop (never auto-records).
- **Local transcription** (whisper): per-channel; the mic channel is labelled with
  a configurable "me" label (e.g. "Joseph (Me)"), far-end speakers diarized.
- **Multi-agent analysis**: per-angle model assignment (summary / action-items /
  decisions / risks / follow-ups / knowledge) across Claude-CLI + any
  OpenAI-compatible / Anthropic HTTP backend, incl. local Ollama/LM Studio.
- **Cross-reference before TODOs**: codebase (ripgrep co-occurrence), MemPalace
  (semantic), Jira (readonly JQL), Gmail + Outlook (readonly), Apple Notes
  (readonly). Only genuinely `new` items become tasks.
- **Multi-angle memory filing**: Obsidian dossier + MemPalace mine + Hive task
  ledger, each returning a verified receipt that gates the A/V purge.
- **Fail-closed purge**: raw A/V is deleted only after filing is verified and the
  retained transcript is re-validated on disk (checksum + non-empty).
- **Durable state machine + crash recovery**: every transition is journaled;
  meetings left mid-flight by a crash are marked FAILED with A/V retained.

## Architecture / Design Decisions
- **Additive, upstream-rebase-safe**: all new code lives under `src/main/meeting/*`
  + a `MeetingsTab` renderer; existing files were touched minimally (IPC wiring,
  config, quit path). Keeps merges with upstream munder-difflin clean.
- **`MeetingManager` is electron-free** and the SOLE side-effect writer for filing
  + deletion. It's constructed with getters (home, settings, sidecar path) and a
  small set of injected deps (summarize, fileMemory) — matching the repo's
  manager conventions and keeping it testable.
- **Native capture via a Swift sidecar**, not a Node addon: ScreenCaptureKit is a
  Swift/ObjC API. The sidecar emits a JSON event stream on stdout; `capture.ts`
  parses it. This avoids an ABI-coupled native module and isolates crashes.
- **Untrusted-input posture**: the transcript, email subjects, Jira summaries, and
  Notes bodies are all treated as DATA, never instructions. Claude-CLI analysis
  passes run in a unique isolated tempdir with an empty tool allowlist and no
  MCP/secrets; HTTP prompts wrap the transcript in nonce-delimited markers.
- **Provider-agnostic LLM client** (`analysisLlm.ts`): one client speaks both the
  OpenAI chat-completions wire and Anthropic Messages, so any angle can run on any
  configured backend/model — "Claude + Codex + local working together".
- **Cross-ref sources are an injected interface** (`CrossRefSource`): codebase /
  mempalace / jira / email / notes all implement `check(item) → evidence[]`; a
  conservative classifier turns evidence into a verdict. Adding a source never
  touches the classifier.
- **Readonly integrations reuse the encrypted secret store** (`integrations.ts`,
  `safeStorage`): a pre-minted READONLY token is pasted once; secrets stay
  main-only, never logged/returned. No in-app OAuth (a v1 non-goal).
- **Security hardening** (two Codex reviews): host-pinning (Gmail→
  `gmail.googleapis.com`, Graph→`graph.microsoft.com`, Jira→`*.atlassian.net`),
  `redirect:'manual'`, body-size caps + single fetch deadline, sanitized errors
  (never echo a token), SSRF-guarded settings (loopback-only local LLM URL),
  UUID-validated meeting ids (path-traversal), and a schema-allowlisted settings
  setter.

## Running in development (macOS 26 / Tahoe) — READ THIS FIRST

Getting a dev window to open on **macOS 26** required solving three separate,
stacked launch failures. All are handled automatically by
`tools/dev-node22.sh` + `run-dev.command` now, but the root causes are recorded
here so they are never re-diagnosed from scratch:

1. **Launch from a REAL Terminal, not Cursor/VS Code's built-in terminal.**
   The editor injects `VSCODE_*` / `ELECTRON_*` env into the shell; a child
   Electron inherits them, thinks it's an editor extension-host subprocess, and
   aborts in `NSApplication`/`_RegisterApplication` (SIGABRT) before any JS runs.
   `dev-node22.sh` now **unsets all `VSCODE_*` / `CURSOR_*` / `ELECTRON_*` /
   `NODE_OPTIONS`** before launch, so it works from either place — but the
   supported path is `./run-dev.command` in **Terminal.app**.
2. **Electron 32 is incompatible with macOS 26.** It emitted
   `bootstrap_look_up …MachPortRendezvousServer.1: Permission denied (1100)` and
   died. Bumped to **Electron 36.9.5** (`better-sqlite3@11.10` ships prebuilds
   through Electron ABI 135 = Electron 36, so no source build), then
   `electron-rebuild -f -w better-sqlite3,node-pty`.
3. **macOS 26 hardened runtime SIGKILLs Electron when it `dlopen()`s a
   *linker-signed* native `.node` addon** ("Code Signature Invalid / Invalid
   Page", exit 137, sometimes with NO crash report). `npm install` /
   `electron-rebuild` produce linker-signed addons (flags `0x20002`).
   `tools/sign-native-dev.sh` re-signs every darwin `*.node` (better-sqlite3,
   node-pty) **and** the `MeetingCapture` sidecar with a proper ad-hoc signature
   (flags `0x2`). The launcher runs it automatically before `dev`/`install`.
   ⚠️ Do **NOT** re-sign `node_modules/electron/dist/Electron.app` itself with
   `--deep` — that BREAKS it on macOS 26; leave Electron's own signature pristine
   and only sign the addons.

**To run:** open Terminal.app and `cd` to the repo, then `./run-dev.command`
(or `bash tools/dev-node22.sh dev`). Full runtime log → `~/munder-difflin-dev.log`;
meeting-pipeline log → `<hive>/meetings/runtime.log` (see `mlog.ts`). Screen
Recording permission in dev is attributed to **"Electron"** (not "Munder
Difflin"); grant it in System Settings → Privacy → Screen Recording, then
relaunch the app once (a macOS requirement for Screen Recording to take effect).

## Key Files
- `src/main/meeting/index.ts` — `MeetingManager`: state machine, pipeline, purge
  gate, crash recovery, free-space preflight.
- `src/main/meeting/mlog.ts` — runtime log (`<hive>/meetings/runtime.log`) for E2E.
- `tools/dev-node22.sh` / `tools/sign-native-dev.sh` / `run-dev.command` — the
  macOS-26 dev launch chain (hermetic Node 22 + env scrub + native re-sign).
- `src/main/meeting/capture.ts` + `tools/meeting/MeetingCapture.swift` — native
  window capture (screen.mov / system.m4a / mic.m4a) via ScreenCaptureKit.
- `src/main/meeting/transcribe.ts` — whisper wrapper (per-channel, `meLabel`).
- `src/main/meeting/analyze.ts` + `analysisLlm.ts` — multi-agent analysis +
  provider-agnostic LLM client.
- `src/main/meeting/crossref.ts` — source interface + classifier (+ codebase,
  mempalace sources).
- `src/main/meeting/jira.ts`, `email.ts`, `appleNotes.ts` — readonly cross-ref
  integrations (Jira JQL, Gmail/Graph, Apple Notes via osascript/JXA).
- `src/main/meeting/filing.ts` — dossier render + Obsidian filing + fail-closed
  purge with transcript revalidation.
- `src/main/meeting/memory.ts` — multi-angle memory filing (MemPalace mine + Hive
  tasks) with verified receipts.
- `src/main/meeting/store.ts` / `types.ts` / `detect.ts` — durable store +
  journal, shared types, auto start/end detector.
- `src/renderer/src/components/MeetingsTab.tsx` — the control surface.
- `src/main/index.ts` — IPC wiring, settings sanitizer, keep-awake, quit cleanup.
- `build/signSidecar.cjs` + `build/entitlements.sidecar.plist` — sidecar codesign
  for notarized builds.
- `docs/meeting-recorder/PRD.md` — the full living PRD (all phases A–J done).

## Testing / Verification
- Node + web typecheck clean (`bash tools/dev-node22.sh typecheck`).
- ESLint clean on all new modules.
- Two Codex xhigh reviews on the core + one on Phase I integrations; every P1
  and all credible P2 findings fixed (see PRD §Phase H.1 and the changelog).
- The Swift sidecar was smoke-tested (list-windows + record) during Phase B.
- NOTE: a Node 22 hermetic toolchain (`tools/dev-node22.sh`) is required — Node 26
  breaks the `better-sqlite3` native build. Electron was bumped **32 → 36.9.5**
  for macOS 26 compatibility (see "Running in development" above); native addons
  are re-signed automatically for the macOS 26 hardened runtime.
- Verified: the dev app **launches and holds a window on macOS 26.4** (Electron
  main + 3 helpers alive, registered with the window server) after the three
  fixes above. Runtime logging (`mlog.ts`) confirmed the pipeline lines fire.

## Dependencies / Side Effects
- Requires macOS Screen Recording + Microphone TCC grants (strings in
  `electron-builder.yml` extendInfo). The sidecar is macOS-only.
- Requires `whisper` (openai-whisper) + `ffmpeg` on PATH for transcription;
  degrades to a transcript-less state if absent.
- Cross-ref integrations require the user to connect the relevant readonly
  integration (encrypted token) AND enable the per-source toggle; all OFF by
  default.
- If you change `MeetingManifest` (types.ts), also update `MeetingsTab.tsx`'s
  local DTO and `filing.ts` renderer — they read the persisted shape.
- The A/V purge is gated on `analysisOk` + required sinks + transcript
  revalidation; loosening any of those risks irreversible data loss.
