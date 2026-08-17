// gitMerge.ts — the HUMAN-ONLY merge path + PR reads for the PR panel.
//
// This is the ONLY place a PR is merged, and it is reachable ONLY from a
// validated app window via IPC (never from the agent broker socket). It runs
// `gh pr merge` with the USER's credentials, bound to an EXACT head SHA
// (--match-head-commit) so an agent can't slip a new commit in between the human
// reviewing and confirming (TOCTOU). Never uses --admin or --auto.
//
// Uses the same hardened runner + clean auth env as the broker.

import { runTool, type RunnerDeps } from './gitBrokerRunner';

export type MergeStrategy = 'squash' | 'merge' | 'rebase';

export interface PrSummary {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headSha: string;
  url: string;
  author: string;
  mergeable?: string;
  reviewDecision?: string;
}

export interface GitMergeDeps extends RunnerDeps {
  brokerWorkDir: () => string;
  audit: (e: { at: number; op: string; repo: string; prNumber: number; sha?: string; ok: boolean; error?: string; by: 'human' }) => void;
}

/** Per-(repo,pr) mutex so two clicks can't race a merge. */
const mergeLocks = new Set<string>();

function repoOk(repo: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(repo);
}

/** List open PRs for the panel (with head SHA for the SHA-bound merge). */
export async function listPrsForPanel(repo: string, deps: GitMergeDeps, state = 'open'): Promise<{ ok: boolean; prs?: PrSummary[]; error?: string }> {
  if (!repoOk(repo)) return { ok: false, error: 'invalid repo (owner/repo)' };
  const st = ['open', 'closed', 'merged', 'all'].includes(state) ? state : 'open';
  const r = await runTool({
    tool: 'gh',
    args: ['pr', 'list', '--repo', repo, '--state', st, '--limit', '50', '--json', 'number,title,state,isDraft,headRefName,baseRefName,headRefOid,url,author,mergeable,reviewDecision'],
    cwd: deps.brokerWorkDir()
  }, deps);
  if (!r.ok) return { ok: false, error: r.stderr || r.error || 'gh pr list failed' };
  try {
    const raw = JSON.parse(r.stdout || '[]') as Array<Record<string, unknown>>;
    const prs: PrSummary[] = raw.map((p) => ({
      number: Number(p.number) || 0,
      title: String(p.title ?? ''),
      state: String(p.state ?? ''),
      isDraft: Boolean(p.isDraft),
      headRefName: String(p.headRefName ?? ''),
      baseRefName: String(p.baseRefName ?? ''),
      headSha: String(p.headRefOid ?? ''),
      url: String(p.url ?? ''),
      author: typeof p.author === 'object' && p.author ? String((p.author as Record<string, unknown>).login ?? '') : '',
      mergeable: p.mergeable ? String(p.mergeable) : undefined,
      reviewDecision: p.reviewDecision ? String(p.reviewDecision) : undefined
    }));
    return { ok: true, prs };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Fetch one PR's current head SHA + state (the confirm-time re-fetch). */
export async function viewPr(repo: string, number: number, deps: GitMergeDeps): Promise<{ ok: boolean; pr?: PrSummary; error?: string }> {
  if (!repoOk(repo)) return { ok: false, error: 'invalid repo' };
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: 'invalid PR number' };
  const r = await runTool({
    tool: 'gh',
    args: ['pr', 'view', String(number), '--repo', repo, '--json', 'number,title,state,isDraft,headRefName,baseRefName,headRefOid,url,author,mergeable,reviewDecision'],
    cwd: deps.brokerWorkDir()
  }, deps);
  if (!r.ok) return { ok: false, error: r.stderr || r.error || 'gh pr view failed' };
  try {
    const p = JSON.parse(r.stdout || '{}') as Record<string, unknown>;
    return {
      ok: true,
      pr: {
        number: Number(p.number) || 0,
        title: String(p.title ?? ''),
        state: String(p.state ?? ''),
        isDraft: Boolean(p.isDraft),
        headRefName: String(p.headRefName ?? ''),
        baseRefName: String(p.baseRefName ?? ''),
        headSha: String(p.headRefOid ?? ''),
        url: String(p.url ?? ''),
        author: typeof p.author === 'object' && p.author ? String((p.author as Record<string, unknown>).login ?? '') : '',
        mergeable: p.mergeable ? String(p.mergeable) : undefined,
        reviewDecision: p.reviewDecision ? String(p.reviewDecision) : undefined
      }
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Mark a draft PR ready for review — HUMAN-ONLY (only reachable from the merge
 *  IPC after a trusted-window check). Serialized per (repo,pr). */
export async function markReady(
  opts: { repo: string; number: number },
  deps: GitMergeDeps
): Promise<{ ok: boolean; error?: string }> {
  const { repo, number } = opts;
  if (!repoOk(repo)) return { ok: false, error: 'invalid repo' };
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: 'invalid PR number' };
  const key = `${repo}#${number}:ready`;
  if (mergeLocks.has(key)) return { ok: false, error: 'operation already in progress' };
  mergeLocks.add(key);
  try {
    const r = await runTool({ tool: 'gh', args: ['pr', 'ready', String(number), '--repo', repo], cwd: deps.brokerWorkDir() }, deps);
    deps.audit({ at: Date.now(), op: 'mark-ready', repo, prNumber: number, ok: r.ok, error: r.ok ? undefined : (r.stderr || r.error), by: 'human' });
    if (!r.ok) return { ok: false, error: r.stderr || r.error || 'gh pr ready failed' };
    return { ok: true };
  } finally {
    mergeLocks.delete(key);
  }
}

/** Merge a PR — HUMAN-ONLY. Requires the exact head SHA AND base branch the human
 *  confirmed; the merge is bound to the SHA via --match-head-commit so a new agent
 *  commit can't sneak in, and we reject if the PR's base was retargeted (#12).
 *  Never --admin, never --auto. Serialized per (repo,pr). */
export async function mergePr(
  opts: { repo: string; number: number; sha: string; base?: string; strategy: MergeStrategy; deleteBranch?: boolean },
  deps: GitMergeDeps
): Promise<{ ok: boolean; error?: string; merged?: boolean }> {
  const { repo, number, sha, strategy } = opts;
  if (!repoOk(repo)) return { ok: false, error: 'invalid repo' };
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: 'invalid PR number' };
  if (!/^[0-9a-f]{7,64}$/.test(sha)) return { ok: false, error: 'invalid head SHA' };
  if (!['squash', 'merge', 'rebase'].includes(strategy)) return { ok: false, error: 'invalid strategy' };

  const key = `${repo}#${number}`;
  if (mergeLocks.has(key)) return { ok: false, error: 'a merge is already in progress for this PR' };
  mergeLocks.add(key);
  try {
    // Re-fetch and require the SHA to still match (defense in depth beyond
    // --match-head-commit, and gives a clear error if it drifted).
    const cur = await viewPr(repo, number, deps);
    if (!cur.ok || !cur.pr) return { ok: false, error: cur.error || 'could not re-fetch PR' };
    if (cur.pr.state.toLowerCase() !== 'open') return { ok: false, error: `PR is not open (state: ${cur.pr.state})` };
    if (cur.pr.isDraft) return { ok: false, error: 'PR is a draft — mark it ready first' };
    if (cur.pr.headSha && cur.pr.headSha !== sha) {
      return { ok: false, error: `head moved since you reviewed (was ${sha.slice(0, 8)}, now ${cur.pr.headSha.slice(0, 8)}) — re-review before merging` };
    }
    // Bind the BASE branch too: a PR can be retargeted to a different protected
    // branch without changing its head SHA (#12). Refuse if it drifted from what
    // the human reviewed.
    if (opts.base && cur.pr.baseRefName && cur.pr.baseRefName !== opts.base) {
      return { ok: false, error: `PR base was retargeted (was ${opts.base}, now ${cur.pr.baseRefName}) — re-review before merging` };
    }
    const strat = strategy === 'squash' ? '--squash' : strategy === 'rebase' ? '--rebase' : '--merge';
    const args = ['pr', 'merge', String(number), '--repo', repo, strat, '--match-head-commit', sha];
    if (opts.deleteBranch) args.push('--delete-branch');
    const r = await runTool({ tool: 'gh', args, cwd: deps.brokerWorkDir(), timeoutMs: 90_000 }, deps);
    deps.audit({ at: Date.now(), op: `merge:${strategy}`, repo, prNumber: number, sha, ok: r.ok, error: r.ok ? undefined : (r.stderr || r.error), by: 'human' });
    if (!r.ok) return { ok: false, error: r.stderr || r.error || 'gh pr merge failed' };
    return { ok: true, merged: true };
  } finally {
    mergeLocks.delete(key);
  }
}
