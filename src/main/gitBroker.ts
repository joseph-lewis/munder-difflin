// gitBroker.ts — the loopback capability broker for agent GitHub actions.
//
// Agents have NO GitHub credentials (agentEnvGuard strips them). This broker is
// the ONLY way an agent performs its ALLOWED actions — publish its OWN branch,
// open a PR, comment, leave an ADVISORY review, list/view PRs — without ever
// touching the user's credential. The human merges via a separate main-process
// IPC path (NOT this socket).
//
// Design mirrors integrationBroker.ts / slack.ts: a 127.0.0.1-only HTTP server
// with per-agent capability tokens (random handles, in-memory, never persisted).
// The agent's `md-git` CLI POSTs typed JSON to /v1/<op>. The broker:
//   1. checks loopback + capability token (constant-time),
//   2. resolves the agent's AUTHORITATIVE git context by the token (NOT by any
//      field the agent sends) — so an agent can only ever act as itself,
//   3. validates the typed request (fixed enums, size caps),
//   4. runs the real git/gh with the USER's creds via the hardened runner in a
//      dedicated cwd, injecting a broker-authored attribution banner,
//   5. records an audit event, and returns an allowlisted JSON result.
//
// There is NO generic /git, /gh, /api, or argv endpoint. Merge is not here.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentGitContext, GitContextRegistry } from './gitContext';
import { isAgentBranch } from './gitContext';
import { runTool, type RunnerDeps } from './gitBrokerRunner';
import { cleanAgentBody, composeBody, type Attribution } from './gitAttribution';

const MAX_BODY_BYTES = 512 * 1024;         // request JSON cap
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;  // capability expiry (12h) — generation still checked
const MAX_CONCURRENT_PER_AGENT = 2;        // simple fan-out cap

/** An audit event the broker emits for every write (attribution integrity). */
export interface GitBrokerAuditEvent {
  eventId: string;
  at: number;
  agentId: string;
  op: string;
  projectId?: string | null;
  repo?: string;
  branch?: string;
  oid?: string;
  prNumber?: number;
  /** GitHub issue number for issue-close/issue-reopen ops (NOT a PR — kept
   *  distinct so the audit never mislabels an issue as a PR). */
  issueNumber?: number;
  resultUrl?: string;
  ok: boolean;
  error?: string;
}

export interface ProjectResolved {
  id: string;
  name: string;
  /** owner/repo for --repo. */
  githubRepo?: string;
  defaultBranch?: string;
  repoRoot?: string;
}

export interface GitBrokerDeps extends RunnerDeps {
  /** The authoritative agent→branch context registry (keyed by session id). */
  contexts: GitContextRegistry;
  /** Resolve a project by id → canonical repo + default branch (for --repo/--base). */
  getProject: (id: string | null | undefined) => ProjectResolved | undefined;
  /** A dedicated, agent-inaccessible working dir for broker git/gh operations. */
  brokerWorkDir: () => string;
  /** Append an audit event (persisted by the caller). */
  audit: (e: GitBrokerAuditEvent) => void;
  /** Sign a payload for the hidden content-bound HMAC marker (optional). */
  sign?: (payload: string) => string | undefined;
}

interface Capability {
  agentId: string;
  sessionId: string;
  grantedAt: number;
  expiresAt: number;
  inflight: number;
}

/** True for IPv4 loopback (127.0.0.0/8) and IPv6 ::1. */
function isLoopback(addr: string): boolean {
  const a = addr.replace(/^::ffff:/, '');
  return a === '::1' || a.startsWith('127.');
}

export class GitBroker {
  private server: Server | null = null;
  private port = 0;
  private readonly deps: GitBrokerDeps;
  private readonly byToken = new Map<string, Capability>();
  private readonly bySession = new Map<string, string>();

  constructor(deps: GitBrokerDeps) {
    this.deps = deps;
  }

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

  /** Mint a per-agent capability token bound to a live session. Revokes any prior
   *  token for the session first (rotate on respawn). */
  grant(sessionId: string, agentId: string): string {
    this.revoke(sessionId);
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    this.byToken.set(token, { agentId, sessionId, grantedAt: now, expiresAt: now + TOKEN_TTL_MS, inflight: 0 });
    this.bySession.set(sessionId, token);
    return token;
  }

  /** Revoke a session's capability (teardown/respawn/failure). Idempotent. */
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
  private static err(res: ServerResponse, status: number, code: string, message: string): void {
    GitBroker.send(res, status, { error: message, code });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopback(req.socket.remoteAddress ?? '')) return GitBroker.err(res, 403, 'forbidden', 'loopback callers only');
    if ((req.method ?? '').toUpperCase() !== 'POST') return GitBroker.err(res, 405, 'method', 'POST only');

    const token = GitBroker.tokenFrom(req);
    // First resolution — just enough to reserve a concurrency slot and reject
    // obviously-bad callers before we read a (potentially slow, partial) body.
    const cap0 = this.resolveCapability(token);
    if (!cap0) return GitBroker.err(res, 401, 'unauthorized', 'missing or invalid capability token');

    const m = /^\/v1\/([a-z-]+)\/?$/.exec((req.url ?? '').split('?')[0]);
    if (!m) return GitBroker.err(res, 404, 'not_found', 'expected /v1/<op>');
    const op = m[1];

    // RESERVE the concurrency slot BEFORE the first await (finding #5): otherwise
    // an agent can open many partial POSTs that all observe inflight===0 and
    // bypass the cap, and can also complete a request after its token is revoked.
    if (cap0.inflight >= MAX_CONCURRENT_PER_AGENT) return GitBroker.err(res, 429, 'busy', 'too many concurrent broker ops');
    cap0.inflight++;
    try {
      // Apply a hard deadline to the body read so a slow-loris partial POST can't
      // hold a slot open indefinitely.
      let body: unknown = {};
      try {
        const raw = await readBodyCapped(req, 15_000);
        body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch (e) {
        const msg = (e as Error).message;
        if (msg === 'too_large') return GitBroker.err(res, 413, 'too_large', 'request body too large');
        if (msg === 'timeout') return GitBroker.err(res, 408, 'timeout', 'request body read timed out');
        return GitBroker.err(res, 400, 'bad_json', 'invalid JSON body');
      }
      const input = (body && typeof body === 'object') ? body as Record<string, unknown> : {};

      // RE-RESOLVE token + context AFTER the body read and immediately before any
      // side effect (finding #5): the token may have been revoked/expired while
      // we awaited the body, or the session's context torn down.
      const cap = this.resolveCapability(token);
      if (!cap || cap !== cap0) return GitBroker.err(res, 401, 'unauthorized', 'capability was revoked or expired');
      const ctx = this.deps.contexts.get(cap.sessionId);
      if (!ctx || ctx.agentId !== cap.agentId) {
        return GitBroker.err(res, 409, 'no_context', 'no live git context for this session (agent not isolated?)');
      }

      switch (op) {
        case 'publish':    return await this.opPublish(res, ctx);
        case 'pr-open':    return await this.opPrOpen(res, ctx, input);
        case 'pr-comment': return await this.opPrComment(res, ctx, input);
        case 'pr-review':  return await this.opPrReview(res, ctx, input);
        case 'pr-list':    return await this.opPrList(res, ctx, input);
        case 'pr-view':    return await this.opPrView(res, ctx, input);
        default:           return GitBroker.err(res, 404, 'unknown_op', `unknown op: ${op}`);
      }
    } catch (e) {
      return GitBroker.err(res, 500, 'internal', e instanceof Error ? e.message : String(e));
    } finally {
      cap0.inflight--;
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private newEventId(): string { return randomBytes(9).toString('base64url'); }

  private attributionFor(ctx: AgentGitContext): Attribution {
    const proj = this.deps.getProject(ctx.projectId);
    return { agentId: ctx.agentId, agentName: ctx.agentName, orgRole: ctx.orgRole, projectName: proj?.name };
  }

  /** Resolve the project's canonical repo (owner/repo) for --repo, requiring one
   *  to be configured (we never guess a remote from agent input). */
  private repoSlug(ctx: AgentGitContext): { ok: true; repo: string; base: string } | { ok: false; error: string } {
    const proj = this.deps.getProject(ctx.projectId);
    if (!proj?.githubRepo || !/^[^/\s]+\/[^/\s]+$/.test(proj.githubRepo)) {
      return { ok: false, error: 'project has no configured githubRepo (owner/repo)' };
    }
    const base = proj.defaultBranch || ctx.baseBranch || 'main';
    return { ok: true, repo: proj.githubRepo, base };
  }

  // ── OP: publish the agent's OWN branch ──────────────────────────────────────
  // The agent supplies NOTHING (no ref, no remote). The broker reads the agent's
  // worktree HEAD, verifies it is on the agent's own `agent/<owner>/<task>`
  // branch, resolves the exact commit OID, then pushes precisely
  //   <oid>:refs/heads/<branch>
  // to the canonical repo with --force-with-lease. So an agent can NEVER push
  // anything but its own branch, and never to the protected branch.
  private async opPublish(res: ServerResponse, ctx: AgentGitContext): Promise<void> {
    const eventId = this.newEventId();
    const slug = this.repoSlug(ctx);
    if (!slug.ok) { this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: false, error: slug.error, projectId: ctx.projectId }); return GitBroker.err(res, 400, 'no_repo', slug.error); }

    // 1) Verify the worktree is on the EXPECTED agent branch.
    const headRef = await runTool({ tool: 'git', args: ['-C', ctx.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], cwd: ctx.worktreePath }, this.deps);
    const branch = headRef.stdout.trim();
    if (!headRef.ok || branch !== ctx.branch || !isAgentBranch(branch)) {
      const error = `worktree is not on the expected agent branch (on '${branch || '?'}', expected '${ctx.branch}')`;
      this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: false, error, branch, projectId: ctx.projectId });
      return GitBroker.err(res, 409, 'wrong_branch', error);
    }
    // 2) Resolve the exact commit OID and confirm it's a commit object.
    const revParse = await runTool({ tool: 'git', args: ['-C', ctx.worktreePath, 'rev-parse', 'HEAD'], cwd: ctx.worktreePath }, this.deps);
    const oid = revParse.stdout.trim();
    if (!revParse.ok || !/^[0-9a-f]{7,64}$/.test(oid)) {
      this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: false, error: 'could not resolve HEAD oid', branch, projectId: ctx.projectId });
      return GitBroker.err(res, 500, 'no_oid', 'could not resolve HEAD commit');
    }
    const catType = await runTool({ tool: 'git', args: ['-C', ctx.worktreePath, 'cat-file', '-t', oid], cwd: ctx.worktreePath }, this.deps);
    if (catType.stdout.trim() !== 'commit') {
      this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: false, error: 'HEAD is not a commit', branch, oid, projectId: ctx.projectId });
      return GitBroker.err(res, 409, 'not_commit', 'HEAD does not resolve to a commit');
    }

    // 3) Push exactly <oid>:refs/heads/<branch> to the canonical repo, from the
    //    agent's worktree BUT with the broker's clean auth env (the runner uses
    //    authEnv()), a PINNED refspec, and --force-with-lease. The remote is the
    //    canonical HTTPS URL for the project repo (never an agent-controlled one).
    const remoteUrl = `https://github.com/${slug.repo}.git`;
    const refspec = `${oid}:refs/heads/${branch}`;
    // HARDENING (finding #2): the push runs against the AGENT-controlled repo, so
    // its .git/config could weaponize hooks, url-rewrites, or credential helpers
    // to run arbitrary code / redirect the push under the broker's real auth. We
    // neutralize those config-driven vectors at invocation:
    //   - core.hooksPath=<null>  + --no-verify : no pre-push / hook execution
    //   - credential.helper=''   (twice: clear then set empty) : no repo helper
    //   - protocol.allow / url.*.insteadOf can't redirect an EXPLICIT remoteUrl,
    //     but we also disable fsmonitor (which can exec a program).
    // NOTE: this raises the bar but is NOT a substitute for OS isolation — a
    // same-UID agent still shares this process's ambient authority. Honest label
    // in the UI reflects "best-effort", never "enforced".
    const push = await runTool({
      tool: 'git',
      args: [
        '-C', ctx.worktreePath,
        '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-c', 'core.fsmonitor=false',
        '-c', 'credential.helper=',
        '-c', 'protocol.ext.allow=never',
        'push', '--no-verify', '--force-with-lease', remoteUrl, refspec
      ],
      cwd: ctx.worktreePath,
      timeoutMs: 60_000
    }, this.deps);
    if (!push.ok) {
      this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: false, error: push.stderr || push.error, branch, oid, repo: slug.repo, projectId: ctx.projectId });
      return GitBroker.err(res, 502, 'push_failed', push.stderr || push.error || 'push failed');
    }
    this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'publish', ok: true, branch, oid, repo: slug.repo, projectId: ctx.projectId });
    return GitBroker.send(res, 200, { ok: true, branch, oid, repo: slug.repo, eventId });
  }

  /** Validate a title: single line, no controls, bounded. */
  private static validTitle(t: unknown): { ok: true; title: string } | { ok: false; error: string } {
    if (typeof t !== 'string') return { ok: false, error: 'title must be a string' };
    const title = t.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
    if (!title) return { ok: false, error: 'title is empty' };
    if (title.length > 200) return { ok: false, error: 'title too long' };
    return { ok: true, title };
  }

  // ── OP: open a PR (fixed --repo/--head/--base; base = project default) ───────
  private async opPrOpen(res: ServerResponse, ctx: AgentGitContext, input: Record<string, unknown>): Promise<void> {
    const eventId = this.newEventId();
    const slug = this.repoSlug(ctx);
    if (!slug.ok) return GitBroker.err(res, 400, 'no_repo', slug.error);
    const t = GitBroker.validTitle(input.title);
    if (!t.ok) return GitBroker.err(res, 400, 'bad_title', t.error);
    const cleaned = cleanAgentBody(typeof input.body === 'string' ? input.body : '');
    if (!cleaned.ok) return GitBroker.err(res, 400, 'bad_body', cleaned.error);
    const finalBody = composeBody({ attribution: this.attributionFor(ctx), cleanedText: cleaned.text, kind: 'pr', eventId });

    // head is the agent's OWN branch; base is the project default. Draft by
    // default so nothing looks "ready to merge" without the human.
    const args = [
      'pr', 'create',
      '--repo', slug.repo,
      '--head', ctx.branch,
      '--base', slug.base,
      '--title', t.title,
      '--body-file', '-',
      '--draft'
    ];
    const r = await runTool({ tool: 'gh', args, cwd: this.deps.brokerWorkDir(), stdin: finalBody, timeoutMs: 60_000 }, this.deps);
    const url = (r.stdout.match(/https?:\/\/\S+/) || [])[0];
    this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'pr-open', ok: r.ok, repo: slug.repo, branch: ctx.branch, resultUrl: url, error: r.ok ? undefined : (r.stderr || r.error), projectId: ctx.projectId });
    if (!r.ok) return GitBroker.err(res, 502, 'pr_open_failed', r.stderr || r.error || 'pr create failed');
    return GitBroker.send(res, 200, { ok: true, url, eventId });
  }

  private static validPrNumber(n: unknown): number | null {
    const num = typeof n === 'number' ? n : Number.parseInt(String(n ?? ''), 10);
    return Number.isInteger(num) && num > 0 && num < 10_000_000 ? num : null;
  }

  // ── OP: comment on a PR ─────────────────────────────────────────────────────
  private async opPrComment(res: ServerResponse, ctx: AgentGitContext, input: Record<string, unknown>): Promise<void> {
    const eventId = this.newEventId();
    const slug = this.repoSlug(ctx);
    if (!slug.ok) return GitBroker.err(res, 400, 'no_repo', slug.error);
    const num = GitBroker.validPrNumber(input.number);
    if (!num) return GitBroker.err(res, 400, 'bad_number', 'invalid PR number');
    const cleaned = cleanAgentBody(typeof input.body === 'string' ? input.body : '');
    if (!cleaned.ok) return GitBroker.err(res, 400, 'bad_body', cleaned.error);
    const finalBody = composeBody({ attribution: this.attributionFor(ctx), cleanedText: cleaned.text, kind: 'comment', eventId });
    const r = await runTool({ tool: 'gh', args: ['pr', 'comment', String(num), '--repo', slug.repo, '--body-file', '-'], cwd: this.deps.brokerWorkDir(), stdin: finalBody }, this.deps);
    const url = (r.stdout.match(/https?:\/\/\S+/) || [])[0];
    this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: 'pr-comment', ok: r.ok, repo: slug.repo, prNumber: num, resultUrl: url, error: r.ok ? undefined : (r.stderr || r.error), projectId: ctx.projectId });
    if (!r.ok) return GitBroker.err(res, 502, 'comment_failed', r.stderr || r.error || 'comment failed');
    return GitBroker.send(res, 200, { ok: true, url, eventId });
  }

  // ── OP: ADVISORY review (COMMENT review only — NEVER a real approve) ─────────
  // A real GitHub "approve" authorizes merge / counts toward branch protection,
  // which would break "only the human merges". So we ALWAYS post a --comment
  // review; the agent's approve/request-changes opinion is rendered in the
  // broker banner as an explicit advisory assessment.
  private async opPrReview(res: ServerResponse, ctx: AgentGitContext, input: Record<string, unknown>): Promise<void> {
    const eventId = this.newEventId();
    const slug = this.repoSlug(ctx);
    if (!slug.ok) return GitBroker.err(res, 400, 'no_repo', slug.error);
    const num = GitBroker.validPrNumber(input.number);
    if (!num) return GitBroker.err(res, 400, 'bad_number', 'invalid PR number');
    const decRaw = String(input.decision ?? 'comment');
    const decision: 'approve' | 'request-changes' | 'comment' =
      decRaw === 'approve' ? 'approve' : decRaw === 'request-changes' ? 'request-changes' : 'comment';
    const cleaned = cleanAgentBody(typeof input.body === 'string' ? input.body : '');
    if (!cleaned.ok) return GitBroker.err(res, 400, 'bad_body', cleaned.error);
    const finalBody = composeBody({ attribution: this.attributionFor(ctx), cleanedText: cleaned.text, kind: 'review', eventId, reviewDecision: decision });
    // ALWAYS --comment (advisory). Never --approve / --request-changes.
    const r = await runTool({ tool: 'gh', args: ['pr', 'review', String(num), '--repo', slug.repo, '--comment', '--body-file', '-'], cwd: this.deps.brokerWorkDir(), stdin: finalBody }, this.deps);
    this.audit({ eventId, at: Date.now(), agentId: ctx.agentId, op: `pr-review:${decision}`, ok: r.ok, repo: slug.repo, prNumber: num, error: r.ok ? undefined : (r.stderr || r.error), projectId: ctx.projectId });
    if (!r.ok) return GitBroker.err(res, 502, 'review_failed', r.stderr || r.error || 'review failed');
    return GitBroker.send(res, 200, { ok: true, advisoryDecision: decision, githubState: 'COMMENTED', eventId });
  }

  // ── OP: list PRs (read; fixed json fields) ──────────────────────────────────
  private async opPrList(res: ServerResponse, ctx: AgentGitContext, input: Record<string, unknown>): Promise<void> {
    const slug = this.repoSlug(ctx);
    if (!slug.ok) return GitBroker.err(res, 400, 'no_repo', slug.error);
    const stateRaw = String(input.state ?? 'open');
    const state = ['open', 'closed', 'merged', 'all'].includes(stateRaw) ? stateRaw : 'open';
    const r = await runTool({ tool: 'gh', args: ['pr', 'list', '--repo', slug.repo, '--state', state, '--limit', '30', '--json', 'number,title,state,headRefName,baseRefName,isDraft,url,author'], cwd: this.deps.brokerWorkDir() }, this.deps);
    if (!r.ok) return GitBroker.err(res, 502, 'list_failed', r.stderr || r.error || 'list failed');
    let items: unknown = [];
    try { items = JSON.parse(r.stdout || '[]'); } catch { items = []; }
    return GitBroker.send(res, 200, { ok: true, prs: items });
  }

  // ── OP: view one PR (read; allowlisted fields) ──────────────────────────────
  private async opPrView(res: ServerResponse, ctx: AgentGitContext, input: Record<string, unknown>): Promise<void> {
    const slug = this.repoSlug(ctx);
    if (!slug.ok) return GitBroker.err(res, 400, 'no_repo', slug.error);
    const num = GitBroker.validPrNumber(input.number);
    if (!num) return GitBroker.err(res, 400, 'bad_number', 'invalid PR number');
    const r = await runTool({ tool: 'gh', args: ['pr', 'view', String(num), '--repo', slug.repo, '--json', 'number,title,body,state,isDraft,headRefName,baseRefName,url,author,mergeable,reviewDecision'], cwd: this.deps.brokerWorkDir() }, this.deps);
    if (!r.ok) return GitBroker.err(res, 502, 'view_failed', r.stderr || r.error || 'view failed');
    let obj: unknown = {};
    try { obj = JSON.parse(r.stdout || '{}'); } catch { obj = {}; }
    return GitBroker.send(res, 200, { ok: true, pr: obj });
  }

  private audit(e: GitBrokerAuditEvent): void {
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
