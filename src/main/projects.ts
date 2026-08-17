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
  return { ok: true, value };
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
