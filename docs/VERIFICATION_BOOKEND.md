---
tags: [project-doc, munder-difflin, review-gate, verification, security, concurrency]
date: 2026-08-18
status: complete
---
# Verification Bookend — Deterministic Gate Before Task Acceptance

## Summary
Adds an optional, per-project **verify command** (e.g. `npm test`) that must pass
— tests green **and** a clean worktree — before a `done` card is accepted. It runs
as a deterministic stage *ahead of* the existing LLM reviewer gate, so a card is
only accepted when the project's own tests agree the work is finished. Fully
fail-closed: every acceptance seam re-confirms cleanliness and treats any
ambiguity as infra (park + escalate), never as an accept.

## What Changed
- **`src/main/verifyRunner.ts`** (new, Electron-free): secure bounded command
  execution. Scrubbed allow-list env + `CI/NO_COLOR/GIT_TERMINAL_PROMPT` markers,
  login-shell PATH override, detached process group with full **tree kill** on
  timeout (`taskkill /PID /T /F` on Windows, negative-pid `SIGKILL` on POSIX),
  redacted + byte-bounded output tail. Plus `recheckWorktreeClean` — a cheap,
  execution-free clean probe used at accept time.
- **`src/main/reviewGate.ts`**: `ReviewGateController.tick()` is now async and runs
  a two-stage pipeline (verify → reviewer), single-flighted per task with a global
  `MAX_CONCURRENT_VERIFICATIONS` cap and a HEAD+command-hash suite cache. New
  `runVerificationStage`, `finalizePassWithRecheck`, and `skipAccept` seams.
- **`src/main/hive.ts`**: `recordVerificationResult` (verify outcome → verified /
  reopen / block within the shared fix budget) and `finalizeVerifiedPass`
  (transactional reviewer-PASS acceptance guarded by attempt/request/reviewer/
  head/command); a `verification` field on `TaskReview` carries the cached result.
- **`src/main/config.ts` / `projects.ts`**: `verifyCommand` + `verifyTimeoutMs`
  with sanitizers (`sanitizeVerifyCommand`, `sanitizeVerifyTimeout`) and a config
  firewall (`stripPrivilegedConfigFields`, `PRIVILEGED_CONFIG_KEYS`).
- **`src/main/index.ts`**: wires `verify`/`recordVerification`/`recheckClean`/
  `finalizeVerifiedPass`; async re-entrancy-guarded tick timer; trusted-window +
  native-confirm enforcement on `projects:upsert`; `config:update` strips
  `projects[]`; `isGatedTask` widened to include verify-configured projects.
- **`realtimeCompletionWatcher.ts`**: `isProjectGated` predicate so bare-`done` on
  a gated project isn't announced "finished" in the pre-stamp window.
- **UI**: `ProjectsSettings.tsx` verify inputs + security warning; `TasksKanban.tsx`
  mirrors the `verification` field across IPC.

## Architecture / Design Decisions
- **Fail-closed everywhere.** A verdict is only trustworthy if we know exactly which
  commit it describes. `recheckWorktreeClean` reads HEAD **before and after** status;
  a missing or mid-probe-moved HEAD is `infra`, never a clean acceptance. Both the
  reviewer-PASS finalize and the SKIP path require an exact head match to accept.
- **Two acceptance races closed.**
  1. *Reviewer-PASS race*: on a both-gates card, a PASS re-runs the cheap clean
     probe before finalizing (clean→pass, dirty→reopen, infra→park). Drift/stale
     re-gates rather than sticking pending.
  2. *Skip race*: the SKIP path (reviewer off, or trivial/not-risky diff) runs the
     same probe on verify-enabled projects, so a tree dirtied between verify and
     accept is reopened, not silently skipped-accepted. Review-only projects (no
     verify gate) accept directly — there is no cleanliness contract to uphold.
- **Security boundary.** `verifyCommand` is arbitrary code execution, so it can only
  be set through the trusted renderer window (`projects:upsert` demands a native OS
  confirm on any change), and the generic `config:update` IPC strips `projects[]`
  so an untrusted path can never inject a command.
- **Login-shell PATH.** A Finder-launched packaged app inherits a minimal PATH that
  lacks node/npm/nvm; without the override `npm test` exits 127 and is misread as a
  test failure. The override collapses case-variant `PATH`/`Path` keys so it can't
  be shadowed on Windows.
- **Bounded + isolated execution.** Detached group, stdin ignored, output capped to a
  redacted tail, and a real process-tree kill on timeout so a hung suite can't leak
  children or block the gate.

## Key Files
- `src/main/verifyRunner.ts` — runner + clean probe (the security-critical leaf).
- `src/main/reviewGate.ts` — two-stage async controller, single-flight, caches.
- `src/main/hive.ts` — `recordVerificationResult`, `finalizeVerifiedPass`, `openReview`.
- `src/main/index.ts` — dependency wiring + IPC firewall + trusted-window enforcement.
- `src/main/projects.ts` — config sanitizers + `stripPrivilegedConfigFields`.
- `test/verify-bookend.test.cjs`, `test/review-gate-controller.test.cjs`,
  `test/hive-review-gate.test.cjs` — coverage.

## Testing / Verification
- Real-git integration for the runner: clean pass, non-zero exit, dirty tree,
  short-circuit-on-dirty-before, timeout kill, expectedRoot identity mismatch,
  **unborn HEAD → infra**, scrubbed env (no secret leak), single-chunk truncation
  flagging, and `buildVerifyEnv` PATH-override collision.
- Controller: verify PASS→reviewer, verify FAIL/dirty/infra dispositions, cache hit,
  reviewer-PASS clean/dirty/infra/null re-check, duplicate-PASS coalescing,
  **skip-accept clean/dirty/infra/null**, trivial-skip on a both-gates project, and
  **PASS-drift re-gate** (not stuck pending).
- Hive mutators: `recordVerificationResult` + `finalizeVerifiedPass` disposition
  matrix (clean→pass, dirty→reopen, infra→blocked, stale, no-green).
- Full suite **47/47 files pass**; `tsc --noEmit -p tsconfig.node.json` clean.
- Two Codex review rounds; round-2 blockers (fail-open on unreadable/drifting HEAD;
  Windows PATH collision) fixed with dedicated tests before commit `a8459ad`.

## Dependencies / Side Effects
- Off by default: a project with no `verifyCommand` behaves exactly as before (the
  reviewer gate is unaffected). Turning it on gates completion on the command.
- `verifyCommand` changes require the trusted window + a native confirm; they can no
  longer ride the generic `config:update` path.
- If you add a new acceptance seam, it MUST run `recheckWorktreeClean` (or reuse
  `finalizeVerifiedPass`/`skipAccept`) and require an exact head match — do not accept
  a card on a clean-looking status without a verified-stable HEAD.
- Extends the reviewer gate documented in `docs/REVIEWER_GATE.md`.
