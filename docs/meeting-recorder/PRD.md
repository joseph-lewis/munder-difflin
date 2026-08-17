---
tags: [project-doc, munder-difflin, prd, meeting-recorder, integrations]
date: 2026-08-17
status: in-progress
owner: Joseph Lewis
---

# Munder Difflin — Meeting Recorder + Office Intelligence PRD

> **Living document.** TODOs are ticked off as they land. The single source of
> truth for scope. If it's not here, it's out of scope until added here.

## 0. One-line vision

Turn Munder Difflin into a real "office" that watches Joseph's meetings, records
screen + audio, transcribes and analyses them with a team of heterogeneous
agents (Claude + Codex + local models working *together*), cross-references his
codebase / email / Jira / Mac Notes before proposing TODOs, files everything
into durable memory (Obsidian + MemPalace) from multiple angles, and then safely
deletes the raw A/V — all monitorable on the pixel office floor.

## 1. Goals

1. **Capture** a meeting's screen + audio (mic + far-end) from a specific
   window, surviving background/minimize/other-monitor, on any platform (Teams,
   Zoom, Meet, Discord, Webex…).
2. **Auto-detect** meeting start (prompt-to-confirm, never silent) and end.
3. **Transcribe** fully on-device (privacy), with "Me = my mic" and speaker
   diarization + real names where available (Teams roster).
4. **Analyse** with multiple agents/models from *different angles* (summary,
   action items, decisions, risks, follow-ups, knowledge), each assignable to a
   specific model.
5. **Cross-reference before creating TODOs** — check the codebase, existing
   Jira, email threads, and Mac Notes so we never propose work that's already
   done or already tracked.
6. **File** into Obsidian (curated notes) + MemPalace (semantic recall) +
   Munder Difflin's hive + Jira (optional), main-process-verified.
7. **Safely delete** raw A/V after everything is durably filed; keep transcript.
8. **Integrations** (read-context): Gmail + Outlook (readonly, sent+received),
   Jira (task mgmt), Mac Notes (readonly context).
9. **Monitor** all of it on the office floor + a Meetings tab.

## 2. Non-goals (v1)

- Cloud transcription by default (local-first; cloud only as explicit fallback).
- A meeting *bot* that joins the call as a participant (we capture locally).
- Writing to Mac Notes / email (readonly only).
- Biometric voiceprint auto-naming without explicit opt-in.
- Commercial distribution (LimeZu non-commercial asset license).

## 3. Privacy & consent (hard rules)

- **Never silent-record.** Detection prompts; the human confirms.
- **Local-first transcription.** Audio never leaves the Mac unless the user opts
  into a cloud fallback.
- **Email / Notes / Jira reads are READONLY** (except Jira task create, which is
  explicit + confirmed).
- **Fail-closed deletion.** Raw A/V is deleted only after every required sink
  returns a verified (checksummed, read-back) receipt. Failed/cancelled meetings
  are never auto-purged.
- **Secrets** live only in the encrypted broker (`safeStorage`), never in agent
  env / transcripts / logs.

## 4. Architecture (additive-only; upstream-rebase-safe)

All new code lives in new files/dirs so `git rebase upstream/main` stays clean.
Core-file edits are limited to additive wiring (register a manager, add IPC,
add one Command Center tab).

```
tools/meeting/
  MeetingCapture.swift    ScreenCaptureKit sidecar (window capture + mic/system tracks)
  build.sh                swiftc build
tools/dev-node22.sh       hermetic Node 22 wrapper (electron32/better-sqlite3 need Node<=22)

src/main/meeting/
  types.ts       MeetingState machine, Manifest, SinkReceipt, RequiredSinks, Settings
  store.ts       durable manifest.json (atomic) + append-only journal.jsonl
  capture.ts     CaptureManager: spawn sidecar, parse events, rank meeting windows
  transcribe.ts  Transcriber: local whisper + ffmpeg, per-channel (me/them) tracks
  filing.ts      renderDossier + fileDossier (main-process write+readback+checksum)
                 + purgeAv (FAIL-CLOSED delete)
  index.ts       MeetingManager: orchestrates record->transcribe->analyse->file->purge
  detect.ts      [TODO] auto start/end detection (poll windows / process lifecycle)
  analyze.ts     [TODO] multi-agent analysis dispatch (Claude+Codex+local, per-angle)
  crossref.ts    [TODO] codebase/Jira/email/Notes cross-reference before TODOs
  memory.ts      [TODO] multi-angle memory filing (Obsidian + MemPalace + hive)

src/main/integrations/  [TODO]
  gmail.ts       Gmail readonly (OAuth, sent+received)
  outlook.ts     Outlook/Graph readonly (sent+received)
  jira.ts        Jira (search + create task, confirmed)
  appleNotes.ts  Mac Notes readonly via AppleScript/JXA bridge

src/preload/index.ts     [additive] expose window.cth.meeting.* + integrations.*
src/main/index.ts        [additive] construct MeetingManager, register IPC, sweep timer
src/renderer/.../MeetingsPanel.tsx   [TODO] the Meetings tab UI
CommandCenterPanel.tsx   [additive] one TABS entry: 'meetings'
```

### Data planes reused (don't reinvent)
- **Integrations framework** — `integrations.ts` (encrypted `safeStorage` secret
  broker) + `mcpCatalog.ts` (per-agent MCP wiring, consent tiers). Gmail/Outlook/
  Jira/Notes plug in here as MCP entries or integration records, NOT a new system.
- **Hive** — `hive.ts` mailboxes/blackboard/tasks for multi-agent coordination.
- **MemPalace** — `memory.ts` semantic recall (shared palace, per-wing mining).
- **Knowledge Graph** — `knowledge.ts` for ingesting reference docs.
- **Per-agent models** — `config.ts modelForRole` + AI Engines settings (BYOK +
  local Ollama/LM Studio/vLLM). Each analysis angle → a chosen model.

## 5. The meeting lifecycle (state machine)

```
CAPTURING → FINALIZING → CAPTURE_VERIFIED → TRANSCRIBING → TRANSCRIPT_VERIFIED
  → ANALYZING → OUTPUTS_STAGED → FILING → FILED_VERIFIED → PURGE_ELIGIBLE
  → PURGING → PURGED
(FAILED / CANCELLED are terminal and NEVER auto-purge)
```

Every transition is journaled (crash recovery). A/V purge is gated on
FILED_VERIFIED + all required sinks + a live re-validation of the retained
transcript (exists, non-empty, checksum match).

## 6. Feature status legend
- ✅ built + typechecks (+ Codex-reviewed where noted)
- 🟡 partial / stub
- ❌ not started

## 7. MASTER TODO CHECKLIST

### Phase A — Foundation ✅ DONE
- [x] Clone into `~/src/Personal/munder-difflin`, fork to `joseph-lewis/munder-difflin`
- [x] Fix build: hermetic Node 22 wrapper (`tools/dev-node22.sh`) — electron32 +
      better-sqlite3 don't compile on Node 24/26
- [x] `feature/meeting-recorder` branch; `origin`=fork, `upstream`=original
- [x] Codex xhigh plan review of the whole approach

### Phase B — Capture + Transcribe + File backbone ✅ DONE (backend)
- [x] Swift `MeetingCapture` sidecar: window-targeted ScreenCaptureKit, separate
      mic + system audio tracks, frame-health events, graceful stop (compiled +
      smoke-tested)
- [x] `capture.ts` CaptureManager: spawn/parse/rank windows, start/stop
- [x] `transcribe.ts`: local whisper + ffmpeg, me/them channels, per-channel ok
- [x] `types.ts` + `store.ts`: state machine, atomic manifest, journal
- [x] `filing.ts`: renderDossier, fileDossier (write+readback+checksum), purgeAv
      (fail-closed, symlink/traversal-safe, transcript revalidation)
- [x] `index.ts` MeetingManager: full pipeline orchestration
- [x] Codex code review → fixed 5 P1 (data-loss/liveness) + 4 P2

### Phase C — Wire into the app (make it clickable) ✅ DONE
- [x] `config.ts`: add `MeetingConfig` (enabled, purge policy, whisper model,
      obsidian vault path/folder, meLabel, required sinks, processing agents,
      crossRefRepoPaths) + defaults
- [x] `index.ts` (main): construct MeetingManager, sidecar path resolution
      (dev vs packaged), purge-eligible sweep timer (60s), settings adapter
      (config → MeetingSettings). Summarizer seam left for Phase F.
- [x] IPC handlers: status, listWindows, list, get, start, stop, cancel,
      purge, getSettings, setSettings, pickVault + lifecycle event forwarding
- [x] `preload/index.ts`: expose `window.cth.meeting.*` + onMeetingEvent
      (auto-typed via CthApi = typeof api → renderer gets full types)
- [x] `build:sidecar` npm script wired into `dist:mac`; sidecar added to
      electron-builder extraResources (→ process.resourcesPath/MeetingCapture)
- [x] `NSScreenCaptureUsageDescription` + updated mic string in electron-builder
      extendInfo; entitlements reviewed (audio-input + disable-library-validation
      already present; screen recording is TCC-prompt, no entitlement needed)
- [x] Both typecheck suites green; sidecar compiles

### Phase D — Meetings UI tab ✅ DONE
- [x] `MeetingsTab.tsx`: disabled-state explainer + enable button; confirm-to-record
      window picker (ranks the likely meeting window, shows all windows); live
      recording banner (pulsing dot, live elapsed clock, stop/discard); live event
      ribbon (frame-health / "stream paused, audio still recording" / progress);
      meeting list with per-state badges; detail viewer (summary, action items,
      decisions, notes, attendees, sink receipts, files w/ purgeable flags);
      manual "Delete raw A/V now" (guarded); full settings sub-panel (enable,
      purge policy, whisper model, my-mic label, Obsidian vault picker + folder,
      required-sinks toggles)
- [x] `CommandCenterPanel.tsx`: added `'meetings'` tab (mic icon, additive)
- [x] Design uses DESIGN.md CSS var tokens (pixel aesthetic); web typecheck +
      lint green

### Phase E — Auto start/end detection ✅ DONE
- [x] `detect.ts` `MeetingDetector`: slow poll of the window list; strong-candidate
      gate (known meeting bundle-id OR call-title hint on a large on-screen window);
      appear-debounce (persist ≥ appearStableMs) → `suggest-start`; while recording,
      watches the SAME window and after disappear-debounce → `suggest-end`. Self-
      gates when disabled/auto-off (no timer). De-dupes so it won't re-nag.
- [x] Wired into MeetingManager (owns detector, forwards suggest-start/-end,
      recordingWindowId(), syncDetector() on settings change). Never auto-records —
      emits suggestions only.
- [x] UI: confirm-first banners ("Meeting detected — Record it?" / "Window closed —
      Stop & process?") + an "Auto-detect meetings" settings toggle.
- [x] `autoDetect` config field + adapter; both typecheck suites + lint green.

### Phase F — Multi-agent analysis (Claude + Codex together) ✅ DONE
- [x] `analysisLlm.ts`: provider-agnostic single completion — OpenAI-compatible
      (OpenAI/OpenRouter/Groq/Ollama/LM Studio) + native Anthropic Messages wire.
      Same security posture as groq.ts: key only in Authorization, size-bounded,
      secret-scan before egress, hard "transcript is untrusted DATA" system guard,
      no fs/pty side effects.
- [x] `analyze.ts`: 6 ANGLES (summary+attendees · action-items · decisions ·
      risks · follow-ups · knowledge/notes). Each angle runs INDEPENDENTLY on its
      assigned backend — `claude-cli` (runHiddenClaude, plan quota, no key) OR
      `http` (any provider). Angles run in parallel; a failed angle never sinks
      the others (recorded in `provenance`). Strict-JSON prompts + tolerant
      extractor; results merged + deduped (light synthesis).
- [x] Wired as the MeetingManager `summarize` dep in main: builds per-angle
      assignments from config (`meeting.analysisAngles`), resolves http provider
      URL+key from the encrypted broker, defaults to all-Claude-CLI when
      uncustomised, injects the shared MemPalace env into claude-cli passes.
- [x] Widened `Summarizer` + `renderDossier` for risks & follow-ups sections.
- [x] Per-angle model assignment stored in config (`analysisAngles`,
      `localLlmBaseUrl`). Claude+Codex+GPT+local can all work together, one per
      angle. Node typecheck + lint green.
- [ ] (deferred polish) dedicated second-pass synthesis reconciler + Angle
      model-assignment UI controls (config-only for now)

### Phase G — Cross-reference before TODOs ✅ DONE (codebase + MemPalace; Jira/email/Notes sources land in Phase I)
- [x] `crossref.ts`: pluggable-source cross-referencer. Sources implemented:
      - **codebase**: ripgrep (`rg --files-with-matches`, timeout-guarded) over the
        configured `crossRefRepoPaths` for the item's distinctive keywords
      - **mempalace**: semantic memory search for related prior context
      Classifier → `new | likely-done | already-tracked | in-progress` (conservative:
      only demotes on a strong signal or corroborating pair). `keywordsFor` extracts
      distinctive terms (stopword-filtered).
- [x] Wired into the pipeline: after analysis, action items are cross-referenced;
      `new` items stay as clean TODOs, the rest are annotated inline with their
      verdict + evidence so the dossier shows "already covered (why)". Best-effort
      (never sinks filing).
- [x] Source interface is injected so Phase I adds Jira/email/Notes sources without
      touching the classifier. Node typecheck + lint green.

### Phase H — Multi-angle memory filing ❌
- [ ] `memory.ts` (meeting): file the SAME meeting from multiple angles so future
      lookups hit it however they're phrased:
      - Obsidian curated dossier (human-browsable)
      - MemPalace drawers: one per angle (decisions, action-items, risks,
        people/attendees, topics) in a `meetings` room, project-tagged
      - Hive task ledger (assigned TODOs)
      - Optional Jira issues (confirmed)
      - Optional Knowledge Graph ingest of the transcript
- [ ] Each write returns a verified receipt; required set gates the purge.

### Phase I — Integrations ❌
- [ ] **Gmail readonly** (`gmail.ts`): OAuth, list/search sent+received, read a
      thread. Encrypted token in the broker. Exposed to agents via MCP + to the
      crossref step.
- [ ] **Outlook readonly** (`outlook.ts`): Microsoft Graph, sent+received.
- [ ] **Jira** (`jira.ts`): search issues (readonly) + create issue (confirmed).
      Prefer official Atlassian MCP; fall back to REST + a CLI.
- [ ] **Mac Notes readonly** (`appleNotes.ts`): AppleScript/JXA bridge to list +
      read notes/folders (no MCP exists for Apple Notes).
- [ ] Add catalog/registry entries + consent UI + secret capture for each.
- [ ] Readonly-scope the existing `email-calendar` MCP entry (currently r/w,
      Gmail-only, unverified) or replace with the two dedicated readonly ones.

### Phase J — Packaging, signing, docs ❌
- [ ] Sign the sidecar for hardened-runtime / notarized builds (TCC attribution)
- [ ] Retention/storage controls: segment long recordings, free-space preflight,
      prevent display-sleep while recording, recover finalized segments on crash
- [ ] `/docs` summary + update this PRD to `status: complete`

## 8. Open questions (tracked, not blocking)
- Teams transcript/roster access needs M365 tenant permission — confirm Joseph's
  tenant allows it (else fall back to local diarization + manual naming).
- Which repos should crossref search by default? (config: a list of repo paths.)
- Jira: cloud instance URL + which project keys are in scope.

## 9. Changelog
- 2026-08-17: PRD created. Phase A + B complete (backend, Codex-reviewed).
  Phases C–J pending. New scope added: email (Gmail+Outlook readonly), Jira,
  Mac Notes readonly, codebase cross-ref before TODOs, multi-angle memory.
