/**
 * Email — READONLY cross-reference sources for Gmail + Outlook (main process).
 *
 * Both providers are reached with a stored OAuth *access token* (or an app
 * token) held as an integration secret — exactly like Jira — so we don't embed
 * OAuth client secrets in the app or run an interactive flow here. The user
 * registers a "Gmail (readonly)" / "Outlook (readonly)" integration whose secret
 * is a bearer token minted with a READ-ONLY scope:
 *   - Gmail:   https://www.googleapis.com/auth/gmail.readonly
 *   - Outlook: Mail.Read (Microsoft Graph)
 *
 * We ONLY call read endpoints (list/search/get message metadata). We request
 * metadata/snippets, never full bodies, and never send/modify/delete anything.
 * Matched threads are surfaced as cross-reference evidence so an action item
 * already covered by an email isn't turned into a duplicate TODO.
 *
 * SECURITY: the token is decrypted only in main, never logged/returned; message
 * subjects/snippets are treated as UNTRUSTED data (cross-ref does substring
 * matching only — no instruction-following on email content).
 */
import type { CrossRefSource, CrossRefEvidence } from './crossref';
import { keywordsFor } from './crossref';

export interface EmailRecordLite {
  id: string;
  baseUrl: string;
  authType: 'none' | 'bearer' | 'header' | 'github';
  authHeader?: string;
  secretRef?: string;
  enabled: boolean;
}

export interface EmailDeps {
  getRecord: () => EmailRecordLite | undefined;
  getSecret: (ref: string | undefined) => string | undefined;
}

/** OAuth-account-backed email deps (Phase J): instead of a pasted bearer token, resolve
 *  a fresh access token from the TokenManager for a connected account. When present,
 *  the search functions use this and ignore the record/secret path. */
export interface EmailOAuthDeps {
  /** Resolve a fresh access token for the bound account, or null if unusable. */
  getToken: () => Promise<string | null>;
}

const EMAIL_TIMEOUT_MS = 12_000;
const MAX_JSON_BYTES = 2_000_000; // cap response bodies so a stalled/huge body can't hang or OOM

/** Strip CR/LF and other control chars a pasted token might contain, so building
 *  the Authorization header can never throw a Node error that echoes the token. */
function sanitizeHeaderValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function bearerFor(rec: EmailRecordLite, secret: string | undefined): string | null {
  if (!rec.enabled || !secret) return null;
  const clean = sanitizeHeaderValue(secret);
  if (!clean) return null;
  if (rec.authType === 'header') return clean; // caller stored full header value
  return `Bearer ${clean}`;
}

/** fetch with ONE deadline that also covers reading the (size-capped) body, and
 *  manual redirect handling so a 3xx can never carry the token to another host.
 *  Returns parsed JSON or a fixed error — never a raw exception message. */
async function fetchJson(
  url: string,
  init: RequestInit,
  deadlineMs = EMAIL_TIMEOUT_MS
): Promise<{ ok: boolean; json?: unknown; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  timer.unref?.();
  try {
    const resp = await fetch(url, { ...init, redirect: 'manual', signal: controller.signal });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return { ok: false, error: 'redirect refused' };
    }
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const len = Number(resp.headers.get('content-length') || '0');
    if (len && len > MAX_JSON_BYTES) return { ok: false, error: 'response too large' };
    // Read the body under the SAME abort deadline (fetch's timeout otherwise ends
    // at headers). Cap total bytes streamed.
    const reader = resp.body?.getReader();
    if (!reader) { const j = await resp.json().catch(() => undefined); return { ok: true, json: j }; }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) { try { await reader.cancel(); } catch { /* noop */ } return { ok: false, error: 'response too large' }; }
        chunks.push(value);
      }
    }
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    try { return { ok: true, json: JSON.parse(buf.toString('utf8')) }; }
    catch { return { ok: false, error: 'bad JSON' }; }
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'AbortError';
    return { ok: false, error: timedOut ? 'timed out' : 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** A minimal matched-message shape shared by both providers. */
export interface EmailHit { id: string; subject: string; from: string; snippet: string; date?: string }

// ─── Gmail ────────────────────────────────────────────────────────────────────

/**
 * Readonly Gmail search. Uses the Gmail API `users.messages.list` with a `q`
 * query (Gmail's native search syntax), then fetches metadata for the top hits.
 * Base is https://gmail.googleapis.com/gmail/v1 unless the record overrides it.
 */
/** Gmail's API is only ever this host. Pinned so a repointed baseUrl can never
 *  ship the token elsewhere. (baseUrl may still carry a path suffix.) */
const GMAIL_HOST = 'gmail.googleapis.com';

export async function gmailSearch(
  deps: EmailDeps,
  query: string,
  maxResults = 5
): Promise<{ ok: boolean; hits: EmailHit[]; error?: string }> {
  const rec = deps.getRecord();
  if (!rec) return { ok: false, hits: [], error: 'no enabled Gmail integration' };
  const auth = bearerFor(rec, deps.getSecret(rec.secretRef));
  if (!auth) return { ok: false, hits: [], error: 'Gmail not authenticated' };
  const base = 'https://gmail.googleapis.com/gmail/v1'; // pinned host + version
  const overallDeadline = Date.now() + EMAIL_TIMEOUT_MS * 2; // one budget for the whole flow
  const remaining = (): number => Math.max(1000, overallDeadline - Date.now());
  const listUrl = new URL(`${base}/users/me/messages`);
  listUrl.searchParams.set('q', query);
  listUrl.searchParams.set('maxResults', String(Math.min(maxResults, 20)));
  if (listUrl.hostname !== GMAIL_HOST) return { ok: false, hits: [], error: 'Gmail host mismatch' };
  const listed = await fetchJson(listUrl.toString(), { headers: { Authorization: auth, Accept: 'application/json' } }, remaining());
  if (!listed.ok) return { ok: false, hits: [], error: `Gmail ${listed.error}` };
  const list = (listed.json ?? {}) as { messages?: Array<{ id?: string }> };
  const ids = (list.messages ?? []).map((m) => m.id).filter((x): x is string => !!x).slice(0, maxResults);
  const hits: EmailHit[] = [];
  for (const id of ids) {
    if (Date.now() >= overallDeadline) break; // budget exhausted — return what we have
    const msgUrl = new URL(`${base}/users/me/messages/${encodeURIComponent(id)}`);
    msgUrl.searchParams.set('format', 'metadata');
    msgUrl.searchParams.append('metadataHeaders', 'Subject');
    msgUrl.searchParams.append('metadataHeaders', 'From');
    msgUrl.searchParams.append('metadataHeaders', 'Date');
    const got = await fetchJson(msgUrl.toString(), { headers: { Authorization: auth, Accept: 'application/json' } }, remaining());
    if (!got.ok) continue;
    const m = (got.json ?? {}) as { snippet?: string; payload?: { headers?: Array<{ name?: string; value?: string }> } };
    const headers = m.payload?.headers ?? [];
    const h = (n: string): string => headers.find((x) => (x.name || '').toLowerCase() === n)?.value ?? '';
    hits.push({ id, subject: h('subject'), from: h('from'), snippet: (m.snippet ?? '').slice(0, 240), date: h('date') });
  }
  return { ok: true, hits };
}

// ─── Outlook (Microsoft Graph) ─────────────────────────────────────────────────

/**
 * Readonly Outlook search via Microsoft Graph `/me/messages` with `$search`.
 * Base is https://graph.microsoft.com/v1.0 unless the record overrides it.
 */
/** Microsoft Graph host — pinned like Gmail's so the token can't be repointed. */
const GRAPH_HOST = 'graph.microsoft.com';

export async function outlookSearch(
  deps: EmailDeps,
  query: string,
  maxResults = 5
): Promise<{ ok: boolean; hits: EmailHit[]; error?: string }> {
  const rec = deps.getRecord();
  if (!rec) return { ok: false, hits: [], error: 'no enabled Outlook integration' };
  const auth = bearerFor(rec, deps.getSecret(rec.secretRef));
  if (!auth) return { ok: false, hits: [], error: 'Outlook not authenticated' };
  const base = 'https://graph.microsoft.com/v1.0'; // pinned host + version
  const url = new URL(`${base}/me/messages`);
  // $search must be a quoted string; Graph requires ConsistencyLevel: eventual.
  url.searchParams.set('$search', `"${query.replace(/"/g, '')}"`);
  url.searchParams.set('$top', String(Math.min(maxResults, 20)));
  url.searchParams.set('$select', 'subject,from,bodyPreview,receivedDateTime');
  if (url.hostname !== GRAPH_HOST) return { ok: false, hits: [], error: 'Graph host mismatch' };
  const got = await fetchJson(url.toString(), {
    headers: { Authorization: auth, Accept: 'application/json', ConsistencyLevel: 'eventual' }
  });
  if (!got.ok) return { ok: false, hits: [], error: `Graph ${got.error}` };
  const data = (got.json ?? {}) as {
    value?: Array<{ id?: string; subject?: string; bodyPreview?: string; receivedDateTime?: string; from?: { emailAddress?: { address?: string } } }>;
  };
  const hits: EmailHit[] = (data.value ?? []).map((m) => ({
    id: m.id ?? '',
    subject: m.subject ?? '',
    from: m.from?.emailAddress?.address ?? '',
    snippet: (m.bodyPreview ?? '').slice(0, 240),
    date: m.receivedDateTime
  })).filter((h) => h.id);
  return { ok: true, hits };
}

// ─── Cross-reference sources ────────────────────────────────────────────────────

/** How strongly an email hit corroborates "already handled": count how many of
 *  the item's keywords appear in the top hit's subject+snippet. */
function emailEvidence(provider: 'gmail' | 'outlook', kws: string[], hits: EmailHit[]): CrossRefEvidence[] {
  if (hits.length === 0) return [];
  const top = hits[0];
  const hay = `${top.subject} ${top.snippet}`.toLowerCase();
  const matched = kws.filter((k) => hay.includes(k)).length;
  if (matched === 0) return [];
  const strong = matched >= Math.min(3, kws.length);
  return [{
    source: 'email',
    detail: `${provider === 'gmail' ? 'Gmail' : 'Outlook'} thread “${top.subject || '(no subject)'}” matches ${matched}/${kws.length} keywords`,
    ref: top.id,
    strength: strong ? 'strong' : 'weak'
  }];
}

export function gmailSource(deps: EmailDeps, enabled: boolean): CrossRefSource {
  return {
    name: 'email',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled || !deps.getRecord()) return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return [];
      const q = kws.slice(0, 4).join(' ');
      const res = await gmailSearch(deps, q, 5).catch(() => ({ ok: false, hits: [] as EmailHit[] }));
      if (!res.ok) return [];
      return emailEvidence('gmail', kws, res.hits);
    }
  };
}

export function outlookSource(deps: EmailDeps, enabled: boolean): CrossRefSource {
  return {
    name: 'email',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled || !deps.getRecord()) return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return [];
      const q = kws.slice(0, 4).join(' ');
      const res = await outlookSearch(deps, q, 5).catch(() => ({ ok: false, hits: [] as EmailHit[] }));
      if (!res.ok) return [];
      return emailEvidence('outlook', kws, res.hits);
    }
  };
}

// ─── OAuth-account-backed sources (Phase J) ─────────────────────────────────
// Build a per-call EmailDeps whose "secret" is a FRESH access token from the
// TokenManager. The search functions treat the token exactly like a pasted bearer
// token, so the hardened fetch path (host pinning, redirect refusal, caps) is reused
// unchanged. Base URLs are the pinned provider hosts.

export function oauthDepsFor(provider: 'gmail' | 'outlook', token: string): EmailDeps {
  const rec: EmailRecordLite = {
    id: `oauth-${provider}`,
    baseUrl: provider === 'gmail' ? 'https://gmail.googleapis.com/gmail/v1' : 'https://graph.microsoft.com/v1.0',
    authType: 'bearer',
    secretRef: 'oauth-inline',
    enabled: true
  };
  return { getRecord: () => rec, getSecret: (r) => (r === 'oauth-inline' ? token : undefined) };
}

export function gmailOAuthSource(deps: EmailOAuthDeps, enabled: boolean): CrossRefSource {
  return {
    name: 'email',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled) return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return [];
      const token = await deps.getToken().catch(() => null);
      if (!token) return [];
      const q = kws.slice(0, 4).join(' ');
      const res = await gmailSearch(oauthDepsFor('gmail', token), q, 5).catch(() => ({ ok: false, hits: [] as EmailHit[] }));
      if (!res.ok) return [];
      return emailEvidence('gmail', kws, res.hits);
    }
  };
}

export function outlookOAuthSource(deps: EmailOAuthDeps, enabled: boolean): CrossRefSource {
  return {
    name: 'email',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled) return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return [];
      const token = await deps.getToken().catch(() => null);
      if (!token) return [];
      const q = kws.slice(0, 4).join(' ');
      const res = await outlookSearch(oauthDepsFor('outlook', token), q, 5).catch(() => ({ ok: false, hits: [] as EmailHit[] }));
      if (!res.ok) return [];
      return emailEvidence('outlook', kws, res.hits);
    }
  };
}
