// mailBroker.ts — the loopback capability broker that lets office AGENTS SEARCH
// the user's connected Gmail / Outlook mailboxes on demand (read-only), so a
// worker handling an issue/task can reference relevant email itself instead of
// email only being a passive meeting-dedup lookup.
//
// Design MIRRORS taskBroker.ts / gitBroker.ts (same hardened request skeleton):
//   1. 127.0.0.1-only HTTP; per-session capability tokens (random, in-memory,
//      TTL, rotate on respawn, timing-safe compare).
//   2. concurrency slot reserved BEFORE the first await; token RE-RESOLVED after
//      the body read and immediately before any side effect.
//   3. identity resolved SERVER-SIDE from the token (never a field the agent sends).
//
// CONSENT GATE (the important difference from taskBroker):
//   - A token is granted to a worker session ONLY when at least one connected
//     account has `exposeToWorkers === true` (index.ts decides at spawn).
//   - EVERY op re-checks, per request, that the resolved target account STILL
//     exists, is STILL `exposeToWorkers`, and is healthy (connected|refreshing).
//     Revoking consent (or unlinking) therefore kills agent access immediately,
//     even for an already-granted token.
//
// It never returns a token or full message body — only subject/from/snippet/date
// hits from the existing hardened `gmailSearch`/`outlookSearch` (host-pinned,
// redirect-refusing, size-capped, metadata/snippet-only). No send/modify/delete.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { EmailHit } from './meeting/email';
import type { OAuthProviderId } from '../shared/integrations';

const MAX_BODY_BYTES = 64 * 1024;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_CONCURRENT_PER_AGENT = 2;
const MAX_QUERY_LEN = 400;
const MAX_RESULTS = 20;
const DEFAULT_RESULTS = 8;

/** Provider filter an agent may request. 'any' searches every consented account. */
type MailProviderArg = 'gmail' | 'outlook' | 'any';

/** A consented, searchable account as the agent sees it (no token, no secret). */
export interface MailAccountLite {
  accountId: string;
  provider: OAuthProviderId;         // 'google' | 'microsoft'
  label: string;
  status: string;
}

/** Content-free audit event (no query text, no subjects/snippets — just shape). */
export interface MailBrokerAuditEvent {
  eventId: string;
  at: number;
  agentId: string;
  op: string;
  provider?: string;
  accountCount?: number;
  hitCount?: number;
  ok: boolean;
  reason?: string;
  durationMs?: number;
}

export interface MailBrokerDeps {
  /** Is this (sessionId, agentId) STILL a live, non-archived agent that the office
   *  permits mail access to? Re-checked on every op (not captured at grant time).
   *  index.ts implements this as: live agent AND at least one exposeToWorkers acct. */
  isAuthorizedMailSession: (sessionId: string, agentId: string) => boolean;
  /** The accounts an agent is allowed to search RIGHT NOW: only accounts with
   *  exposeToWorkers === true and a healthy status. Re-read per op so a consent
   *  toggle / unlink takes effect immediately. */
  listConsentedAccounts: () => MailAccountLite[];
  /** Run a read-only search against ONE account. Resolves a fresh access token
   *  internally (main-only) and calls the hardened gmail/outlook search. Never
   *  returns the token. */
  searchAccount: (accountId: string, provider: OAuthProviderId, query: string, maxResults: number)
    => Promise<{ ok: boolean; hits: EmailHit[]; error?: string }>;
  audit: (e: MailBrokerAuditEvent) => void;
}

interface Capability {
  agentId: string;
  sessionId: string;
  grantedAt: number;
  expiresAt: number;
  inflight: number;
}

function isLoopback(addr: string): boolean {
  const a = addr.replace(/^::ffff:/, '');
  return a === '::1' || a.startsWith('127.');
}

/** google↔gmail / microsoft↔outlook mapping, so the agent can say either. */
function providerMatches(want: MailProviderArg, prov: OAuthProviderId): boolean {
  if (want === 'any') return true;
  if (want === 'gmail') return prov === 'google';
  if (want === 'outlook') return prov === 'microsoft';
  return false;
}

function parseProvider(v: unknown): MailProviderArg | null {
  if (v === undefined || v === null || v === '' || v === 'any') return 'any';
  if (v === 'gmail' || v === 'google') return 'gmail';
  if (v === 'outlook' || v === 'microsoft') return 'outlook';
  return null;
}

function parseQuery(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // Strip control chars; trim; enforce a sane length. Query text is NEVER logged.
  const q = v.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (!q) return null;
  return q.slice(0, MAX_QUERY_LEN);
}

function parseMaxResults(v: unknown): number {
  let n: number | null = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\d{1,3}$/.test(v)) n = Number(v);
  if (n === null || !Number.isInteger(n) || n <= 0) return DEFAULT_RESULTS;
  return Math.min(n, MAX_RESULTS);
}

export class MailBroker {
  private server: Server | null = null;
  private port = 0;
  private readonly deps: MailBrokerDeps;
  private readonly byToken = new Map<string, Capability>();
  private readonly bySession = new Map<string, string>();

  constructor(deps: MailBrokerDeps) { this.deps = deps; }

  start(preferredPort = 0): Promise<{ ok: boolean; port?: number; error?: string }> {
    return new Promise((resolve) => {
      if (this.server) { resolve({ ok: true, port: this.port }); return; }
      const server = createServer((req, res) => { void this.handle(req, res); });
      const onError = (e: Error): void => { server.off('listening', onListening); resolve({ ok: false, error: e.message }); };
      const onListening = (): void => {
        server.off('error', onError);
        this.server = server;
        const addr = server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : preferredPort;
        resolve({ ok: true, port: this.port });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(preferredPort, '127.0.0.1');
    });
  }

  stop(): void {
    try { this.server?.close(); } catch { /* noop */ }
    this.server = null;
    this.port = 0;
    this.byToken.clear();
    this.bySession.clear();
  }

  running(): boolean { return !!this.server && this.port > 0; }
  url(): string { return `http://127.0.0.1:${this.port}`; }

  /** Mint a per-session capability token (rotate on respawn). index.ts grants this
   *  ONLY for a session that currently has mail consent; the per-op dynamic
   *  re-check (isAuthorizedMailSession + listConsentedAccounts) is the real gate. */
  grant(sessionId: string, agentId: string): string {
    this.revoke(sessionId);
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.byToken.set(token, { agentId, sessionId, grantedAt: now, expiresAt: now + TOKEN_TTL_MS, inflight: 0 });
    this.bySession.set(sessionId, token);
    return token;
  }

  revoke(sessionId: string): void {
    const token = this.bySession.get(sessionId);
    if (token) { this.byToken.delete(token); this.bySession.delete(sessionId); }
  }

  private resolveCapability(provided: string | undefined): Capability | undefined {
    if (!provided) return undefined;
    const a = Buffer.from(provided);
    for (const [token, cap] of this.byToken) {
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        if (Date.now() > cap.expiresAt) { this.byToken.delete(token); this.bySession.delete(cap.sessionId); return undefined; }
        return cap;
      }
    }
    return undefined;
  }

  private static tokenFrom(req: IncomingMessage): string | undefined {
    const x = req.headers['x-md-broker-token'];
    if (typeof x === 'string' && x) return x;
    const auth = req.headers['authorization'];
    if (typeof auth === 'string') {
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (m) return m[1].trim();
    }
    return undefined;
  }

  private static send(res: ServerResponse, status: number, obj: unknown): void {
    if (res.headersSent) { try { res.end(); } catch { /* noop */ } return; }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  }
  private static err(res: ServerResponse, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
    MailBroker.send(res, status, { error: message, code, ...(extra ?? {}) });
  }

  private newEventId(): string { return randomBytes(9).toString('base64url'); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopback(req.socket.remoteAddress ?? '')) return MailBroker.err(res, 403, 'forbidden', 'loopback callers only');
    if ((req.method ?? '').toUpperCase() !== 'POST') return MailBroker.err(res, 405, 'method', 'POST only');

    const token = MailBroker.tokenFrom(req);
    const cap0 = this.resolveCapability(token);
    if (!cap0) return MailBroker.err(res, 401, 'unauthorized', 'missing or invalid capability token');

    const m = /^\/v1\/([a-z-]+)\/?$/.exec((req.url ?? '').split('?')[0]);
    if (!m) return MailBroker.err(res, 404, 'not_found', 'expected /v1/<op>');
    const op = m[1];

    if (cap0.inflight >= MAX_CONCURRENT_PER_AGENT) return MailBroker.err(res, 429, 'busy', 'too many concurrent broker ops');
    cap0.inflight++;
    const started = Date.now();
    try {
      let body: unknown = {};
      try {
        const raw = await readBodyCapped(req, 15_000);
        body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch (e) {
        const msg = (e as Error).message;
        if (msg === 'too_large') return MailBroker.err(res, 413, 'too_large', 'request body too large');
        if (msg === 'timeout') return MailBroker.err(res, 408, 'timeout', 'request body read timed out');
        return MailBroker.err(res, 400, 'bad_json', 'invalid JSON body');
      }
      const input = (body && typeof body === 'object') ? body as Record<string, unknown> : {};

      // RE-RESOLVE the token AFTER the body read and BEFORE any side effect (it may
      // have been revoked/expired while we awaited the body).
      const cap = this.resolveCapability(token);
      if (!cap || cap !== cap0) return MailBroker.err(res, 401, 'unauthorized', 'capability was revoked or expired');

      // DYNAMIC AUTHORIZATION — the session's agent must STILL be live/non-archived
      // AND the office must STILL permit mail access (≥1 exposeToWorkers account).
      // A token whose consent was revoked, or whose agent was archived/demoted,
      // fails here even though the token itself is otherwise valid.
      if (!this.deps.isAuthorizedMailSession(cap.sessionId, cap.agentId)) {
        this.audit({ eventId: this.newEventId(), at: Date.now(), agentId: cap.agentId, op, ok: false, reason: 'not_authorized_mail' });
        return MailBroker.err(res, 403, 'forbidden', 'email access is not enabled for this agent (no account is shared with workers, or the agent is not live)');
      }

      // AWAIT the op so the `finally` below only releases the concurrency slot AFTER
      // the (async) mailbox search actually completes. Returning the promise without
      // awaiting would decrement inflight immediately and let one agent launch
      // unbounded concurrent Gmail/Graph searches, defeating MAX_CONCURRENT_PER_AGENT.
      switch (op) {
        case 'accounts': return this.opAccounts(res, cap, started);
        case 'search':   return await this.opSearch(res, cap, token, input, started);
        default:         return MailBroker.err(res, 404, 'unknown_op', `unknown op: ${op}`);
      }
    } catch (e) {
      return MailBroker.err(res, 500, 'internal', e instanceof Error ? e.message : String(e));
    } finally {
      cap0.inflight--;
    }
  }

  private audit(e: MailBrokerAuditEvent): void {
    try { this.deps.audit(e); } catch { /* audit must never break the op */ }
  }

  // ── OP: accounts — which mailboxes may this agent search right now ───────────
  private opAccounts(res: ServerResponse, cap: Capability, started: number): void {
    const eventId = this.newEventId();
    const accounts = this.deps.listConsentedAccounts();
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'accounts', accountCount: accounts.length, ok: true, durationMs: Date.now() - started });
    return MailBroker.send(res, 200, { ok: true, accounts, eventId });
  }

  // ── OP: search — read-only search across consented mailboxes ────────────────
  private async opSearch(res: ServerResponse, cap: Capability, token: string | undefined, input: Record<string, unknown>, started: number): Promise<void> {
    const eventId = this.newEventId();
    const provider = parseProvider(input.provider);
    if (provider === null) return MailBroker.err(res, 400, 'bad_provider', "provider must be one of: gmail, outlook, any");
    const query = parseQuery(input.query ?? input.q);
    if (!query) return MailBroker.err(res, 400, 'bad_query', 'a non-empty query is required');
    const maxResults = parseMaxResults(input.maxResults ?? input.max);

    // Resolve the eligible accounts NOW (consent re-checked). Optionally narrow by
    // a specific accountId the agent named.
    const wantAccountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
    let accounts = this.deps.listConsentedAccounts().filter((a) => providerMatches(provider, a.provider));
    if (wantAccountId) accounts = accounts.filter((a) => a.accountId === wantAccountId);
    if (accounts.length === 0) {
      this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'search', provider, accountCount: 0, ok: false, reason: 'no_consented_account', durationMs: Date.now() - started });
      return MailBroker.err(res, 404, 'no_account', 'no shared mailbox matches that provider (ask the human to enable “share with workers” for a connected account)');
    }

    // Search each eligible account; merge hits. Per-account errors are tolerated so
    // one broken account doesn't fail the whole search.
    //
    // A provider call can take several seconds, and the human may revoke sharing (or
    // the capability) WHILE it is in flight. So after EACH search we re-verify, before
    // exposing that account's hits, that (a) the session is still authorized and (b)
    // this specific account is STILL consented. If either fails, we DROP the hits (the
    // mailbox is no longer shared) rather than disclose results captured mid-revocation.
    const perAccount: Array<{ accountId: string; provider: OAuthProviderId; hits: EmailHit[]; error?: string }> = [];
    let totalHits = 0;
    let revoked = false;
    for (const acct of accounts) {
      const r = await this.deps.searchAccount(acct.accountId, acct.provider, query, maxResults)
        .catch((e) => ({ ok: false, hits: [] as EmailHit[], error: e instanceof Error ? e.message : 'search failed' }));
      // Re-resolve the capability + re-check consent for THIS account post-await.
      const stillCap = this.resolveCapability(token);
      const stillAuthorized = !!stillCap && stillCap === cap
        && this.deps.isAuthorizedMailSession(cap.sessionId, cap.agentId);
      const stillConsented = stillAuthorized
        && this.deps.listConsentedAccounts().some((a) => a.accountId === acct.accountId);
      if (!stillConsented) {
        revoked = true;
        perAccount.push({ accountId: acct.accountId, provider: acct.provider, hits: [], error: 'access revoked during search' });
        continue;
      }
      if (r.ok) totalHits += r.hits.length;
      perAccount.push({ accountId: acct.accountId, provider: acct.provider, hits: r.ok ? r.hits.slice(0, maxResults) : [], error: r.ok ? undefined : (r.error || 'search failed') });
    }

    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'search', provider, accountCount: accounts.length, hitCount: totalHits, ok: true, reason: revoked ? 'partial_revoked' : undefined, durationMs: Date.now() - started });
    return MailBroker.send(res, 200, { ok: true, results: perAccount, eventId });
  }
}

/** Read a request body into a Buffer, aborting past MAX_BODY_BYTES ('too_large'). */
function readBodyCapped(req: IncomingMessage, timeoutMs = 15_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => finish(() => { try { req.destroy(); } catch { /* noop */ } reject(new Error('timeout')); }), timeoutMs);
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { finish(() => { try { req.destroy(); } catch { /* noop */ } reject(new Error('too_large')); }); return; }
      chunks.push(c);
    });
    req.on('end', () => finish(() => resolve(Buffer.concat(chunks))));
    req.on('error', (e) => finish(() => reject(e)));
  });
}
