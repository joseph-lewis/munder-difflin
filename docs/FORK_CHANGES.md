---
tags: [project-doc, munder-difflin, prd, fork, roadmap, status]
date: 2026-08-18
status: in-progress
owner: Joseph Lewis
upstream: https://github.com/chaitanyagiri/munder-difflin
fork: https://github.com/joseph-lewis/munder-difflin
---

# Munder Difflin — Fork Changes, PRD & Status Tracker

> **This is the master index for everything we've added on top of upstream
> `chaitanyagiri/munder-difflin`.** It is the single source of truth for *what
> we built, why, what's done, what's left, and how to keep it in sync with
> upstream*. Per-feature deep-dives live in their own docs (linked below); this
> file stays lean and points at them — it should never duplicate their detail.

## The overall goal (the original brief)

Turn Munder Difflin's pixel "office" into a real personal operations hub for
Joseph:

1. **Record my meetings** — screen + my mic + the far-end audio, for the whole
   call. Capture the meeting *window* (Teams mainly, but any platform), even when
   it's backgrounded/minimized or on one of my 4 monitors. Auto-detect start/end
   (confirm-first), or let me start/stop manually.
2. **Transcribe** locally, label me as "Joseph (Me)", diarize the far end.
3. **Agents review the meeting** — summary, action items, decisions, risks,
   follow-ups, knowledge — each angle can run on a **different model**
   (Claude + Codex + local). It's fine if this takes a while post-meeting.
4. **Add TODOs / action items** to my board — but **cross-reference my codebase,
   memory, Jira, email, and Apple Notes FIRST** so it never re-creates work
   that's already done or already tracked.
5. **File notes from multiple angles** into a lookup-able memory ("filing
   cabinet") — Obsidian + MemPalace + the Hive task board — so future chats have
   context. **Then delete the raw A/V, keeping only the transcript.**
6. **Integrations**: read-only email (Gmail + Outlook, sent & received),
   Jira, Apple Notes, and my Cursor MCP servers — available to the office.
7. **Org model**: assign specific models to specific agents; a hierarchy
   (Joseph = boss, managers, worker grunts) with project ownership.
8. **A hard gate**: nothing reaches `main` without my explicit approval —
   enforced *in the app*, not just via GitHub.
9. **Branchable**: keep our changes on a fork while staying current with
   upstream.

## Is this a gimmick?

No. Munder Difflin is a genuine Electron multi-agent harness: real CLI agents
(Claude Code / Codex / others) run as `node-pty` processes over a git-backed
"hive" (per-agent memory, inbox/outbox, a shared board + task ledger, a "GOD"
orchestrator). The pixel office is a *visualization* over that real system. Our
fork adds the meeting-intelligence pipeline, the integrations, the org model,
and the in-app GitHub gate on top.

## Feature status at a glance

Legend: ✅ done + committed · 🟡 partial/needs follow-up · 🔜 designed, not built.

| # | Capability | Status | Where |
|---|---|---|---|
| 1 | Window-targeted screen capture (SCKit sidecar) | ✅ | `tools/meeting/MeetingCapture.swift`, `src/main/meeting/capture.ts` |
| 2 | Mic + system (far-end) audio, whole duration | ✅ | same |
| 3 | Auto start/end detection (confirm-first) | ✅ | `src/main/meeting/detect.ts` |
| 4 | Manual start/stop | ✅ | `MeetingsTab.tsx` |
| 5 | Platform-agnostic + multi-monitor (follows window) | ✅ | capture targets a *window*, not a display |
| 6 | Local transcription (whisper), "Joseph (Me)" + diarize | ✅ | `src/main/meeting/transcribe.ts` |
| 7 | Multi-agent analysis, per-angle model | ✅ | `src/main/meeting/analyze.ts`, `analysisLlm.ts` |
| 8 | Cross-ref BEFORE TODOs (code/mem/jira/email/notes) | ✅ | `src/main/meeting/crossref.ts` |
| 9 | Multi-angle memory filing (Obsidian + MemPalace + Hive) | ✅ | `src/main/meeting/filing.ts`, `memory.ts` |
| 10 | Fail-closed A/V purge (keep transcript) | ✅ | `src/main/meeting/store.ts`, `filing.ts` |
| 11 | Durable state machine + crash recovery | ✅ | `src/main/meeting/index.ts`, `mlog.ts` |
| 12 | Email integration (readonly Gmail + Outlook) | ✅ | `src/main/meeting/email.ts`, `integrations.ts` |
| 13 | Jira integration (readonly JQL) | ✅ | `src/main/meeting/jira.ts` |
| 14 | Apple Notes cross-ref + live `md-notes` agent tool | ✅ | `src/main/meeting/appleNotes.ts`, shim in `hive.ts` |
| 15 | Import Cursor MCP servers into an office library | ✅ | `src/main/mcpImport.ts` |
| 16 | Org hierarchy (orchestrator/manager/worker + projects) | ✅ | `src/main/hive.ts`, `projects.ts`, `docs/ORG_MODEL_HIERARCHY.md` |
| 17 | Per-agent / per-role model assignment | ✅ | hierarchy UI + `modelForRole` |
| 18 | In-app GitHub gate (broker + human-only merge) | ✅ | `src/main/gitBroker.ts`, `docs/GIT_BROKER_GATE.md` |
| 19 | Reviewer gate (independent agent PASS/FAIL on diffs) | ✅ | `src/main/reviewGate.ts`, `docs/REVIEWER_GATE.md` |
| 20 | **Task-ledger hardening** (transactional, fail-closed) | ✅ | `src/main/hive.ts` (this session) |
| 21 | Command palette (⌘K) | ✅ | `src/renderer/src/command/*` |
| 22 | **`md-task` god sole-writer broker** | ✅ | `src/main/taskBroker.ts`, `src/main/hive.ts` (this session) |
| 23 | **Auto-dispatch** (idle workers pull project work) | ✅ | `src/main/dispatchController.ts`, `src/main/availability.ts`; ships **OFF** (observe/on via Settings → Connections) |
| 24 | **Manager review controller** (org-model reviewers) | ✅ | `src/main/reviewGate.ts` (PM-preferred reviewer ranking); `ProjectsSettings` reviewer UI |
| 25 | **OAuth email/calendar + calendar-driven auto-arm** (Phase J) | ✅ | `src/main/meeting/oauth.ts`, `oauthProviders.ts`, `oauthAccounts.ts`, `tokenManager.ts`, `calendar.ts`, `calendarPoller.ts`, `meetingConfidence.ts`, `autoArm.ts`; `docs/meeting-recorder/OAUTH_SETUP.md` |
| 26 | **Agent-callable email search** (`md-mail`, consent-gated) | ✅ | `src/main/mailBroker.ts`, `src/main/hive.ts` (shim+prompt), `src/main/index.ts` (grant+deps); `test/mail-broker.test.cjs` |
| 27 | **Grunt worker seeding** (2/project + 2 Ryan, Sonnet) | ✅ | `scripts/seed-workers.mjs` (registry+roster restorable; auto-restore on hive open) |

## Phase K — agents can SEARCH your email on demand (this session)

Before this, email was wired for **meetings only** — a passive, main-process
cross-reference that dedups action items against Gmail/Outlook so an already-emailed
task doesn't become a duplicate TODO. The office **agents themselves** had no way to
search your mail while handling an issue, task, or notification.

Phase K adds a first-party, **read-only, consent-gated** email tool the agents can call:

- **`src/main/mailBroker.ts`** — a loopback (127.0.0.1) capability broker modelled on
  `taskBroker.ts`/`gitBroker.ts`: per-session random tokens (TTL, timing-safe compare),
  a concurrency cap (awaited so it actually holds across the async search), and a
  dynamic **consent re-check on every op**. Ops: `accounts` (which mailboxes are shared)
  and `search` (Gmail/Outlook, subject/from/snippet/date only — never bodies, never
  send/modify/delete). Audit is content-free (no query text, subjects or snippets).
- **`md-mail` CLI shim** (`src/main/hive.ts`) — written to `<hive>/bin/`, PATH-visible
  like `md-git`/`md-task`. Untrusted email fields are stripped of control/ANSI/bidi
  characters before printing to the agent terminal (no escape-sequence injection).
- **Consent gate** — a session is granted `MD_MAIL_BROKER_*` env only when ≥1 connected
  account is marked **“share with workers”** (`ConnectedAccount.exposeToWorkers`), and the
  broker re-verifies consent both before AND after the (possibly token-refreshing)
  provider call, so toggling sharing off / unlinking kills access immediately — even for
  hits captured mid-search.
- **Prompt** — the tool is described to an agent only when consent is on; the OAuth path
  (`Mail.Read` / `gmail.readonly`) supplies the token via the shared `TokenManager`.

So email is now good for **both**: meetings (dedup) **and** on-demand agent reference.

### Grunt workers seeded
10 Sonnet (`claude-sonnet-4-6`) grunt workers: 2 per project (ZuTapp/MVRAssist/alerc8/
BusMinder) + 2 for Ryan's `projects-misc` catch-all, each `orgRole:'worker'` reporting to
its project's PM. Seeded into `registry.json` + `roster.json` (restorable) via
`scripts/seed-workers.mjs`; they spawn live via the app's auto-restore when the hive opens.

## Phase J — persistent OAuth mail/calendar + auto-arm (this session)

The email integration existed but forced you to paste a 1-hour access token; there was
**no calendar reading** and **no auto-record**. Phase J closes all three, with a Codex
(gpt-5.6) plan review that pushed us from a "silent auto-record" footgun to a safer
**auto-ARM** model.

- **Real "Sign in with Google / Microsoft"** — system-browser **PKCE loopback** OAuth
  (no client secret), tokens stored **encrypted** (Electron `safeStorage`, now written
  **atomically**). A shared **TokenManager** single-flights refreshes, preserves Google's
  omitted refresh token, accepts Microsoft rotation, and surfaces `connected /
  refreshing / needs_relink`. Free per-provider app setup is documented step-by-step in
  `docs/meeting-recorder/OAUTH_SETUP.md` (client IDs via `MD_GOOGLE_OAUTH_CLIENT_ID` /
  `MD_MS_OAUTH_CLIENT_ID`). Email cross-ref now **prefers a connected account** over a
  pasted token. OAuth accounts are **main-process only by default** (workers don't get
  your mailbox unless you flip an explicit per-account toggle).
- **Calendar read** — host-pinned, redirect-refusing readers for **Graph
  `/me/calendarView`** and **Google `events.list` (`singleEvents=true`)**, normalized
  (recurring/all-day/DST/declined/cancelled/free) into a unified shape. **Join URLs are
  treated as secrets** — extracted only from validated meeting hosts and **stripped from
  the renderer DTO**. A `CalendarPoller` polls a rolling 12h window (jitter + exact arm
  timers + wake/unlock refresh) and drives an **"Upcoming meetings" panel**.
- **Auto-ARM (never silent)** — a `meetingConfidence` scorer gates detection at a **much
  higher bar** than the suggest path (fails closed on generic Chrome, the Teams
  chat/main window, off-screen/small windows, and ambiguous multi-call screens). On a
  confident sole candidate — or a live calendar event with a join link — an
  `AutoArmController` raises an **OS notification + a pre-focused "Record now" banner**
  with an optional **cancellable countdown**. It re-validates the full safety envelope at
  start (recorder enabled + auto-arm on + **recorded consent version** + candidate still
  on-screen + capture available + **Screen+Mic TCC granted** + not already recording +
  single-flight lock); any failed gate **downgrades to prompt-only**. Recordings are
  audited with `startOrigin: manual|detector|calendar`. **All defaults OFF**; enabling
  requires a native consent confirmation.
- **Normal Teams calls**: already detected (bundle-id based) — Phase J's confidence gate
  makes auto-arm on them trustworthy (an idle Teams window won't arm; an active call
  will).
- **Tests**: `test/meeting-automation.test.cjs` (35) — confidence fail-closed cases,
  calendar redaction/arm gating + URL scrub + host-boundary, token refresh/rotation/
  needs_relink, provider↔window correlation, auto-arm gating + silent-countdown gate +
  accept-time supersede. Full suite green (49/49 files).

### Codex review hardening (this session — 7 P1 + 8 P2 fixed)

A full `xhigh` Codex diff review blocked the first cut on 7 P1s; all fixed + re-tested:

- **P1 MS redirect** — the redirect path must MATCH the Entra registration; the random
  `/cb/<rand>` path only worked for Google's loopback flow. Microsoft now uses the fixed
  **root path** (`http://localhost:<port>/`, register `http://localhost`); the auth-request
  and token-exchange `redirect_uri` are computed once and byte-match. Bind = advertised
  loopback literal (Google `127.0.0.1`, MS `localhost`) to avoid the dual-stack `::1` hang.
- **P1 notification "Dismiss" recorded** — the OS-notification `action` handler now branches
  on the button index (0 = Record, 1 = Dismiss); a body click no longer auto-records.
- **P1 silent countdown** — the countdown auto-accept only starts when a **visible surface**
  is confirmed (an on-screen app window and/or a posted OS notification). No surface ⇒
  prompt-only, never a recording with nothing on screen.
- **P1 forgeable consent** — `config:update` (generic bulk setter) now routes any `meeting`
  patch through the same validator as `meeting:setSettings` **and strips
  `autoArmConsentVersion`**; consent is main-owned and grantable ONLY via the dedicated
  `meeting:consentAutoArm` handler.
- **P1 accept-time race** — `acceptNow` claims the prompt with a generation token + takes the
  single-flight lock BEFORE the window lookup; a dismiss/reset/supersede during the lookup
  aborts the start instead of recording a stale prompt.
- **P1 wrong-window** — a calendar event only arms a window that is **provider-compatible**
  (a Meet event never arms a Zoom/Teams window), re-verified at accept time.
- **P1 no duration ceiling** — an auto-origin (detector/calendar) recording now gets a
  main-owned `autoRecordMaxMs` timer that stops it at the ceiling; cleared on
  stop/cancel/fail/quit/changeHome.

P2s fixed: crash-durable secret write (fsync file + parent dir, no swallowed failure);
`MeetingManager` synchronous start mutex; conference-host **label-boundary** matching
(`notzoom.us`/`evilteams.microsoft.com` now rejected); **unaccepted-invite** events no longer
arm (require accepted/tentative/organizer); join-URL **scrub from titles** before any
renderer/log/notification; **streamed body caps** on OAuth + calendar fetches; **401 →
force-refresh + retry once** in the poller; unlink **tombstone** so an in-flight refresh can't
resurrect tokens; broken OAuth account no longer shadows a working pasted-token email source;
`CalendarPoller` **run-generation** guard so a late refresh can't repopulate after stop;
poller/auto-arm stopped in quit + changeHome teardown.

Accepted with rationale (low-risk): calendar/OAuth setup lives behind the recorder toggle
(auto-arm needs the recorder on anyway); Google all-day date TZ is display-only; 50-event
page cap is ample for the 12 h window; the `index.ts` wiring size is a future refactor.

**Round-2 verification (Codex re-reviewed the fixes; 6 more blocking issues fixed):**

- **Consent STILL forgeable** — the first fix stripped consent only on `config:update`, but
  `sanitizeMeetingSettings` still accepted `autoArmConsentVersion` (so `meeting:setSettings`
  could grant it). Now removed from the sanitizer entirely; consent is grantable ONLY via
  `meeting:consentAutoArm`.
- **Silent countdown (round-2)** — a merely-visible app window is NOT the meeting banner, so
  countdown-eligibility is now strictly "an OS notification was posted"; the countdown text
  is baked into the notification body before it's shown.
- **Stale notification action** — a retained OS notification for an old prompt could accept a
  newer one; every accept/dismiss callback is now bound to the prompt generation and no-ops
  on mismatch.
- **Non-exclusive browser match** — a browser title naming two products (e.g.
  "Meet … Zoom …") is now classified once and correlates only on a SINGLE unambiguous marker.
- **Detector title leak** — join-URL scrubbing moved CENTRAL into `raise()`, so detector
  prompts (not just calendar) are scrubbed before renderer/notification/log.
- **Duration-ceiling gaps** — `capture-error` no longer clears the ceiling (recording stays
  capped); a failed change-home now restarts the poller.
- **Teardown on every quit path** — the calendar poller / auto-arm / ceiling are now also
  stopped at the start of `will-quit` (the universal quit path), not just `teardownAndQuit`.

Accepted (P2, self-healing): a rapid unlink→relink of the SAME identity while a refresh is
mid-flight could let the older token overwrite the newer one; it self-corrects on the next
refresh, and the common pure-unlink resurrection is already blocked by the tombstone. A
`connected`/`refreshing` OAuth email account with a transiently-unreadable bundle can suppress
the pasted-token cross-ref source for that cycle (dedup quality only — never affects recording
correctness — and recovers when status flips to `needs_relink`).

## What's LEFT (open TODOs) — and *why* each is deferred, not forgotten

These are tracked deliberately. None is a silent gap.

- [x] **`md-task` god sole-writer broker + CLI** (#22) — **DONE this session.** The
      GOD orchestrator no longer hand-edits `hive/tasks.json`; its prompt + the
      agent-facing `PROTOCOL.md` now route every ledger change through the `md-task`
      CLI, which POSTs to a loopback **`TaskBroker`** (`src/main/taskBroker.ts`,
      mirroring the `md-git` broker: 127.0.0.1-only, per-session capability token,
      concurrency slots, token re-resolve before side effects). Ops: `create / move /
      patch / delete / ask / get / list`, each calling the same rev-checked atomic
      HiveManager primitives. Hardening decided with Codex (gpt-5.6):
      - **GOD-only, dynamically** — every op re-checks `isAuthorizedGodSession` (the
        registry must *still* name the session's agent a live, non-archived god), so a
        stolen token from a demoted/archived session fails. Workers never get a token.
      - **`expectRev` REQUIRED** on move/patch/delete/ask; a stale rev → **409 +
        currentRev** so the god re-reads and retries (never auto-adopts a snapshot).
      - **whitelisted patch** — only `title/description/priority/assignee/due/projectId`;
        `status/rev/lease/humanQA/review/source/…` are broker-owned and rejected.
      - **NO `resolve` op** — the god can `ask` (append a question + block the card in
        one atomic write) but **cannot answer or dismiss** a human question. Only the
        human does, on the ASK ME board (your explicit decision).
      - **atomic `askHumanQuestion`** primitive replaces the god's old two-step
        (push humanQA + flip status) that could leave a torn state.
      - **foreign-write tripwire** — `writeTasks` fingerprints the ledger; a strict
        read detects any out-of-band write (an agent Edit/Write tool, a manual edit)
        and latches, so `reapExpiredLeases` stands down until acknowledged. The hook
        boundary also **denies** Edit/Write aimed at `tasks.json` up front.
      - **lease renewal** — `renewLease` lets a live worker keep its card past the
        default 15-min lease (fixes the reaper reclaiming a *healthy* long-running
        worker), gating the reaper being enabled later.
      Tests: `test/task-broker.test.cjs` (adversarial broker: non-god denied, stale-rev
      409, patch whitelist, no-resolve, token/loopback; + primitives + tripwire).
- [x] **Auto-dispatch controller** (#23) — **DONE this session.** Idle workers
      autonomously pull eligible, God-authored, project-scoped `todo` cards
      (`src/main/dispatchController.ts`). Ships **OFF** (`config.dispatchMode`
      defaults `'off'`); operator toggles off/observe/on in **Settings →
      Connections → Auto-dispatch** (`DispatchSettings.tsx`), with an explicit
      confirm to go live. Modes: `off` fully inert; `observe` computes + audits
      matches with **zero ledger mutation**; `on` does rev-checked claim → durable
      inbox deliver → **exact-claim rollback** on failure, plus lease
      maintenance. Safety envelope (Codex-reviewed twice):
      - **Idle signal from hooks, not `registry.status`** — a new
        `AvailabilityTracker` (`src/main/availability.ts`) derives "safely idle"
        from lifecycle hooks: `Stop`/`PostInvocation` = idle; `SubagentStop` and all
        work events = busy; `Notification` classified by subtype (idle-prompt vs
        permission). Bound to the agent's **current runtime** so a stale PTY's
        delayed `Stop` can't free its successor.
      - **God-authored + opt-in only** — meeting/webhook/github/human cards are
        never auto-pulled; a project must set a pull dispatch policy.
      - **One active card per worker**, **dependsOn** must be accepted-done,
        **clean + project-matched worktree** (dirty / unmerged / wrong-project /
        missing-context all block; squash/rebase-merged branches recognised as
        ready), **durable-inbox providers only** (proxy-terminal providers excluded
        so a bounce-to-god never reads as a false delivery).
      - **Reaper runs before renewal**, and `reapExpiredLeases` now **clears the
        stale assignee** so a crashed worker's card auto-recovers.
      - **Foreign-write tripwire re-checked after every strict read** (even in
        observe) — never acts on a ledger snapshot it didn't author. Merge stays
        human-only; this routes WORK, never GitHub actions.
      Tests: `test/dispatch-controller.test.cjs` (30+ controller + availability
      cases), plus hardened-primitive tests in `test/hive-task-ledger.test.cjs`.
- [x] **Manager review controller** (#24) — **DONE this session.** The reviewer
      gate (independent agent, fail-closed PASS/FAIL — `docs/REVIEWER_GATE.md`) now
      ranks reviewers by org hierarchy: `pickReviewer` prefers the project's
      **primaryManager**, then any `orgRole:'manager'`/orchestrator, then plain
      reviewers, breaking ties toward a different provider family (independence).
      `reviewerCandidates` includes the primaryManager **implicitly only when the
      gate is already active** (explicit reviewers or a non-`off` policy), and an
      **implicit** PM must actually hold manager rank to review (an explicit
      reviewer is trusted at any role). `effectivePolicy` is PM-aware. Project
      review settings (`reviewerIds` / `reviewPolicy` / `reviewMaxRounds`) are now
      editable in **Settings → Connections → Projects** (`ProjectsSettings.tsx`),
      with the form normalising legacy-undefined policies so what's shown is what's
      saved. Reviewer ≠ assignee always holds; merge stays human-only.
      Tests: `test/review-gate.test.cjs` (PM ranking, implicit-PM rank gate,
      candidate activation, `effectivePolicy`).
- [ ] **Review-gate P2 fixes** (from Codex review of this session): honour a
      `reviewMaxRounds: 0` budget (currently clamped up to 1 by `Math.max(1,…)`);
      enforce `INFRA_RETRY_LIMIT` on *every* redispatch path (a reviewer that
      never replies currently re-requests forever); and have the ⌘K "Go to …"
      commands select the GOD agent before issuing a command-center tab request
      (otherwise the tab request is stored while a worker is selected and applies
      unexpectedly later).

## Caveats & honest limitations

- **Same-UID guardrails are best-effort, by design.** Agents run under the same
  OS user, so the in-app GitHub gate and ledger broker are *robust operational
  guardrails*, not a hard security boundary against a determined, adversarial
  local process. You (Joseph) accepted this trade-off. Details in
  `docs/GIT_BROKER_GATE.md`.
- **macOS-only capture.** Window-targeted capture + Apple Notes use
  ScreenCaptureKit / Apple Events — macOS only. Other platforms degrade
  gracefully (the tools no-op).
- **First-run TCC prompts.** Screen Recording, Microphone, and (for Notes)
  Automation permissions are requested by macOS on first use. See deploy steps.
- **whisper + ffmpeg + sox** must be installed for transcription; the app checks
  and surfaces a clear message if they're missing.
- **Not a one-click binary yet.** Runs via `npm run dev`; a signed `.dmg`
  requires `npm run dist:mac` (+ a Developer ID for notarization if you want to
  distribute it beyond your own machine).

## Deploy / run it (macOS)

```bash
# 1. Install native transcription deps (once):
brew install ffmpeg sox
pipx install openai-whisper   # or: pip install -U openai-whisper

# 2. Build the Swift capture sidecar (once, and after Xcode updates):
npm run build:sidecar

# 3a. Dev run (fastest to try):
npm run dev

# 3b. …or package a real app:
npm run dist:mac              # → dist/*.dmg (unsigned unless you set a Dev ID)
```

On first meeting capture, macOS prompts for **Screen Recording** and
**Microphone**. The first time an agent searches Apple Notes (or a meeting
cross-references Notes), macOS prompts once for **Automation → Notes**. All of
this is opt-in: nothing records or reads until you enable the relevant toggle in
the **Meetings** tab.

## Staying in sync with upstream

Our fork keeps changes **additive and rebase-friendly**: the meeting pipeline is
self-contained under `src/main/meeting/*` + a `MeetingsTab` renderer, and the
org/broker/ledger work touches shared files (`hive.ts`, `index.ts`) with tight,
well-commented edits. To pull upstream:

```bash
git fetch upstream
git rebase upstream/main        # or: git merge upstream/main
# resolve any conflicts (mostly in hive.ts / index.ts wiring), then:
npm run typecheck && node --test test/*.test.cjs && npm run build
```

The test suite (`test/*.test.cjs`, 39 files) is the safety net after a rebase —
it locks the ledger, review gate, broker, and cross-ref invariants.

## Per-feature deep-dive docs

- `docs/MEETING_RECORDER_SYSTEM.md` — the full capture → transcribe → analyze →
  cross-ref → file → purge pipeline.
- `docs/ORG_MODEL_HIERARCHY.md` — orchestrator/manager/worker, projects,
  escalation, per-agent models.
- `docs/GIT_BROKER_GATE.md` — the in-app "nothing to main without Joseph"
  gate + accepted same-UID limitations.
- `docs/REVIEWER_GATE.md` — the independent-agent PASS/FAIL review gate.

## Change log (fork commits, newest first)

- **Auto-dispatch (#23) + manager-review (#24)** *(this session)* — idle workers
  autonomously pull God-authored, project-scoped, dependency-satisfied cards
  (`dispatchController.ts` + hook-derived `availability.ts`); ships **OFF**, with an
  off/observe/on toggle in Settings → Connections (`DispatchSettings.tsx`) gated by a
  confirm. Reviewer selection is now org-hierarchy-aware (primaryManager → manager →
  reviewer, independence tie-break) with project reviewer settings UI. Two Codex
  review rounds; round-2 P1s fixed: reap-clears-assignee, `SubagentStop`≠idle,
  fail-closed on missing/mismatched worktree, runtime-bound availability,
  durable-inbox-only delivery; P2 renderer control added. Tests:
  `test/dispatch-controller.test.cjs`, `test/review-gate.test.cjs`.
- **`md-task` god sole-writer broker** *(this session)* — loopback `TaskBroker`
  (`src/main/taskBroker.ts`) + GOD-only `md-task` CLI shim; every ledger change is
  dynamically-authorized (live-god re-check), `expectRev`-required (stale → 409 +
  currentRev), whitelisted-patch, and has **no** human-question `resolve` (human-only).
  New HiveManager primitives: `askHumanQuestion` (atomic ask+block+clear-lease),
  `renewLease` (live-worker keepalive), `createGodTask`, strict list/get. Foreign-write
  tripwire on `tasks.json` + hook-boundary deny of direct ledger Edit/Write. God prompt
  + `PROTOCOL.md` rewritten (workers report; only the god writes the board, via md-task).
  `test/task-broker.test.cjs`. Auto-dispatch/reaper remain OFF (readiness gate now met).
- **task-ledger hardening** *(this session)* — transactional
  insert/delete/move/resolveHumanQuestion, fail-closed strict reads, removed the
  wholesale `hive:writeTasks` IPC (`writeTasks` is now private), rewired all
  renderer/realtime/webhook/Slack writers, Apple-Notes opt-in double-gate,
  `md-notes` flag-parser + Notes-scan perf fixes. 16 ledger tests.
- `feat(hierarchy)` — org-role/model/projects UI + validated Projects CRUD.
- `feat(mcp)` — import Cursor MCP servers into an office library, granted per-role.
- `feat(integrations)` — provider-tagged records + Meetings cross-ref picker.
- `git broker` (4 commits) — on-our-end GitHub gate: broker + `md-git` shim +
  human-only merge + Codex security hardening + docs.
- `org-model` — hierarchy, escalation, human endpoint, task ledger, credential
  suppression, fail-closed worktrees.
- `meeting(phaseC–G)` — wire recorder, Meetings tab, auto start/end detection,
  multi-agent analysis, cross-reference before TODOs.

> Keep this file updated at the end of every substantive increment: add a
> change-log line, flip the status table, and check off the relevant TODO.

