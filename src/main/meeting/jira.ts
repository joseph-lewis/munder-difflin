/**
 * Jira — READONLY cross-reference source (main process).
 *
 * Reuses the user's registered "Jira" integration record (baseUrl + encrypted
 * Authorization header) rather than inventing new auth. We ONLY issue readonly
 * JQL searches (`POST /search` is a read in Jira's API — it returns issues, it
 * does not mutate). No issue is ever created or transitioned from here.
 *
 * If an action item's distinctive keywords match an existing Jira issue, that's
 * an authoritative "already-tracked" (open) or "likely-done" (resolved) signal,
 * so the item is held back from becoming a duplicate TODO.
 *
 * Auth is injected (getRecord/getSecret) so this stays testable and so the
 * secret is only ever read in the main process — never logged, never returned.
 */
import type { CrossRefSource, CrossRefEvidence } from './crossref';
import { keywordsFor } from './crossref';

/** The subset of an IntegrationRecord we need (kept local to avoid a hard dep). */
export interface JiraRecordLite {
  id: string;
  baseUrl: string;           // e.g. https://acme.atlassian.net/rest/api/3
  authType: 'none' | 'bearer' | 'header' | 'github';
  authHeader?: string;       // for authType 'header' (Jira preset uses 'Authorization')
  secretRef?: string;
  enabled: boolean;
}

export interface JiraDeps {
  /** Resolve the enabled Jira integration record, or undefined if not configured. */
  getRecord: () => JiraRecordLite | undefined;
  /** Decrypt a secret by ref (MAIN-ONLY). Undefined if absent. */
  getSecret: (ref: string | undefined) => string | undefined;
}

const JIRA_TIMEOUT_MS = 12_000;

/** Build the auth header pair for a Jira record, or null if it can't (disabled /
 *  no secret / unsupported auth). */
function authHeaderFor(rec: JiraRecordLite, secret: string | undefined): { name: string; value: string } | null {
  if (!rec.enabled) return null;
  if (rec.authType === 'none') return null; // Jira always needs auth
  if (!secret) return null;
  if (rec.authType === 'bearer' || rec.authType === 'github') {
    return { name: 'Authorization', value: `Bearer ${secret}` };
  }
  // 'header' — the Jira preset stores the full "Basic <base64>" value and injects
  // it under Authorization. Honor the record's configured header name.
  return { name: rec.authHeader || 'Authorization', value: secret };
}

/** Escape a term for embedding inside a JQL quoted string. */
function jqlQuote(term: string): string {
  return `"${term.replace(/["\\]/g, '\\$&')}"`;
}

/**
 * Run one readonly JQL search. Returns a small set of matching issues. Never
 * throws — resolves { ok:false } on any error so cross-ref degrades gracefully.
 */
export async function jiraSearch(
  deps: JiraDeps,
  jql: string,
  maxResults = 5
): Promise<{ ok: boolean; issues: Array<{ key: string; summary: string; status: string; statusCategory: string }>; error?: string }> {
  const rec = deps.getRecord();
  if (!rec) return { ok: false, issues: [], error: 'no enabled Jira integration' };
  const auth = authHeaderFor(rec, deps.getSecret(rec.secretRef));
  if (!auth) return { ok: false, issues: [], error: 'Jira not authenticated' };

  // Confine to https + an Atlassian Cloud host (defence in depth: the record is
  // user-configured, but we never want to be tricked into shipping the token to
  // an arbitrary host, e.g. by repointing baseUrl). Data Center users can widen
  // this later via an explicit flag; Cloud is the supported default.
  let url: URL;
  try {
    const base = rec.baseUrl.replace(/\/+$/, '');
    // Use the current enhanced-search endpoint (POST /search/jql). The legacy
    // POST /search is being removed by Atlassian.
    url = new URL(`${base}/search/jql`);
  } catch (e) {
    return { ok: false, issues: [], error: `bad Jira baseUrl: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (url.protocol !== 'https:') return { ok: false, issues: [], error: 'Jira baseUrl must be https' };
  if (!/(^|\.)atlassian\.net$/i.test(url.hostname)) {
    return { ok: false, issues: [], error: 'Jira host must be *.atlassian.net' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_TIMEOUT_MS);
  timer.unref?.();
  try {
    const resp = await fetch(url, {
      method: 'POST',
      redirect: 'manual', // never follow a redirect that could carry the token off-host
      headers: {
        [auth.name]: auth.value,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ jql, maxResults: Math.min(maxResults, 20), fields: ['summary', 'status'] }),
      signal: controller.signal
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return { ok: false, issues: [], error: 'Jira returned a redirect (refused)' };
    }
    if (!resp.ok) {
      // Don't leak bodies (could contain sensitive text); just the status.
      return { ok: false, issues: [], error: `Jira HTTP ${resp.status}` };
    }
    const data = (await resp.json()) as {
      issues?: Array<{ key?: string; fields?: { summary?: string; status?: { name?: string; statusCategory?: { key?: string } } } }>;
    };
    const issues = (data.issues ?? []).map((it) => ({
      key: it.key ?? '',
      summary: it.fields?.summary ?? '',
      status: it.fields?.status?.name ?? '',
      statusCategory: it.fields?.status?.statusCategory?.key ?? ''
    })).filter((i) => i.key);
    return { ok: true, issues };
  } catch (e) {
    // NEVER surface a raw exception message here: after building the auth header,
    // Node's header-validation errors can echo the token value verbatim.
    const timedOut = e instanceof Error && e.name === 'AbortError';
    return { ok: false, issues: [], error: timedOut ? 'Jira search timed out' : 'Jira request failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cross-reference SOURCE backed by Jira. Searches for issues whose text matches
 * the action item's keywords (open OR recently resolved) and returns evidence.
 * The classifier treats a Jira hit as authoritative ('already-tracked' when
 * open, 'likely-done' when resolved).
 */
export function jiraSource(deps: JiraDeps, enabled: boolean): CrossRefSource {
  return {
    name: 'jira',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled) return [];
      if (!deps.getRecord()) return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return [];
      // Match ANY of the top keywords in text; scope to updated in the last year
      // so ancient noise doesn't mask genuinely-new work. Readonly JQL.
      const kw = kws.slice(0, 4);
      const textClause = kw.map((k) => `text ~ ${jqlQuote(k)}`).join(' OR ');
      const jql = `(${textClause}) AND updated >= -365d ORDER BY updated DESC`;
      const res = await jiraSearch(deps, jql, 8).catch(() => ({ ok: false, issues: [] as Array<{ key: string; summary: string; status: string; statusCategory: string }> }));
      if (!res.ok || res.issues.length === 0) return [];
      // A single generic keyword matching some unrelated issue is NOT proof the
      // item is tracked. Require the best issue's summary to overlap ≥2 distinct
      // keywords before we let Jira (an authoritative source) suppress the TODO.
      let best: (typeof res.issues)[number] | null = null;
      let bestOverlap = 0;
      for (const it of res.issues) {
        const hay = it.summary.toLowerCase();
        const overlap = kw.filter((k) => hay.includes(k)).length;
        if (overlap > bestOverlap) { bestOverlap = overlap; best = it; }
      }
      if (!best || bestOverlap < 2) return [];
      // Resolved-ness comes ONLY from the structured statusCategory, never text.
      const resolved = best.statusCategory === 'done';
      return [{
        source: 'jira',
        detail: `${best.key} ${resolved ? '(resolved)' : `(${best.status || 'open'})`}: ${best.summary.slice(0, 100)}`,
        ref: best.key,
        strength: 'strong',
        resolved
      }];
    }
  };
}
