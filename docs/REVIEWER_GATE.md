---
tags: [project-doc, munder-difflin, agents, review, hierarchy, architecture]
date: 2026-08-17
status: complete
---
# Per-Task Reviewer Gate ("Sentinel in the Loop")

## Summary

Ported the highest-value idea from the **Homer** skill (the fresh-context
OpenAI-endpoint coding loop) into Munder Difflin's org model: a **per-task review
gate**. When a kanban card whose project declares `reviewerIds` reaches `done`, an
**independent reviewer agent** (a different agent than the assignee — never
self-review) reads the exact task + the pinned git diff and returns a **fail-closed
PASS/FAIL**. Only a card the reviewer cleared (or that smart-policy waived) counts as
an **accepted completion**. A FAIL reopens the card for the same worker (within a
bounded budget) or, past budget, parks it `blocked` and escalates one hop to the
project manager.

This wires the previously-stubbed `Project.reviewerIds` field (it existed in config
but did nothing) into a real gate, and slots directly into the in-progress org-model
work (escalation ladder, transactional task ledger) and alongside the git-broker gate.

**Critical framing:** this is an **in-app org gate**, NOT a GitHub gate. It never
touches GitHub mergeability — the human remains the only merger (see
`docs/GIT_BROKER_GATE.md`). A reviewer PASS means "the office accepts this task's
work", not "this may merge".

## What Changed

### Phase A — ledger hardening (make the gate un-eraseable + acceptance a real concept)
- **`HiveTask.review: TaskReview`** — a durable per-task state machine on the ledger:
  `awaiting → pending → pass | fail | blocked | skipped`, carrying `attemptId`,
  `requestMessageId`, pinned `baseSha`/`headSha`, `diffHash`, `fixRounds`,
  `infraAttempts`, `requestedAt`. All optional ⇒ back-compat (absent ⇒ legacy: a
  bare `done` is accepted).
- **`isAcceptedDone(task, {gated?})`** — the ONE acceptance predicate every downstream
  consumer must use instead of `status === 'done'`. A gated card is accepted only when
  its review is `pass`/`skipped`. The `gated` flag closes the brief window between a
  card going `done` and the gate observer stamping a review record onto it.
- **`writeTasks()` is now atomic** (temp-file + rename) — a concurrent reader never
  sees a torn ledger.
- **Renderer `parseTasks()` now PRESERVES** `review` + `projectId`/`rev`/`lease`/
  `source`/`due`/`rawOwner`/`result`/`slack`/`webhook` as opaque passthrough. Before,
  `parseTasks` whitelisted a handful of fields and DROPPED the rest, so any wholesale
  `hiveWriteTasks` (an optimistic kanban move) would silently ERASE the org model and
  the review record. This was the single most dangerous bypass.
- **Completion consumers gated** on `isAcceptedDone`: the Slack done-notifier
  (baseline + loop), the webhook done-observer, the webhook GET status lookup (reports
  `doing`/no-result while pending), and the realtime voice completion watcher (both the
  card-done branch and the assignee-reply branch — a gated card doesn't announce
  "finished" until the reviewer clears it).

### Phase B — the gate
- **`config.Project.reviewPolicy`** (`off` | `smart` | `every` | `risky-only`) +
  **`reviewMaxRounds`** (default 1). `projects.ts validateProject` now validates +
  PRESERVES both across an edit (an upsert replaces the project, so dropping them
  would silently downgrade the gate).
- **Hive transactional mutators** (single-writer main process, rev-checked via
  `writeTasks`): `openReview`, `markReviewPending`, `markReviewSkipped`,
  `recordReviewVerdict`, `blockReviewInfra`.
- **`reviewGate.ts`** — pure, injected-deps, unit-testable module:
  - `effectivePolicy` (reviewers ⇒ `smart` default, else `off`).
  - `decideReview` — smart classification: skip trivial/docs-only small diffs; ALWAYS
    review risk paths (auth/payment/migration/delete/secret/config) or large/truncated
    diffs; block a done card with an EMPTY diff (suspicious).
  - `pickReviewer` — eligibility: in `reviewerIds`, not the assignee, live PTY, not
    archived/assistant, receivable provider; prefers a **different provider family**.
  - `parseVerdict` — **fail-closed**, anchored to the reviewer's FIRST meaningful line;
    only an exact `VERDICT: PASS` accepts (trailing prose, a missing separator, or a
    buried token all FAIL). Empty ⇒ null (infra, not a substantive fail).
  - `buildReviewPrompt` — fences the untrusted task + diff as DATA; mandates the
    first-line verdict contract.
  - `ReviewGateController` — `tick()` (event/reconciliation dispatch) + `onRouted()`
    (verdict capture), both over injected deps.
- **`index.ts` wiring** — `computeReviewDiff` (main-side READ-ONLY git, merge-base
  `base..HEAD` from the agent's authoritative `gitContext` worktree, 200 KB cap,
  `diffHash`, fail-closed on any git error), the controller instantiated with real
  deps, verdict capture via the NEW additive `hive.subscribeRoutedObserver` (does not
  clobber closing-time's single observer), and a 5 s reconciliation timer.

### Phase C — proactive intervention
- Review **FAIL → reopen (within budget) → block + one-hop manager escalation** gives
  managers proactive intervention on repeated failure (deduped per attempt), rather
  than waiting for a worker to ask for help.
- Spiral/stall detection **reuses the existing circuit breaker** (`breaker.ts` already
  detects identical-tool loops, error storms, no-progress) — deliberately NOT
  duplicated. A full stronger-model "Prime takeover" (Homer-style) is deferred: MD
  workers aren't tiered the way Homer's single loop is, and MD spawns opaque `claude`
  PTYs rather than owning the model loop.

## Architecture / Design Decisions

- **Fail-closed everywhere.** Only an exact first-line `VERDICT: PASS` accepts. A blank
  / garbage / unparseable / timed-out / reviewer-offline / diff-error outcome NEVER
  auto-passes. A PASS is additionally re-validated against the CURRENT worktree HEAD
  before it's honoured — an unreadable HEAD or any drift discards the PASS and
  re-reviews (never accept work we can't confirm matches what was reviewed).
- **Independent reviewer, never self-review.** The reviewer is chosen from the
  project's `reviewerIds`, must be a live agent other than the assignee, and a
  different provider/model family is preferred (mirrors Homer's "a reviewer never
  accepts its own work").
- **No fail-open when a reviewer is missing.** No eligible reviewer online, or a diff
  that can't be computed ⇒ PARK the card `blocked` + escalate. `reviewPolicy` is a
  gate, not a suggestion.
- **Pinned SHAs + diff hash.** Each review binds `baseSha`/`headSha`/`diffHash`; a
  reply is accepted only when its `attemptId` + `requestMessageId` + `reviewerId` match
  the live pending review (replay/stale defence), and the pinned HEAD still matches.
- **Cumulative fix budget.** `fixRounds` is cumulative across a task's whole review
  cycle and is NOT reset by a worker's repair commit (a repair changes HEAD) — else a
  fail→commit→done loop could run forever without hitting `budget_exhausted`.
- **Bounded infra retries.** Empty verdict / pending-timeout / stale-head re-dispatch a
  bounded number of times (`INFRA_RETRY_LIMIT`, `PENDING_REVIEW_TIMEOUT_MS`) then park
  for a human — infra hiccups never silently strand a card OR burn a worker fix round.
- **Untrusted reviewer prose.** Reviewer findings are treated as prompt-injection
  surface: capped (`capFindings` persisted, `capFindingsForRelay` on the wire) and
  fenced as DATA when relayed to the worker/manager.

## Accepted v1 limitations — DO NOT "re-fix" without the user asking

Reviewed across two Codex xhigh passes (REVIEW_IDs `mdiff-reviewer-gate-impl-8842`,
`mdiff-reviewer-gate-verify-5610`). Codex explicitly agreed both are **acceptable
documented v1 limitations for an advisory, human-merge-only gate**:

- **(A) Diff scoping is agent-branch-wide, not per-task.** `computeReviewDiff` uses
  `merge-base(baseBranch, HEAD)..HEAD` on the agent's `agent/<slug>/work` branch, which
  can include earlier commits from a PRIOR task on the same branch. Mitigation: an
  EMPTY diff on a done card is blocked (`diff_error`), catching the "task B has no new
  commit" case. A true fix needs a **per-task base SHA** recorded when work starts (a
  gitContext change) or a per-task branch. Deferred.
- **(B) Renderer wholesale writes have no `rev` CAS.** The `hive:writeTasks` IPC path
  replaces the whole ledger; a stale in-renderer snapshot could overwrite a concurrent
  main-side `patchTask`. Mitigation: `parseTasks` now PRESERVES the `review` record (no
  field-drop erasure), so the gate can't be silently deleted — the residual is a
  stale-snapshot lost-update race. A true fix is the **task-store CAS rewrite** (typed
  `createTask`/`patchTask`/`deleteTask` IPC with `expectRev`, a top-level ledger rev).
  Deferred as its own foundational piece.

## Key Files

- `src/main/reviewGate.ts` — the gate: pure decision logic + `ReviewGateController`.
- `src/main/hive.ts` — `TaskReview` type, `isAcceptedDone`, the review mutators,
  atomic `writeTasks`, additive `subscribeRoutedObserver`, `capFindings`.
- `src/main/config.ts` — `Project.reviewPolicy` + `reviewMaxRounds`.
- `src/main/projects.ts` — validates + preserves the review policy across edits.
- `src/main/index.ts` — `computeReviewDiff`, `isGatedTask`, controller wiring, timer,
  and the gated Slack/webhook/completion consumers.
- `src/main/realtimeCompletionWatcher.ts` — voice completion gated on acceptance.
- `src/renderer/src/components/TasksKanban.tsx` — `parseTasks` passthrough +
  renderer-side `isAcceptedDone`.

## Testing / Verification

- `test/review-gate.test.cjs` (pure): fail-closed `parseVerdict` (incl. the exact
  fail-open cases Codex found — `VERDICTPASS`, trailing prose after PASS), smart
  classification, reviewer eligibility (never self, prefer different family),
  `capFindingsForRelay`.
- `test/hive-review-gate.test.cjs`: state machine + `isAcceptedDone` (pass/fail/reopen/
  block/skip, stale reply rejection, cumulative fix budget across a repair commit).
- `test/review-gate-controller.test.cjs`: tick dispatch/skip/park, verdict PASS/FAIL
  relay, stale-/unreadable-HEAD discard, drifted-accepted re-review, empty-verdict
  re-dispatch, spoofed-reply rejection, ungated no-op.
- `test/projects-review-policy.test.cjs`: policy fields round-trip + validation.
- Full suite **253/253**; `tsc` (node + web) clean (excluding a pre-existing,
  unrelated integration WIP type error in `index.ts` not touched by this work).

## Dependencies / Side Effects

- If you add a completion consumer (anything that reacts to a card being `done`), gate
  it on `isAcceptedDone(task, { gated: isGatedTask(task) })`, not `status === 'done'`.
- If you add a renderer write path for tasks, it MUST preserve the `review` field (go
  through `parseTasks` or spread the existing card) until the task-store CAS lands.
- The gate only activates for a project with a non-empty `reviewerIds` and
  `reviewPolicy !== 'off'`. Projects without reviewers behave exactly as before.

