---
tags: [project-doc, munder-difflin, git, security, agents]
date: 2026-08-17
status: complete
---
# On-Our-End GitHub Gate (Git Broker)

## Summary

Munder Difflin runs multiple autonomous AI CLI agents. This system lets those
agents contribute to GitHub — publish a branch, open a PR, comment, leave an
advisory review — **without ever holding GitHub credentials**, and guarantees on
the **app side** (not via GitHub branch protection) that:

- agents can only push to **their own** `agent/<slug>-<hash>/<task>` branch,
- agents can **never** approve or merge, and
- **only the human (Joseph)** can merge, from a PR panel inside the app.

The gate is enforced by credential isolation + a trusted main-process broker.
GitHub itself is not relied on to distinguish "human" from "agent."

## What it enforces (and how)

1. **No agent credentials.** Every agent PTY is spawned with GitHub/gh/SSH
   credentials stripped and deny-routed (`agentEnvGuard.ts`): `GH_TOKEN` set to an
   invalid deny value, `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND`/askpass pointed
   at non-interactive deny scripts, `GIT_CONFIG_GLOBAL/SYSTEM` pointed at a
   credential-less config. `HOME` is **not** repointed (so LLM-provider auth like
   `~/.claude` keeps working).

2. **The only GitHub surface is `md-git`.** A CLI shim (`hive.ts` `MD_GIT_SHIM`)
   + PATH launchers are injected per spawn. It has no credentials; it POSTs to the
   loopback **broker** using a per-agent capability token (`MD_GIT_BROKER_URL` /
   `MD_GIT_BROKER_TOKEN`) granted at spawn and revoked at teardown.

3. **The broker holds the trust** (`gitBroker.ts`). Loopback-only HTTP server.
   Every request is checked for: loopback source, a live capability token, and a
   live **git context** (`gitContext.ts`) keyed by the PTY session. Identity,
   branch, project and base branch come from that **main-process context**, never
   from the request body.

4. **Publish is pinned to the agent's own branch.** `opPublish` verifies the
   worktree is on the expected `agent/*` branch, resolves the exact HEAD OID,
   confirms it is a commit object, then pushes exactly `<oid>:refs/heads/<branch>`
   with `--force-with-lease` to the canonical HTTPS remote. It cannot target
   `main` or another agent's branch.

5. **Reviews are advisory only.** `opPrReview` always runs `gh pr review
   --comment` — never `--approve`/`--request-changes` — so an agent cannot affect
   GitHub mergeability. The agent's "looks-good / requests-changes" opinion is
   rendered in the attribution banner as an explicit *advisory* note.

6. **Human-only merge** (`gitMerge.ts` + `git:prMerge` IPC). Reachable only from a
   trusted app window (main frame + packaged-app origin). Re-fetches the PR, binds
   the exact head SHA (`--match-head-commit`) **and** the base branch, shows a
   native OS confirm dialog, and runs `gh pr merge` with the user's credentials.
   Never `--admin`, never `--auto`. Per-PR mutex. There is also a human-only
   `git:prReady` to take a draft PR out of draft.

7. **Attribution can't be forged** (`gitAttribution.ts`). The broker injects a
   trusted `— Name (Role · Project)` banner and cleans agent-supplied bodies:
   rejects reserved broker markers, banner spoof lines (including ones hidden in
   markdown blockquote/emphasis), and command-shaped chatops (`/merge`, `bors r+`,
   `@mergifyio merge`, prow `/approve`, …). Plain reviewer prose is allowed.

## Accepted limitations — DO NOT "re-fix" these

These were reviewed (Codex xhigh, REVIEW_ID `broker-gate-7729`) and **decided by
the user (2026-08-17)**. They are deliberate, not bugs. A future session should
not re-litigate them without the user asking.

### Same-repo `agent/*` branches — NOT a fork model (Codex #15)

Agents push to a locked-down `agent/*` branch on the **same canonical repo**, and
PRs are same-repo. We deliberately did **not** build a per-agent fork model
(push-to-fork, PR fork→upstream). Rationale: simpler, works with a single repo,
and the human is still the only merger. If cross-repo fork isolation is ever
wanted, that's a new feature, not a fix.

### Same-UID ceiling — "best-effort", never "Enforced" (Codex #1/#3/#8/#10)

Agents run as the **same macOS user** as the app. That means a determined agent
running arbitrary shell could, in principle, read another process's environment
(steal a sibling token), replace a `gh`/`git` binary on its PATH, or tamper the
audit log. In-process guardrails raise the bar substantially but are **not a hard
security boundary**. The UI label reflects this honestly ("best-effort in-app
guardrails", tiers active/degraded/unknown) and **must never claim "Enforced"**.
A true hard wall would require OS-level isolation (separate user / sandbox /
container per agent). The user has **accepted best-effort for now**; revisit only
on request.

## Fixed in review (these WERE bugs — keep them fixed)

`#2` git-hook execution on push (now `core.hooksPath=null` + `--no-verify` +
`credential.helper=''`), `#5` token-revocation race (reserve slot before await,
re-resolve after body read, body deadline), `#6` broadened chatops denylist
(command-shaped only), `#7` global-regex `lastIndex` bypass + blockquote banner
spoof, `#11` privileged IPC origin/main-frame check, `#12` base-branch retarget
binding, `#13` branch collision via full-id hash, `#16` human-only mark-ready,
`#17` honest label wording, `#18` broker-bind startup race.

## Key files

- `src/main/agentEnvGuard.ts` — strips/deny-routes agent GitHub/SSH creds.
- `src/main/gitContext.ts` — authoritative per-session agent git context + branch
  naming (`agent/<slug>-<sha8>/<task>`).
- `src/main/gitBroker.ts` — loopback broker, capability tokens, publish / pr-open
  / pr-comment / pr-review / pr-list / pr-view.
- `src/main/gitBrokerRunner.ts` — hardened git/gh runner (abs exe, clean auth env,
  stdin bodies, caps, sanitized stderr).
- `src/main/gitAttribution.ts` — trusted banner + agent-body sanitization.
- `src/main/gitMerge.ts` — human-only merge / mark-ready / PR reads.
- `src/main/index.ts` — spawn wiring (grant/inject/revoke), `git:*` IPC, trusted
  window check, broker lifecycle.
- `src/main/hive.ts` — `md-git` shim + PATH launchers.
- `src/preload/index.ts` — `window.cth.git.*` (guardStatus/prList/prView/prMerge/
  prReady).
- `src/renderer/src/components/git/PrPanel.tsx` — human PR panel + honest guard
  badge, mounted in `GitTab` "pull requests" section.

## Testing / verification

`test/git-broker.test.cjs` — adversarial tests with **fake git/gh executables**
that record `argv/cwd/stdin`, asserting: pinned refspec + `--force-with-lease` +
canonical remote; wrong-branch worktree refusal; advisory-only review (never
`--approve`); bodies over stdin (never argv); token auth / revoke / no-context;
input validation; attribution spoof + chatops rejection with prose allow-listed;
branch-collision resistance. Full suite: **196/196**, tsc (node+web) + lint clean.
