// taskBroker.ts — the loopback capability broker for the GOD agent's task-ledger
// writes. The task ledger (hive/tasks.json) is broker-owned: the ONLY way an agent
// mutates it is through this broker, which routes every change to main's
// transactional, revision-checked HiveManager primitives. This is what makes the
// GOD orchestrator a well-behaved single logical writer instead of hand-editing
// tasks.json (which bypassed CAS and raced the review gate / lease reaper).
//
// Design MIRRORS gitBroker.ts (same hardened request skeleton):
//   1. 127.0.0.1-only HTTP; per-session capability tokens (random, in-memory,
//      TTL, rotate on respawn, timing-safe compare).
//   2. concurrency slot reserved BEFORE the first await; token RE-RESOLVED after
//      the body read and immediately before any side effect.
//   3. identity resolved SERVER-SIDE from the token (never a field the agent sends).
//   4. GOD-ONLY: a dynamic `isAuthorizedGodSession(sessionId, agentId)` re-check on
//      every op — the registry must STILL name this agent as a live, non-archived
//      god. A worker never receives a token (index.ts grants for the god session
//      only) and, even if it stole one, fails this re-check.
//
// It does NOT touch credentials or spawn subprocesses — ops call injected
// HiveManager callbacks. There is deliberately NO `resolve` op: answering/dismissing
// a human question stays on the trusted renderer/human path (a GOD capability is not
// human authority). expectRev is REQUIRED on every mutating op; a stale rev returns
// 409 with the current card so GOD reconciles before retrying (never auto-adopt).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { HiveTask } from './hive';

const MAX_BODY_BYTES = 256 * 1024;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_CONCURRENT_PER_AGENT = 2;

/** An audit event for every attempted ledger op (content-free — no titles/bodies). */
export interface TaskBrokerAuditEvent {
  eventId: string;
  at: number;
  agentId: string;
  op: string;
  taskId?: string;
  qaId?: string;
  expectRev?: number;
  resultRev?: number;
  status?: string;
  ok: boolean;
  reason?: string;
  durationMs?: number;
}

/** Result shapes returned by the injected HiveManager primitives (subset used). */
type MutResult =
  | { ok: true; task: HiveTask }
  | { ok: false; reason: string; currentRev?: number };

export interface TaskBrokerDeps {
  /** Dynamic authorization: is this (sessionId, agentId) STILL a live, non-archived
   *  god per the registry? Re-checked on every op (not captured at grant time). */
  isAuthorizedGodSession: (sessionId: string, agentId: string) => boolean;
  /** Transactional ledger primitives (all on HiveManager). */
  createTask: (input: {
    title: string; description?: string; priority?: number; assignee?: string;
    projectId?: string; agentId: string;
  }) => { ok: true; task: HiveTask } | { ok: false; reason: string };
  moveTask: (id: string, status: HiveTask['status'], opts: { expectRev: number; result?: string; assignee?: string; guardHumanQuestion?: boolean }) =>
    { ok: true; task: HiveTask } | { ok: false; reason: string; currentRev?: number };
  patchTask: (id: string, patch: Partial<HiveTask>, opts: { expectRev: number }) =>
    { ok: true; task: HiveTask } | { ok: false; reason: string; currentRev?: number };
  deleteTask: (id: string, opts: { expectRev: number; guardHumanQuestion?: boolean }) =>
    { ok: true } | { ok: false; reason: string; currentRev?: number };
  askHumanQuestion: (id: string, q: string, opts: { expectRev: number }) =>
    { ok: true; task: HiveTask; qaId: string } | { ok: false; reason: string; currentRev?: number };
  getTask: (id: string) => HiveTask | undefined;   // strict read (may throw on corrupt ledger)
  listTasks: () => HiveTask[];                       // strict read (may throw on corrupt ledger)
  audit: (e: TaskBrokerAuditEvent) => void;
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

/** Parse + validate a REQUIRED non-negative-integer expectRev. Accepts a JSON number
 *  or a STRICTLY numeric string (the shim passes a string); rejects "5junk"/"5.9"/""
 *  rather than silently coercing (Codex review: parseInt swallowed trailing garbage). */
function parseExpectRev(v: unknown): number | null {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v < 1e9 ? v : null;
  if (typeof v === 'string' && /^\d{1,9}$/.test(v)) { const n = Number(v); return n < 1e9 ? n : null; }
  return null;
}

/** Fields an agent may set via `patch` — everything else is main/broker-owned and
 *  rejected. NEVER status/rev/lease/review/humanQA/source/slack/webhook/created. */
const PATCHABLE = new Set(['title', 'description', 'priority', 'assignee', 'due', 'projectId']);

export class TaskBroker {
  private server: Server | null = null;
  private port = 0;
  private readonly deps: TaskBrokerDeps;
  private readonly byToken = new Map<string, Capability>();
  private readonly bySession = new Map<string, string>();

  constructor(deps: TaskBrokerDeps) { this.deps = deps; }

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
   *  for the GOD session ONLY; the per-op dynamic re-check is the real gate. */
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
    TaskBroker.send(res, status, { error: message, code, ...(extra ?? {}) });
  }

  private newEventId(): string { return randomBytes(9).toString('base64url'); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopback(req.socket.remoteAddress ?? '')) return TaskBroker.err(res, 403, 'forbidden', 'loopback callers only');
    if ((req.method ?? '').toUpperCase() !== 'POST') return TaskBroker.err(res, 405, 'method', 'POST only');

    const token = TaskBroker.tokenFrom(req);
    const cap0 = this.resolveCapability(token);
    if (!cap0) return TaskBroker.err(res, 401, 'unauthorized', 'missing or invalid capability token');

    const m = /^\/v1\/([a-z-]+)\/?$/.exec((req.url ?? '').split('?')[0]);
    if (!m) return TaskBroker.err(res, 404, 'not_found', 'expected /v1/<op>');
    const op = m[1];

    if (cap0.inflight >= MAX_CONCURRENT_PER_AGENT) return TaskBroker.err(res, 429, 'busy', 'too many concurrent broker ops');
    cap0.inflight++;
    const started = Date.now();
    try {
      let body: unknown = {};
      try {
        const raw = await readBodyCapped(req, 15_000);
        body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch (e) {
        const msg = (e as Error).message;
        if (msg === 'too_large') return TaskBroker.err(res, 413, 'too_large', 'request body too large');
        if (msg === 'timeout') return TaskBroker.err(res, 408, 'timeout', 'request body read timed out');
        return TaskBroker.err(res, 400, 'bad_json', 'invalid JSON body');
      }
      const input = (body && typeof body === 'object') ? body as Record<string, unknown> : {};

      // RE-RESOLVE the token AFTER the body read and BEFORE any side effect (the
      // token may have been revoked/expired while we awaited the body).
      const cap = this.resolveCapability(token);
      if (!cap || cap !== cap0) return TaskBroker.err(res, 401, 'unauthorized', 'capability was revoked or expired');

      // DYNAMIC GOD-ONLY AUTHORIZATION — the registry must STILL name this session's
      // agent as a live, non-archived god. This is the real gate (a stolen token
      // from a demoted/archived/non-god session fails here).
      if (!this.deps.isAuthorizedGodSession(cap.sessionId, cap.agentId)) {
        this.audit({ eventId: this.newEventId(), at: Date.now(), agentId: cap.agentId, op, ok: false, reason: 'not_authorized_god' });
        return TaskBroker.err(res, 403, 'forbidden', 'the task ledger is writable only by the live orchestrator (god) session');
      }

      switch (op) {
        case 'create': return this.opCreate(res, cap, input, started);
        case 'move':   return this.opMove(res, cap, input, started);
        case 'patch':  return this.opPatch(res, cap, input, started);
        case 'delete': return this.opDelete(res, cap, input, started);
        case 'ask':    return this.opAsk(res, cap, input, started);
        case 'get':    return this.opGet(res, cap, input);
        case 'list':   return this.opList(res, cap);
        default:       return TaskBroker.err(res, 404, 'unknown_op', `unknown op: ${op}`);
      }
    } catch (e) {
      // A thrown strict-read (corrupt/dup-id ledger) lands here — surface it as a
      // 409 so GOD stops and the human reconciles, never as a silent empty ledger.
      return TaskBroker.err(res, 409, 'ledger_error', e instanceof Error ? e.message : String(e));
    } finally {
      cap0.inflight--;
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private static validTitle(t: unknown): { ok: true; title: string } | { ok: false; error: string } {
    if (typeof t !== 'string') return { ok: false, error: 'title must be a string' };
    const title = t.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
    if (!title) return { ok: false, error: 'title is empty' };
    if (title.length > 200) return { ok: false, error: 'title too long (max 200)' };
    return { ok: true, title };
  }
  private static validId(v: unknown): string | null {
    if (typeof v !== 'string') return null;
    const id = v.trim();
    return id && id.length <= 128 && !/[\u0000-\u001F\u007F]/.test(id) ? id : null;
  }
  private static validStatus(v: unknown): HiveTask['status'] | null {
    return (v === 'todo' || v === 'doing' || v === 'blocked' || v === 'done') ? v : null;
  }
  private static validText(v: unknown, max: number): string | undefined {
    if (typeof v !== 'string') return undefined;
    return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').slice(0, max);
  }
  private static validPriority(v: unknown): number | undefined {
    if (v === undefined) return undefined;
    let n: number | null = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\d{1,3}$/.test(v)) n = Number(v);
    return n !== null && Number.isInteger(n) && n >= 0 && n <= 100 ? n : undefined;
  }

  /** Map a primitive's failure reason → HTTP. A stale rev returns 409 + currentRev. */
  private failResult(res: ServerResponse, r: { reason: string; currentRev?: number }): void {
    if (r.reason === 'missing') return TaskBroker.err(res, 404, 'missing', 'no such task');
    if (r.reason === 'stale-rev') {
      return TaskBroker.err(res, 409, 'stale_rev', 'the card changed since you read it — re-read with `md-task get <id>` and retry with the current rev', { currentRev: r.currentRev });
    }
    if (r.reason === 'open-human-question') return TaskBroker.err(res, 409, 'open_human_question', 'this card has an OPEN human question — you cannot delete it or move it out of blocked. Only the human can answer or dismiss it (on the ASK ME board); after that you may proceed.');
    if (r.reason === 'not-claimable') return TaskBroker.err(res, 409, 'not_claimable', 'card is not in a claimable state');
    if (r.reason === 'invalid-status') return TaskBroker.err(res, 400, 'invalid_status', 'status must be todo|doing|blocked|done');
    if (r.reason === 'bad-question') return TaskBroker.err(res, 400, 'bad_question', 'question is empty or too long');
    return TaskBroker.err(res, 400, 'rejected', r.reason);
  }

  // ── OP: create (always todo; id/createdAt/rev/source minted in MAIN) ─────────
  private opCreate(res: ServerResponse, cap: Capability, input: Record<string, unknown>, started: number): void {
    const eventId = this.newEventId();
    const t = TaskBroker.validTitle(input.title);
    if (!t.ok) return TaskBroker.err(res, 400, 'bad_title', t.error);
    const r = this.deps.createTask({
      title: t.title,
      description: TaskBroker.validText(input.description, 8000),
      priority: TaskBroker.validPriority(input.priority),
      assignee: TaskBroker.validId(input.assignee) ?? undefined,
      projectId: TaskBroker.validId(input.projectId) ?? undefined,
      agentId: cap.agentId
    });
    if (!r.ok) { this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'create', ok: false, reason: r.reason, durationMs: Date.now() - started }); return this.failResult(res, r); }
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'create', taskId: r.task.id, resultRev: r.task.rev, status: r.task.status, ok: true, durationMs: Date.now() - started });
    return TaskBroker.send(res, 200, { ok: true, task: r.task, eventId });
  }

  // ── OP: move (status change; expectRev REQUIRED) ────────────────────────────
  private opMove(res: ServerResponse, cap: Capability, input: Record<string, unknown>, started: number): void {
    const eventId = this.newEventId();
    const id = TaskBroker.validId(input.id);
    if (!id) return TaskBroker.err(res, 400, 'bad_id', 'invalid task id');
    const status = TaskBroker.validStatus(input.status);
    if (!status) return TaskBroker.err(res, 400, 'invalid_status', 'status must be todo|doing|blocked|done');
    const expectRev = parseExpectRev(input.expectRev);
    if (expectRev === null) return TaskBroker.err(res, 400, 'need_rev', 'expectRev (non-negative integer) is required — read it from `md-task get <id>`');
    const r = this.deps.moveTask(id, status, {
      expectRev,
      result: TaskBroker.validText(input.result, 8000),
      assignee: input.assignee !== undefined ? (TaskBroker.validId(input.assignee) ?? undefined) : undefined,
      guardHumanQuestion: true   // GOD may not unblock a card with an open human question
    });
    if (!r.ok) { this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'move', taskId: id, expectRev, ok: false, reason: r.reason, durationMs: Date.now() - started }); return this.failResult(res, r); }
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'move', taskId: id, expectRev, resultRev: r.task.rev, status: r.task.status, ok: true, durationMs: Date.now() - started });
    return TaskBroker.send(res, 200, { ok: true, task: r.task, eventId });
  }

  // ── OP: patch (whitelisted metadata fields only; expectRev REQUIRED) ─────────
  private opPatch(res: ServerResponse, cap: Capability, input: Record<string, unknown>, started: number): void {
    const eventId = this.newEventId();
    const id = TaskBroker.validId(input.id);
    if (!id) return TaskBroker.err(res, 400, 'bad_id', 'invalid task id');
    const expectRev = parseExpectRev(input.expectRev);
    if (expectRev === null) return TaskBroker.err(res, 400, 'need_rev', 'expectRev (non-negative integer) is required — read it from `md-task get <id>`');
    const patchIn = (input.patch && typeof input.patch === 'object') ? input.patch as Record<string, unknown> : {};
    // Reject unknown keys outright (fail-closed) rather than silently dropping them.
    const unknown = Object.keys(patchIn).filter((k) => !PATCHABLE.has(k));
    if (unknown.length) return TaskBroker.err(res, 400, 'bad_patch_field', `these fields are not patchable via md-task: ${unknown.join(', ')} (allowed: ${[...PATCHABLE].join(', ')})`);
    const patch: Partial<HiveTask> = {};
    if ('title' in patchIn) { const t = TaskBroker.validTitle(patchIn.title); if (!t.ok) return TaskBroker.err(res, 400, 'bad_title', t.error); patch.title = t.title; }
    if ('description' in patchIn) patch.description = TaskBroker.validText(patchIn.description, 8000) ?? '';
    if ('priority' in patchIn) { const p = TaskBroker.validPriority(patchIn.priority); if (p === undefined) return TaskBroker.err(res, 400, 'bad_priority', 'priority must be an integer 0..100'); patch.priority = p; }
    if ('assignee' in patchIn) { const a = TaskBroker.validId(patchIn.assignee); if (patchIn.assignee !== null && a === null) return TaskBroker.err(res, 400, 'bad_assignee', 'invalid assignee id'); patch.assignee = a ?? undefined; }
    if ('due' in patchIn) patch.due = TaskBroker.validText(patchIn.due, 40) ?? undefined;
    if ('projectId' in patchIn) { const pj = TaskBroker.validId(patchIn.projectId); if (patchIn.projectId !== null && pj === null) return TaskBroker.err(res, 400, 'bad_project', 'invalid projectId'); patch.projectId = pj ?? undefined; }
    if (Object.keys(patch).length === 0) return TaskBroker.err(res, 400, 'empty_patch', 'no valid fields to patch');
    const r = this.deps.patchTask(id, patch, { expectRev });
    if (!r.ok) { this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'patch', taskId: id, expectRev, ok: false, reason: r.reason, durationMs: Date.now() - started }); return this.failResult(res, r); }
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'patch', taskId: id, expectRev, resultRev: r.task.rev, ok: true, durationMs: Date.now() - started });
    return TaskBroker.send(res, 200, { ok: true, task: r.task, eventId });
  }

  // ── OP: delete (expectRev REQUIRED) ─────────────────────────────────────────
  private opDelete(res: ServerResponse, cap: Capability, input: Record<string, unknown>, started: number): void {
    const eventId = this.newEventId();
    const id = TaskBroker.validId(input.id);
    if (!id) return TaskBroker.err(res, 400, 'bad_id', 'invalid task id');
    const expectRev = parseExpectRev(input.expectRev);
    if (expectRev === null) return TaskBroker.err(res, 400, 'need_rev', 'expectRev (non-negative integer) is required — read it from `md-task get <id>`');
    const r = this.deps.deleteTask(id, { expectRev, guardHumanQuestion: true });
    if (!r.ok) { this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'delete', taskId: id, expectRev, ok: false, reason: r.reason, durationMs: Date.now() - started }); return this.failResult(res, r); }
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'delete', taskId: id, expectRev, ok: true, durationMs: Date.now() - started });
    return TaskBroker.send(res, 200, { ok: true, eventId });
  }

  // ── OP: ask (append human question + block + clear lease atomically) ─────────
  private opAsk(res: ServerResponse, cap: Capability, input: Record<string, unknown>, started: number): void {
    const eventId = this.newEventId();
    const id = TaskBroker.validId(input.id);
    if (!id) return TaskBroker.err(res, 400, 'bad_id', 'invalid task id');
    const q = typeof input.q === 'string' ? input.q : '';
    if (!q.trim()) return TaskBroker.err(res, 400, 'bad_question', 'a question (--q) is required');
    const expectRev = parseExpectRev(input.expectRev);
    if (expectRev === null) return TaskBroker.err(res, 400, 'need_rev', 'expectRev (non-negative integer) is required — read it from `md-task get <id>`');
    const r = this.deps.askHumanQuestion(id, q, { expectRev });
    if (!r.ok) { this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'ask', taskId: id, expectRev, ok: false, reason: r.reason, durationMs: Date.now() - started }); return this.failResult(res, r); }
    this.audit({ eventId, at: Date.now(), agentId: cap.agentId, op: 'ask', taskId: id, qaId: r.qaId, expectRev, resultRev: r.task.rev, status: r.task.status, ok: true, durationMs: Date.now() - started });
    return TaskBroker.send(res, 200, { ok: true, task: r.task, qaId: r.qaId, eventId });
  }

  // ── OP: get (strict single-card read) ───────────────────────────────────────
  private opGet(res: ServerResponse, _cap: Capability, input: Record<string, unknown>): void {
    const id = TaskBroker.validId(input.id);
    if (!id) return TaskBroker.err(res, 400, 'bad_id', 'invalid task id');
    const task = this.deps.getTask(id);   // may throw → caught as 409 ledger_error
    if (!task) return TaskBroker.err(res, 404, 'missing', 'no such task');
    return TaskBroker.send(res, 200, { ok: true, task });
  }

  // ── OP: list (strict full read so GOD can reconcile) ────────────────────────
  private opList(res: ServerResponse, _cap: Capability): void {
    const tasks = this.deps.listTasks();  // may throw → caught as 409 ledger_error
    return TaskBroker.send(res, 200, { ok: true, tasks });
  }

  private audit(e: TaskBrokerAuditEvent): void {
    try { this.deps.audit(e); } catch { /* audit must never break the op */ }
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
