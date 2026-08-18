/**
 * Projects registry (main process) — validated CRUD over config.projects.
 *
 * A Project (see config.ts `Project`) makes escalation + pull-work deterministic:
 * it carries the repo root, default branch, GitHub slug, the project manager, the
 * reviewers, and the dispatch policy. This module is the ONE authoritative mutation
 * path (the renderer never writes config.projects wholesale).
 */

import { readConfig, writeConfig, type Project } from './config';

/** Project id: lowercase slug, 2–40 chars, a–z0–9-, no edge hyphen. */
const PROJECT_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const DISPATCH_POLICIES = ['assigned-only', 'pull-when-idle', 'auto'] as const;
const REVIEW_POLICIES = ['off', 'smart', 'every', 'risky-only'] as const;

/** A tool name in an approval policy: a bare Claude Code tool id (letters,
 *  digits, _-). Case-SENSITIVE (matches the exact tool_name a hook reports). */
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_APPROVAL_TOOLS = 40;

/**
 * Validate + normalize a tool-approval list (used for Project.approvalTools AND
 * the global HarnessConfig.approvalTools). Trims, drops blanks, dedups, rejects
 * non-strings / malformed / oversized names, and caps the list length. Returns a
 * stable, de-duplicated array or an error. Exported so the global-config path
 * can reuse the exact same gate.
 */
export function sanitizeToolList(
  input: unknown,
  label = 'approvalTools'
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: `${label} must be an array` };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') return { ok: false, error: `${label} entries must be strings` };
    const t = raw.trim();
    if (!t) continue; // silently drop blanks
    if (!TOOL_NAME_RE.test(t)) return { ok: false, error: `invalid tool name in ${label}: "${t.slice(0, 40)}"` };
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  if (out.length > MAX_APPROVAL_TOOLS) return { ok: false, error: `${label} may list at most ${MAX_APPROVAL_TOOLS} tools` };
  return { ok: true, value: out };
}

/**
 * Best-effort variant of sanitizeToolList: NEVER fails — drops individual
 * malformed/blank/duplicate entries and truncates to the cap. Used on the
 * fail-safe read/coerce paths (defensive reads of a hand-edited config, and the
 * `config:update` coercion) so ONE bad entry can't silently wipe an entire valid
 * policy (Codex P1-5). Non-arrays / non-strings yield an empty list.
 */
export function coerceToolList(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t || !TOOL_NAME_RE.test(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_APPROVAL_TOOLS) break;
  }
  return out;
}

export function listProjects(): Project[] {
  return readConfig().projects ?? [];
}

/** Validate a project shape (the upsert gate). Fail closed. */
export function validateProject(input: unknown): { ok: true; value: Project } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'project must be an object' };
  const r = input as Record<string, unknown>;

  const id = typeof r.id === 'string' ? r.id.trim().toLowerCase() : '';
  if (!PROJECT_SLUG_RE.test(id)) return { ok: false, error: 'id must be a lowercase slug (2–40 chars, a–z 0–9 -)' };
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (!name || name.length > 60) return { ok: false, error: 'name is required and must be <= 60 chars' };

  const value: Project = { id, name };

  if (r.repoRoot !== undefined) {
    if (typeof r.repoRoot !== 'string') return { ok: false, error: 'repoRoot must be a string' };
    const rr = r.repoRoot.trim();
    if (rr) value.repoRoot = rr;
  }
  if (r.defaultBranch !== undefined) {
    if (typeof r.defaultBranch !== 'string') return { ok: false, error: 'defaultBranch must be a string' };
    const b = r.defaultBranch.trim();
    // A branch name: no spaces, no control/space, no '..', not starting with '-'.
    if (b) {
      if (/\s/.test(b) || b.includes('..') || b.startsWith('-') || b.length > 100) return { ok: false, error: 'invalid defaultBranch' };
      value.defaultBranch = b;
    }
  }
  if (r.githubRepo !== undefined) {
    if (typeof r.githubRepo !== 'string') return { ok: false, error: 'githubRepo must be a string' };
    const g = r.githubRepo.trim();
    if (g) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(g)) return { ok: false, error: 'githubRepo must be owner/repo' };
      value.githubRepo = g;
    }
  }
  if (r.primaryManagerId !== undefined) {
    if (r.primaryManagerId === null) value.primaryManagerId = null;
    else if (typeof r.primaryManagerId === 'string') value.primaryManagerId = r.primaryManagerId.trim() || null;
    else return { ok: false, error: 'primaryManagerId must be a string or null' };
  }
  if (r.reviewerIds !== undefined) {
    if (!Array.isArray(r.reviewerIds)) return { ok: false, error: 'reviewerIds must be an array' };
    value.reviewerIds = r.reviewerIds.filter((x): x is string => typeof x === 'string');
  }
  // Review gate policy + budget must survive an edit (upsert REPLACES the project) —
  // dropping them here silently downgrades an 'every' gate to the default 'smart'.
  if (r.reviewPolicy !== undefined) {
    if (!REVIEW_POLICIES.includes(r.reviewPolicy as (typeof REVIEW_POLICIES)[number])) {
      return { ok: false, error: `reviewPolicy must be one of ${REVIEW_POLICIES.join(', ')}` };
    }
    value.reviewPolicy = r.reviewPolicy as Project['reviewPolicy'];
  }
  if (r.reviewMaxRounds !== undefined) {
    const n = r.reviewMaxRounds;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 10 || !Number.isInteger(n)) {
      return { ok: false, error: 'reviewMaxRounds must be an integer between 0 and 10' };
    }
    value.reviewMaxRounds = n;
  }
  if (r.dispatchPolicy !== undefined) {
    if (!DISPATCH_POLICIES.includes(r.dispatchPolicy as (typeof DISPATCH_POLICIES)[number])) {
      return { ok: false, error: `dispatchPolicy must be one of ${DISPATCH_POLICIES.join(', ')}` };
    }
    value.dispatchPolicy = r.dispatchPolicy as Project['dispatchPolicy'];
  }
  // Approval policy must survive an edit (upsert REPLACES the project) — dropping
  // it here would silently disable a project's human-approval gate.
  if (r.approvalTools !== undefined) {
    const t = sanitizeToolList(r.approvalTools, 'approvalTools');
    if (!t.ok) return { ok: false, error: t.error };
    value.approvalTools = t.value;
  }
  return { ok: true, value };
}

/**
 * The EFFECTIVE tool-approval policy for an agent: the GLOBAL list
 * (HarnessConfig.approvalTools) UNION the `approvalTools` of every project the
 * agent belongs to. A floater (`canWorkAnyProject`) gets the union across ALL
 * projects, since it can pick up work anywhere. Both lists are already
 * sanitized on write, but we re-sanitize defensively (config is user-editable on
 * disk). Returns a de-duplicated array.
 */
export function effectiveApprovalTools(agent: { projects?: string[]; canWorkAnyProject?: boolean }): string[] {
  const cfg = readConfig();
  return unionApprovalTools(
    { approvalTools: cfg.approvalTools, projects: (cfg.projects ?? []).map((p) => ({ id: p.id, approvalTools: p.approvalTools })) },
    agent
  );
}

/**
 * Pure union of the global approval list with the lists of the agent's projects.
 * Extracted so it's unit-testable WITHOUT reading config (which needs Electron's
 * `app`). Re-sanitizes each list defensively (config is user-editable on disk).
 */
export function unionApprovalTools(
  cfg: { approvalTools?: string[]; projects?: Array<{ id: string; approvalTools?: string[] }> },
  agent: { projects?: string[]; canWorkAnyProject?: boolean }
): string[] {
  const set = new Set<string>();
  // Defensive READ path: coerce (drop bad entries) rather than fail — a single
  // hand-edited malformed entry must not wipe an entire source list (Codex P1-5).
  for (const t of coerceToolList(cfg.approvalTools ?? [])) set.add(t);
  const projects = cfg.projects ?? [];
  const eligible = agent.canWorkAnyProject
    ? projects
    : projects.filter((p) => (agent.projects ?? []).includes(p.id));
  for (const p of eligible) {
    for (const t of coerceToolList(p.approvalTools ?? [])) set.add(t);
  }
  return Array.from(set);
}

/** Create or replace a project (validated). */
export function upsertProject(input: unknown): { ok: true; project: Project } | { ok: false; error: string } {
  const v = validateProject(input);
  if (!v.ok) return v;
  const next = listProjects().filter((p) => p.id !== v.value.id);
  next.push(v.value);
  writeConfig({ projects: next });
  return { ok: true, project: v.value };
}

/** Remove a project by id. Idempotent. */
export function removeProject(id: string): { ok: boolean } {
  writeConfig({ projects: listProjects().filter((p) => p.id !== id) });
  return { ok: true };
}
