// gitContext.ts — the authoritative record of "which agent owns which git branch".
//
// The git broker must be able to answer, for a caller identified ONLY by its
// capability token: what is this agent's id, its worktree path, the exact branch
// it is allowed to publish, and which project (→ canonical repo + base branch)
// the PR targets. That truth must come from MAIN-PROCESS state established at
// spawn — never from anything the agent sends — so an agent can't claim another
// agent's branch or push to an arbitrary ref.
//
// This module is the single source of that truth, keyed by the PTY/session id
// (the same id used for worktreePaths in index.ts). It is deliberately tiny and
// electron-free so it is unit-testable and can't accrete policy.

import { createHash } from 'node:crypto';

/** Validated branch-name segment: lowercase alnum + ._- , no slashes, non-empty. */
export function slugSegment(input: string, fallback = 'x'): string {
  const s = (input || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return s || fallback;
}

/** A short collision-resistant tag derived from the FULL, un-truncated input.
 *  Distinct or normalization-equivalent agent ids (which would otherwise collapse
 *  to the same slug after lowercasing/truncation) get distinct branches (#13). */
export function shortHash(input: string, len = 8): string {
  return createHash('sha256').update(input || '', 'utf8').digest('hex').slice(0, len);
}

/** Build the canonical agent branch name `agent/<owner>-<h>/<task>`.
 *  `owner` is a slug of the agent id PLUS a hash of the FULL agent id, so two
 *  different ids can never share a branch even if their slugs collide. `task` is
 *  a slug of the task id/title (or 'work' when none). */
export function agentBranchName(owner: string, task?: string): string {
  const ownerSlug = slugSegment(owner, 'agent');
  const h = shortHash(owner);
  return `agent/${ownerSlug}-${h}/${slugSegment(task ?? 'work', 'work')}`;
}

/** A full git ref matcher for an agent branch — used to VALIDATE that a branch a
 *  worktree is on is genuinely an agent branch (defense in depth). */
export function isAgentBranch(branch: string): boolean {
  return /^agent\/[a-z0-9._-]+\/[a-z0-9._-]+$/.test(branch);
}

export interface AgentGitContext {
  /** PTY/session id (map key). */
  sessionId: string;
  /** The hive agent id (its identity; drives attribution + branch owner). */
  agentId: string;
  /** Display name, for attribution. */
  agentName?: string;
  /** Org role, for attribution ('manager'|'worker'|'orchestrator'). */
  orgRole?: string;
  /** Absolute path to the agent's isolated worktree. */
  worktreePath: string;
  /** The original repo the worktree was cut from (canonical repo root). */
  originRepo: string;
  /** The exact branch this agent is allowed to publish (agent/<owner>/<task>). */
  branch: string;
  /** Project id the PR targets (→ canonical repo + base branch), if resolved. */
  projectId?: string | null;
  /** Base branch PRs target (project default; resolved at spawn). */
  baseBranch: string;
  /** When this context was established (epoch ms) — lets the broker expire stale. */
  createdAt: number;
}

/** In-memory registry of agent git contexts, keyed by session id. Never
 *  persisted (a token is only valid for a live PTY generation). */
export class GitContextRegistry {
  private readonly bySession = new Map<string, AgentGitContext>();

  set(ctx: AgentGitContext): void {
    this.bySession.set(ctx.sessionId, ctx);
  }

  get(sessionId: string): AgentGitContext | undefined {
    return this.bySession.get(sessionId);
  }

  /** Look up by AGENT id (not session) — used when the broker knows the agent id
   *  from a capability but wants the latest context. Returns the most recently
   *  created context for that agent. */
  getByAgent(agentId: string): AgentGitContext | undefined {
    let best: AgentGitContext | undefined;
    for (const ctx of this.bySession.values()) {
      if (ctx.agentId === agentId && (!best || ctx.createdAt > best.createdAt)) best = ctx;
    }
    return best;
  }

  delete(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  clear(): void {
    this.bySession.clear();
  }
}
