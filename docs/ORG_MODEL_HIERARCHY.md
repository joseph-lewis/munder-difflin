---
tags: [project-doc, munder-difflin, hierarchy, meetings, architecture]
date: 2026-08-17
status: in-progress
---
# Office Org Model — Hierarchy, Escalation, Roster-Aware Meetings

## Summary
Layered a real organizational hierarchy onto Munder Difflin's previously-flat agent
harness: a boss (human) → orchestrator (Michael/god) → per-project managers (Jim,
Dwight) → grunt workers ladder, with one-hop escalation, a real (non-god) human
approval endpoint, a transactional task ledger, and roster-aware meeting note-taking.
The autonomous git PR/pull-work half is designed + scaffolded but intentionally
deferred (needs a GitHub bot identity + branch protection to be a TRUE gate).

## What Changed
- **`orgRole` field** (`orchestrator|manager|worker`) on `AgentMeta` — distinct from
  the free-text `role` (job description). Persisted; preserved across respawn.
- **First-class `Project`** type in `HarnessConfig.projects` (stable `id`, `repoRoot`,
  `defaultBranch`, `githubRepo`, `primaryManagerId`, `reviewerIds`, `dispatchPolicy`).
  Projects are the ownership unit for escalation + pull-work.
- **One-hop escalation router** in `hive.ts`: `to:'manager'`/`'escalate'` resolves
  exactly one rung up (project PM → reportsTo → god); the recipient must explicitly
  re-escalate. Managers/god short-circuit correctly; a worker mis-set as a PM is not
  treated as a manager rung.
- **Real human endpoint**: `to:'human'` is NO LONGER an alias for god. It parks a
  durable ASK-ME record under `hive/human-inbox/`, fires `hive:humanAsk`, and is
  listable/ackable (`listHumanAsks`/`ackHumanAsk` + IPC + preload). This is what makes
  a genuine human approval gate possible.
- **Hop-counter fix**: replies no longer reset `hops` to 0 (loop-guard integrity).
- **Transactional task ledger**: `claimTask` (two-phase, rev-checked, lease-based),
  `patchTask` (rev-checked), `reapExpiredLeases`, `upsertTask` (idempotent, preserves
  in-flight ownership). New `HiveTask` fields: `projectId`, `rev`, `lease`, `source`,
  `due`, `rawOwner`.
- **Roster-aware meetings**: `resolve.ts` resolves action-item owners to REAL agent
  ids (exact id/name/alias; Unicode-aware; "me"/"joseph"→human; ambiguous→PM triage;
  never invented) and meetings→projects. Note-takers (the project's PM + members)
  gather in the boardroom via the office viz; the meeting manifest snapshots the
  resolved project + note-takers. Action items file as idempotent upserts.
- **Per-task reviewer gate** (ported from the Homer skill — see
  `docs/REVIEWER_GATE.md`): wires the previously-inert `Project.reviewerIds` into a
  real gate. A card that reaches `done` in a project with reviewers is held for an
  INDEPENDENT reviewer agent (never the assignee) that judges the pinned diff and
  returns a fail-closed PASS/FAIL. Only a cleared/skipped card is an ACCEPTED
  completion (`isAcceptedDone`); FAIL reopens for the worker (bounded) then parks +
  escalates one hop to the PM. New `HiveTask.review` state machine + `Project`
  `reviewPolicy`/`reviewMaxRounds`. In-app org gate only — the human is still the sole
  merger (`docs/GIT_BROKER_GATE.md`).

## Key Files
- `src/main/hive.ts` — orgRole/Project types, escalation router, human endpoint,
  transactional ledger, PROTOCOL.md refresh.
- `src/main/config.ts` — `Project` interface + `projects` config.
- `src/main/index.ts` — provider wiring (`setProjectsProvider`/`setHumanObserver`),
  meeting owner-resolution + upsert, `resolveProfile` note-taker selection, human-ask IPC.
- `src/main/meeting/resolve.ts` — conservative owner/project resolution.
- `src/main/meeting/index.ts` + `types.ts` — ProcessingProfile snapshot, note-taker payload.
- `src/renderer/src/scene/office/OfficeFloor.tsx` — roster-aware boardroom gather.
- `test/hive-escalation.test.cjs`, `test/hive-task-ledger.test.cjs`,
  `test/meeting-resolve.test.cjs` — 30 assertions covering the new behaviour.

## Testing / Verification
179/179 project tests pass; node+web typecheck clean. New tests cover: escalation
ladder (worker→PM→god→human), double-claim prevention, stale-rev rejection, lease
reaping, dead-lessee reclaim, idempotent upsert + in-flight ownership preservation,
Unicode/diacritic owner resolution, human-inbox path-traversal defense, and
human-ask list/ack.

## Codex review — findings addressed
Fixed: human-inbox path traversal (P1), `hive:humanAsk` wiring + stale PROTOCOL.md
(P1), upsert contradictory ownership (P2), orgRole lost on respawn (P2), Unicode
owner collapse (P2), `due` dropped in filing (P2), office gather could move busy
agents (P2), alias method mislabeled (P3).

## Deferred (by design — needs GitHub setup)
- **Pull dispatcher** + claim eligibility (project/role/deps/dispatchPolicy) + reap
  timer wiring (Codex P1#1/P1#2/P2#3) — build WITH the dispatcher.
- **GitHub true-gate**: one shared bot identity + branch protection so agents
  physically cannot merge to main (human = sole merge approver). Set up next session
  via the joseph-lewis Chrome profile.
- **PR workflow**: per-task branches, `gh` PR create/comment/review round-trip,
  SHA-bound human merge, main revalidates gates before merge.

## Dependencies / Side Effects
- Fully back-compatible: absent `orgRole`/`projects`/new task fields ⇒ legacy flat
  behaviour. Existing hives keep working; PROTOCOL.md now refreshes on bootstrap.
- The "talk" button was verified as already-complete: it just needs a BYOK OpenAI
  key (Settings → Voice); no code change.
