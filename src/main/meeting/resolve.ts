/**
 * Conservative resolution of meeting action-item owners → real hive agent ids, and
 * of a meeting → a first-class project. This is what turns "the summary model wrote
 * the string 'Jim'" into "assign card to agent jim-mswtpx1a on the 'projects' board",
 * WITHOUT ever inventing an assignee (a wrong owner is worse than no owner).
 *
 * DESIGN (from the plan review):
 *   - Owner resolution is EXACT-match only, in priority order:
 *       1. the raw text IS already a known agent id            → use it
 *       2. the raw text uniquely matches one agent's NAME       → use it
 *       3. the raw text uniquely matches a configured ALIAS     → use it
 *       4. (optional) restrict candidates to the meeting project → disambiguate
 *       5. otherwise LEAVE UNASSIGNED (route to the PM's triage) — never guess.
 *   - "me"/"joseph"/"i"/"myself" resolve to a HUMAN owner, never to Michael (Michael
 *     only proxies human *messaging*; he is not the human).
 *   - Project resolution is INDEPENDENT of the owner and prefers an explicit project
 *     chosen at record/file time; a fuzzy title/app match is only a suggestion.
 *
 * Pure + dependency-free (takes plain snapshots), so it is trivially unit-testable.
 */

/** Minimal agent shape this resolver needs (a snapshot of the live registry). */
export interface ResolvableAgent {
  id: string;
  name: string;
  orgRole?: 'orchestrator' | 'manager' | 'worker';
  projects?: string[];
  archived?: boolean;
  /** Optional explicit aliases the user configured (e.g. ['jimmy','jim h']). */
  aliases?: string[];
}

/** Minimal project shape for meeting→project resolution. */
export interface ResolvableProject {
  id: string;
  name: string;
  /** Optional match hints: repo basename, app names, keywords. */
  aliases?: string[];
  primaryManagerId?: string | null;
}

export type OwnerResolution =
  | { kind: 'agent'; agentId: string; method: 'id' | 'name' | 'alias'; rawOwner: string }
  | { kind: 'human'; rawOwner: string }
  | { kind: 'unassigned'; rawOwner: string; reason: 'empty' | 'unknown' | 'ambiguous'; candidates?: string[] };

const HUMAN_WORDS = new Set(['me', 'myself', 'i', 'joseph', 'joseph lewis', 'joe', 'boss', 'self']);

/** Normalize for comparison. Unicode-aware: lowercase + collapse whitespace, then
 *  strip only PUNCTUATION/symbols (\p{P}\p{S}) rather than everything non-ASCII — an
 *  ASCII-only strip collapsed non-Latin names (e.g. '王') to '' and mis-matched them
 *  to the wrong agent. Diacritics are folded via NFKD so "José" == "Jose". */
function norm(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a raw string has NO comparable content after normalization (all
 *  punctuation/symbols). Such a value must never match an agent — it would collapse
 *  to '' and equal any other empty-normalized name. */
function isEmptyNorm(n: string): boolean {
  return n.length === 0;
}

/**
 * Resolve a free-text owner to an agent id / human / unassigned. `projectId`, when
 * given, is used ONLY to disambiguate when a name matches multiple agents.
 */
export function resolveOwner(
  rawOwner: string | undefined | null,
  agents: ResolvableAgent[],
  projectId?: string
): OwnerResolution {
  const raw = (rawOwner ?? '').trim();
  if (!raw) return { kind: 'unassigned', rawOwner: raw, reason: 'empty' };
  const n = norm(raw);
  if (HUMAN_WORDS.has(n)) return { kind: 'human', rawOwner: raw };

  const live = agents.filter((a) => !a.archived);

  // (1) exact agent id (compared RAW, not normalized — ids are exact tokens).
  const byId = live.find((a) => a.id === raw);
  if (byId) return { kind: 'agent', agentId: byId.id, method: 'id', rawOwner: raw };

  // A raw owner that normalizes to empty (all punctuation/symbols) can only match
  // via the exact-id path above; it must NEVER name/alias-match (it would equal any
  // other empty-normalized token). Bail to unknown.
  if (isEmptyNorm(n)) return { kind: 'unassigned', rawOwner: raw, reason: 'unknown' };

  // (2) unique name match (skip agents whose own name normalizes to empty).
  let nameHits = live.filter((a) => { const an = norm(a.name); return !isEmptyNorm(an) && an === n; });
  // Track whether the candidate set came from names or aliases, so the audit `method`
  // stays accurate even after project disambiguation.
  let hitMethod: 'name' | 'alias' = 'name';
  // (3)/(4) if 0 name hits, try aliases; if >1, disambiguate by project.
  if (nameHits.length === 0) {
    const aliasHits = live.filter((a) => (a.aliases ?? []).some((al) => { const aln = norm(al); return !isEmptyNorm(aln) && aln === n; }));
    if (aliasHits.length === 1) {
      return { kind: 'agent', agentId: aliasHits[0].id, method: 'alias', rawOwner: raw };
    }
    if (aliasHits.length > 1) { nameHits = aliasHits; hitMethod = 'alias'; } // fall through to project disambiguation
  }

  if (nameHits.length === 1) {
    return { kind: 'agent', agentId: nameHits[0].id, method: hitMethod, rawOwner: raw };
  }
  if (nameHits.length > 1 && projectId) {
    const inProject = nameHits.filter((a) => (a.projects ?? []).includes(projectId));
    if (inProject.length === 1) {
      return { kind: 'agent', agentId: inProject[0].id, method: hitMethod, rawOwner: raw };
    }
  }
  if (nameHits.length > 1) {
    return { kind: 'unassigned', rawOwner: raw, reason: 'ambiguous', candidates: nameHits.map((a) => a.id) };
  }
  return { kind: 'unassigned', rawOwner: raw, reason: 'unknown' };
}

/**
 * Resolve a meeting to a project id. An explicit `preferred` (chosen at record/file
 * time) always wins. Otherwise we try an EXACT alias/name match against the window
 * app/title tokens — and only accept it when it is UNAMBIGUOUS. Ambiguity ⇒ null
 * (the meeting lands in an intake/triage state rather than being mis-filed).
 */
export function resolveMeetingProject(
  opts: { preferredProjectId?: string | null; windowApp?: string; windowTitle?: string; title?: string },
  projects: ResolvableProject[]
): { projectId: string | null; method: 'preferred' | 'alias' | 'none'; ambiguousCandidates?: string[] } {
  if (opts.preferredProjectId) {
    const exists = projects.some((p) => p.id === opts.preferredProjectId);
    if (exists) return { projectId: opts.preferredProjectId, method: 'preferred' };
  }
  const hay = norm([opts.windowApp, opts.windowTitle, opts.title].filter(Boolean).join(' '));
  if (!hay) return { projectId: null, method: 'none' };
  const tokens = new Set(hay.split(' ').filter((w) => w.length >= 3));
  const hits = projects.filter((p) => {
    const cands = [p.name, p.id, ...(p.aliases ?? [])].map(norm).filter(Boolean);
    return cands.some((c) => tokens.has(c) || (c.includes(' ') && hay.includes(c)));
  });
  if (hits.length === 1) return { projectId: hits[0].id, method: 'alias' };
  if (hits.length > 1) return { projectId: null, method: 'none', ambiguousCandidates: hits.map((p) => p.id) };
  return { projectId: null, method: 'none' };
}
