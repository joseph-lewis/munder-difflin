'use strict';

/**
 * Review gate — CONTROLLER integration (injected deps, no fs/hive).
 * Exercises the tick() dispatch path and the onRouted() verdict-capture path end
 * to end against an in-memory fake ledger, proving: skip vs review vs infra-block
 * routing, reviewer dispatch + pending marking, PASS acceptance, FAIL reopen with a
 * findings relay to the assignee, and no-reviewer parking + escalation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { ReviewGateController, commandHashOf } = loadTs('src/main/reviewGate.ts');

/** The verifyCommand used by the both-gates fixtures — its hash must match what the
 *  controller computes so the cached-green + PASS-finalize command guards line up. */
const VERIFY_CMD = 'npm test';
const VERIFY_CMD_HASH = commandHashOf(VERIFY_CMD);

/** Build a controller over a mutable in-memory ledger + captured outbound sends. */
function harness(opts = {}) {
  const tasks = opts.tasks ?? [];
  const sends = [];
  let msgSeq = 0;
  const agents = opts.agents ?? {
    'kevin-1': { id: 'kevin-1', provider: 'claude' },
    'oscar-1': { id: 'oscar-1', provider: 'codex' }
  };
  const projects = opts.projects ?? [{ id: 'p1', reviewerIds: ['oscar-1'], reviewPolicy: 'every', reviewMaxRounds: 1, primaryManagerId: 'jim-1' }];
  const diff = opts.diff ?? { baseSha: 'b', headSha: 'h1', diffHash: 'd1', patch: '+code', nameStatus: 'M\tsrc/x.ts', truncated: false, empty: false };

  const find = (id) => tasks.find((t) => t.id === id);
  const deps = {
    readTasks: () => tasks,
    readProjects: () => projects,
    readAgents: () => agents,
    liveIds: () => new Set(opts.liveIds ?? ['kevin-1', 'oscar-1']),
    receivable: () => true,
    computeDiff: () => (opts.diff === null ? null : diff),
    currentHead: () => (opts.currentHead !== undefined ? opts.currentHead : (opts.diff === null ? null : diff.headSha)),
    openReview: (id, pin) => {
      const t = find(id); if (!t) return { ok: false };
      // Mirror hive.openReview: a SAME-HEAD reopen preserves the cached verification
      // (so a green verify isn't lost when the reviewer stage re-pins the same head).
      const sameHead = !!t.review && t.review.headSha === pin.headSha;
      t.review = {
        required: true, state: 'awaiting', attemptId: 'att-1', headSha: pin.headSha, diffHash: pin.diffHash,
        fixRounds: t.review?.fixRounds ?? 0, infraAttempts: 0,
        verification: sameHead ? t.review?.verification : undefined
      };
      return { ok: true, attemptId: 'att-1' };
    },
    markPending: (id, attemptId, reviewerId, requestMessageId) => {
      const t = find(id); if (!t || !t.review) return { ok: false };
      t.review = { ...t.review, state: 'pending', reviewerId, requestMessageId };
      return { ok: true };
    },
    markSkipped: (id, pin, reason) => { const t = find(id); if (t) t.review = { required: true, state: 'skipped', classification: reason }; },
    blockInfra: (id, cls) => { const t = find(id); if (t) { t.status = 'blocked'; t.review = { ...(t.review ?? { required: true }), state: 'blocked', classification: cls }; } },
    recordVerdict: (id, reply, o) => {
      const t = find(id); if (!t || !t.review || t.review.state !== 'pending') return { ok: false };
      if (reply.requestMessageId !== t.review.requestMessageId) return { ok: false };
      if (reply.pass) { t.review = { ...t.review, state: 'pass' }; return { ok: true, disposition: 'pass' }; }
      const rounds = (t.review.fixRounds ?? 0) + 1;
      if (rounds <= Math.max(1, o.maxRounds)) { t.status = 'doing'; t.review = { ...t.review, state: 'fail', fixRounds: rounds }; return { ok: true, disposition: 'reopened' }; }
      t.status = 'blocked'; t.review = { ...t.review, state: 'blocked', fixRounds: rounds }; return { ok: true, disposition: 'blocked' };
    },
    send: (partial, from) => { const id = `m-${++msgSeq}`; sends.push({ id, from, ...partial }); return id; },
    log: () => {}
  };
  // ─── Verification bookend deps (opt-in via opts.verify) ──────────────────────
  // opts.verify: a function (task, proj) => outcomeReport | null, OR a static report.
  // Only wired when provided so pre-existing tests keep the review-only pipeline.
  if (opts.verify !== undefined) {
    const verifyCalls = [];
    deps.verify = async (task, proj) => {
      verifyCalls.push({ taskId: task.id, headSha: opts.diff === null ? null : diff.headSha });
      const r = typeof opts.verify === 'function' ? await opts.verify(task, proj) : opts.verify;
      return r;
    };
    // Reviewer-PASS worktree re-check (review P1). opts.recheck: a value or a
    // function(task,proj) => { kind:'clean'|'dirty'|'infra', headSha, reason } | null.
    // Defaults to 'clean' at the pinned head so a plain PASS still accepts.
    deps.recheckClean = async (task) => {
      const t = find(task.id);
      if (typeof opts.recheck === 'function') return await opts.recheck(task);
      if (opts.recheck !== undefined) return opts.recheck;
      return { kind: 'clean', headSha: t?.review?.headSha ?? (opts.diff === null ? null : diff.headSha) };
    };
    // Faithful mirror of hive.finalizeVerifiedPass over the fake ledger.
    deps.finalizeVerifiedPass = (id, binding, check, o) => {
      const t = find(id); if (!t || !t.review) return { ok: false, reason: 'missing' };
      const r = t.review;
      if (t.status !== 'done' || r.state !== 'pending') return { ok: false, reason: 'not-pending' };
      if (binding.attemptId && r.attemptId && binding.attemptId !== r.attemptId) return { ok: false, reason: 'stale' };
      if (binding.requestMessageId && r.requestMessageId && binding.requestMessageId !== r.requestMessageId) return { ok: false, reason: 'stale' };
      if (binding.expectedHead && r.headSha && binding.expectedHead !== r.headSha) return { ok: false, reason: 'stale' };
      const v = r.verification;
      const green = !!v && v.outcome === 'tests-green+clean'
        && (!binding.expectedHead || v.headSha === binding.expectedHead)
        && (!binding.expectedCommandHash || v.commandHash === binding.expectedCommandHash);
      if (!green) return { ok: false, reason: 'no-green-verification' };
      if ((check.kind === 'clean' || check.kind === 'dirty') && check.headSha && r.headSha && check.headSha !== r.headSha) return { ok: false, reason: 'stale' };
      if (check.kind === 'clean') { t.review = { ...r, state: 'pass' }; return { ok: true, disposition: 'pass' }; }
      if (check.kind === 'infra') { t.status = 'blocked'; t.review = { ...r, state: 'blocked', classification: 'verify_recheck_infra', infraAttempts: (r.infraAttempts ?? 0) + 1 }; return { ok: true, disposition: 'blocked-infra' }; }
      const rounds = (r.fixRounds ?? 0) + 1;
      if (rounds <= Math.max(0, o.maxRounds)) { t.status = 'doing'; t.review = { ...r, state: 'fail', classification: 'dirty-worktree', fixRounds: rounds }; return { ok: true, disposition: 'reopened' }; }
      t.status = 'blocked'; t.review = { ...r, state: 'blocked', classification: 'budget_exhausted', fixRounds: rounds }; return { ok: true, disposition: 'blocked' };
    };
    // Faithful mirror of hive.recordVerificationResult's dispositions over the fake ledger.
    deps.recordVerification = (id, attemptId, payload, o) => {
      const t = find(id); if (!t || !t.review) return { ok: false, reason: 'missing' };
      if (t.review.state !== 'awaiting') return { ok: false, reason: 'not-awaiting' };
      if (attemptId && t.review.attemptId && attemptId !== t.review.attemptId) return { ok: false, reason: 'stale' };
      const verification = { outcome: payload.outcome, reason: payload.reason, headSha: payload.headSha, commandHash: payload.commandHash, at: Date.now() };
      if (payload.disposition === 'pass') {
        t.review = { ...t.review, verification };
        return { ok: true, disposition: 'verified' };
      }
      if (payload.disposition === 'infra') {
        t.status = 'blocked';
        t.review = { ...t.review, state: 'blocked', classification: `verify_${payload.outcome}`, infraAttempts: (t.review.infraAttempts ?? 0) + 1, verification };
        return { ok: true, disposition: 'blocked-infra' };
      }
      const rounds = (t.review.fixRounds ?? 0) + 1;
      if (rounds <= Math.max(0, o.maxRounds)) {
        t.status = 'doing';
        t.review = { ...t.review, state: 'fail', classification: payload.outcome, fixRounds: rounds, verification };
        return { ok: true, disposition: 'reopened' };
      }
      t.status = 'blocked';
      t.review = { ...t.review, state: 'blocked', classification: 'budget_exhausted', fixRounds: rounds, verification };
      return { ok: true, disposition: 'blocked' };
    };
    return { ctrl: new ReviewGateController(deps), tasks, sends, find, verifyCalls };
  }
  return { ctrl: new ReviewGateController(deps), tasks, sends, find };
}

/** A well-formed verify outcomeReport (what index.ts's computeVerification returns).
 *  commandHash defaults to the real hash of VERIFY_CMD so the controller's command
 *  guards (cache-hit + PASS finalize) recognise it as the current command. */
function vr(outcome, disposition, over = {}) {
  return { result: { outcome, reason: `${outcome}_reason`, exitCode: over.exitCode }, disposition, headSha: over.headSha ?? 'h1', commandHash: over.commandHash ?? VERIFY_CMD_HASH, durationMs: 5, outputTail: over.outputTail, outputTruncated: false };
}

function done(id, over = {}) {
  return { id, title: `t ${id}`, status: 'done', projectId: 'p1', assignee: 'kevin-1', ...over };
}

/** Drain the microtask queue a few turns so a fire-and-forget async re-dispatch
 *  (onRouted → void runGate().catch()) has settled before we assert side effects. */
async function flush(n = 4) { for (let i = 0; i < n; i++) await Promise.resolve(); }

test('tick dispatches a review to an independent reviewer and marks pending', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.review.state, 'pending');
  assert.equal(t.review.reviewerId, 'oscar-1', 'the non-assignee reviewer got it');
  const req = h.sends.find((s) => s.to === 'oscar-1');
  assert.ok(req, 'a review request was sent');
  assert.match(req.subject, /review-request/);
  assert.match(req.body, /VERDICT: PASS/, 'the fail-closed contract is in the prompt');
});

test('tick skips a trivial diff under smart policy (no reviewer bothered)', async () => {
  const h = harness({
    tasks: [done('T1')],
    projects: [{ id: 'p1', reviewerIds: ['oscar-1'], reviewPolicy: 'smart' }],
    diff: { baseSha: 'b', headSha: 'h1', diffHash: 'd', patch: '+a', nameStatus: 'M\tdocs/x.md', truncated: false, empty: false }
  });
  await h.ctrl.tick();
  assert.equal(h.find('T1').review.state, 'skipped');
  assert.equal(h.sends.length, 0, 'no reviewer dispatched for a trivial skip');
});

test('tick parks + escalates when no independent reviewer is online', async () => {
  const h = harness({ tasks: [done('T1')], liveIds: [] });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal(t.review.classification, 'reviewer_unavailable');
  assert.ok(h.sends.find((s) => s.to === 'manager'), 'escalated one hop to the manager');
});

test('tick parks + escalates on a diff_error (no git context)', async () => {
  const h = harness({ tasks: [done('T1')], diff: null });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal(t.review.classification, 'diff_error');
});

test('onRouted PASS accepts; no further sends', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick(); // → pending, reviewer oscar-1, request m-1
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS\nlgtm' });
  assert.equal(h.find('T1').review.state, 'pass');
});

test('onRouted FAIL reopens + relays findings to the assignee', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: FAIL\n- add a null check' });
  const t = h.find('T1');
  assert.equal(t.status, 'doing', 'reopened');
  const relay = h.sends.find((s) => s.to === 'kevin-1');
  assert.ok(relay, 'findings relayed to the assignee');
  assert.match(relay.body, /null check/);
});

test('onRouted ignores a reply from the wrong sender', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const before = h.find('T1').review.state;
  h.ctrl.onRouted({ from: 'someone-else', in_reply_to: 'm-1', body: 'VERDICT: PASS' });
  assert.equal(h.find('T1').review.state, before, 'a spoofed reply cannot pass the gate');
});

test('an ungated project (no reviewerIds) is never touched by the gate', async () => {
  const h = harness({ tasks: [done('T1')], projects: [{ id: 'p1', reviewerIds: [] }] });
  await h.ctrl.tick();
  assert.equal(h.find('T1').review, undefined, 'no review record created');
  assert.equal(h.sends.length, 0);
});

test('onRouted discards a PASS when HEAD drifted under review (stale_head)', async () => {
  const h = harness({ tasks: [done('T1')], currentHead: 'DIFFERENT_HEAD' });
  await h.ctrl.tick(); // pending, pinned headSha 'h1'
  const req = h.sends.find((s) => s.to === 'oscar-1');
  const sendsBefore = h.sends.length;
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  await flush(); // the stale-head re-gate is fire-and-forget (void runGate().catch())
  const t = h.find('T1');
  assert.notEqual(t.review.state, 'pass', 'a PASS for a drifted head must not accept');
  assert.ok(h.sends.length > sendsBefore, 're-dispatched a fresh review');
});

test('onRouted does NOT accept a PASS when HEAD is unreadable (fail-closed)', async () => {
  const h = harness({ tasks: [done('T1')], currentHead: null });
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  assert.notEqual(h.find('T1').review.state, 'pass', 'cannot confirm HEAD ⇒ cannot accept');
});

test('tick re-reviews an already-PASSED card whose HEAD later drifted', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  assert.equal(h.find('T1').review.state, 'pass');
  // Now HEAD drifts (a new commit landed on the passed card) — the reconciliation
  // tick must notice and re-open a review instead of leaving the stale acceptance.
  h.tasks[0].review.headSha = 'h1'; // pinned
  const sendsBefore = h.sends.length;
  // Re-run with a controller whose currentHead reports a different head.
  const h2 = harness({ tasks: h.tasks, currentHead: 'DRIFTED' });
  await h2.ctrl.tick();
  assert.ok(h2.sends.length > 0, 'a drifted accepted card is re-reviewed');
});

test('empty verdict re-dispatches (infra) rather than blocking immediately', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  const sendsBefore = h.sends.length;
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: '   ' }); // empty
  // With the fake harness openReview not tracking infraAttempts, we assert it did NOT
  // hard-block on the first empty verdict (it re-dispatched instead).
  assert.notEqual(h.find('T1').status, 'blocked', 'first empty verdict should not park the card');
});

test('tick re-dispatches a pending review that timed out', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick(); // → pending with requestedAt now
  const t = h.find('T1');
  // Force the pending request into the distant past.
  t.review.requestedAt = Date.now() - (60 * 60 * 1000);
  const sendsBefore = h.sends.length;
  await h.ctrl.tick();
  assert.ok(h.sends.length > sendsBefore, 'a stuck pending review is re-dispatched after the timeout');
});

test('tick does NOT re-dispatch a fresh pending review (still within timeout)', async () => {
  const h = harness({ tasks: [done('T1')] });
  await h.ctrl.tick();
  const sendsBefore = h.sends.length;
  await h.ctrl.tick(); // immediately again — still pending, not timed out
  assert.equal(h.sends.length, sendsBefore, 'no duplicate dispatch while waiting');
});

// ─── Verification bookend: two-stage gate (verify → review) ────────────────────

const P_VERIFY_REVIEW = [{ id: 'p1', reviewerIds: ['oscar-1'], reviewPolicy: 'every', reviewMaxRounds: 1, verifyCommand: VERIFY_CMD }];
const P_VERIFY_ONLY = [{ id: 'p1', reviewerIds: [], reviewPolicy: 'off', reviewMaxRounds: 1, verifyCommand: VERIFY_CMD }];

test('verify PASS then proceeds to the reviewer stage', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('tests-green+clean', 'pass') });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.review.verification.outcome, 'tests-green+clean', 'verification recorded');
  assert.equal(t.review.state, 'pending', 'proceeded to reviewer after a green verify');
  assert.ok(h.sends.find((s) => s.to === 'oscar-1'), 'reviewer dispatched');
});

test('verify FAIL reopens the card + messages the assignee, no reviewer bothered', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('tests-fail', 'work-defect', { exitCode: 1 }) });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'doing', 'reopened');
  assert.equal(t.review.state, 'fail');
  const relay = h.sends.find((s) => s.to === 'kevin-1');
  assert.ok(relay, 'assignee told to fix');
  assert.match(relay.subject, /verification failed/i);
  assert.equal(h.sends.find((s) => s.to === 'oscar-1'), undefined, 'reviewer never sees a failed-verify card');
});

test('dirty worktree reopens with a commit-your-work message', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('dirty-worktree', 'work-defect') });
  await h.ctrl.tick();
  const relay = h.sends.find((s) => s.to === 'kevin-1');
  assert.match(relay.body, /UNCOMMITTED/i, 'told to commit');
  assert.equal(h.find('T1').status, 'doing');
});

test('verify infra-error parks the card blocked-infra + escalates (no round burned)', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('infra-error', 'infra') });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal((t.review.fixRounds ?? 0), 0, 'infra never burns a fix round');
  assert.ok(h.sends.find((s) => s.to === 'manager'), 'escalated to a human');
});

test('verify-only project (no reviewers) accepts via skipped after a green verify', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_ONLY, verify: vr('tests-green+clean', 'pass') });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.review.state, 'skipped', 'deterministic gate passed → accepted, no LLM reviewer');
  assert.equal(h.sends.length, 0, 'no reviewer dispatched for a verify-only project');
});

test('a null verify report (runner unavailable) parks blocked-infra + escalates', async () => {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: null });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.ok(h.sends.find((s) => s.to === 'manager'), 'escalated when verification cannot run');
});

test('verify cache hit: a same-head green verification is not re-run on the next tick', async () => {
  let calls = 0;
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_REVIEW,
    verify: () => { calls++; return vr('tests-green+clean', 'pass'); }
  });
  await h.ctrl.tick(); // verify runs (calls=1) → pending reviewer
  assert.equal(calls, 1);
  // Force the card back to awaiting (simulate a reviewer redispatch) but KEEP the
  // cached verification for head h1 — the controller must reuse it, not re-run.
  const t = h.find('T1');
  t.review = { ...t.review, state: 'awaiting' };
  await h.ctrl.tick();
  assert.equal(calls, 1, 'cached verification for the same head is reused');
});

test('verify runs only for a done card (todo/doing cards are ignored)', async () => {
  let calls = 0;
  const h = harness({
    tasks: [done('T1', { status: 'doing' })], projects: P_VERIFY_REVIEW,
    verify: () => { calls++; return vr('tests-green+clean', 'pass'); }
  });
  await h.ctrl.tick();
  assert.equal(calls, 0, 'a non-done card is never verified');
});

// ─── Verification bookend: reviewer-PASS acceptance re-check (review P1) ────────

/** Drive a both-gates card to a pending reviewer, then deliver a PASS and flush the
 *  async finalizer. Returns the harness + the review-request message. */
async function toPendingThenPass(recheck) {
  const h = harness({ tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('tests-green+clean', 'pass'), recheck });
  await h.ctrl.tick(); // verify green → reviewer dispatched → pending
  const req = h.sends.find((s) => s.to === 'oscar-1');
  assert.ok(req, 'reviewer was dispatched');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS\nlgtm' });
  await flush(8); // the finalizer awaits the (settled) gate + probe
  return { h, req };
}

test('reviewer PASS + still-clean worktree → accepted', async () => {
  const { h } = await toPendingThenPass({ kind: 'clean', headSha: 'h1' });
  assert.equal(h.find('T1').review.state, 'pass', 'clean at accept time → accepted');
});

test('reviewer PASS but worktree went DIRTY under review → reopened + assignee told', async () => {
  const { h } = await toPendingThenPass({ kind: 'dirty', headSha: 'h1', reason: 'dirty_after_verify' });
  const t = h.find('T1');
  assert.equal(t.status, 'doing', 'a post-verify dirty tree reopens instead of accepting');
  assert.equal(t.review.classification, 'dirty-worktree');
  const msg = h.sends.find((s) => s.to === 'kevin-1' && /worktree/i.test(s.subject));
  assert.ok(msg, 'assignee told the worktree became dirty');
});

test('reviewer PASS but the clean re-check hits infra → blocked-infra, no round burned', async () => {
  const { h } = await toPendingThenPass({ kind: 'infra', reason: 'status_unreadable' });
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal(t.review.classification, 'verify_recheck_infra');
  assert.equal((t.review.fixRounds ?? 0), 0, 'an infra recheck never burns a fix round');
});

test('reviewer PASS re-check probing null (recheck unavailable) → blocked-infra', async () => {
  const { h } = await toPendingThenPass(null);
  assert.equal(h.find('T1').status, 'blocked', 'a failed probe fails closed, not accept');
});

test('duplicate PASS replies only finalize once (coalesced)', async () => {
  let probes = 0;
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_REVIEW, verify: vr('tests-green+clean', 'pass'),
    recheck: () => { probes++; return { kind: 'clean', headSha: 'h1' }; }
  });
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' }); // duplicate
  await flush(8);
  assert.equal(probes, 1, 'the second PASS for the same request is coalesced');
  assert.equal(h.find('T1').review.state, 'pass');
});

test('a review-only project (no verifyCommand) still accepts a PASS directly (no recheck)', async () => {
  // No verify wired ⇒ the both-gates branch is skipped; recordVerdict accepts.
  const h = harness({ tasks: [done('T1')] }); // default project: reviewers, no verifyCommand, no verify dep
  await h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  assert.equal(h.find('T1').review.state, 'pass', 'review-only path is unaffected by the recheck');
});

// ─── Verification bookend: SKIP-path acceptance re-check (review round-2 P1) ────
// A verify-enabled project that ACCEPTS via the skip path (reviewer off, or a
// trivial/not-risky diff) must re-confirm the tree is still clean first — the same
// window the reviewer-PASS finalize closes.

// verify-enabled + reviewPolicy 'smart' so a trivial diff SKIPS the reviewer but the
// verify gate still runs (both gates on, but the reviewer decision is skip).
const P_VERIFY_SMART = [{ id: 'p1', reviewerIds: ['oscar-1'], reviewPolicy: 'smart', reviewMaxRounds: 1, verifyCommand: VERIFY_CMD }];
const TRIVIAL_DIFF = { baseSha: 'b', headSha: 'h1', diffHash: 'd', patch: '+a', nameStatus: 'M\tdocs/x.md', truncated: false, empty: false };

test('skip-accept: verify-only + still-clean tree → accepted via skipped', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_ONLY,
    verify: vr('tests-green+clean', 'pass'), recheck: { kind: 'clean', headSha: 'h1' }
  });
  await h.ctrl.tick();
  assert.equal(h.find('T1').review.state, 'skipped', 'clean at accept time → accepted');
  assert.equal(h.sends.length, 0, 'no reviewer, no worker nag on a clean accept');
});

test('skip-accept: verify-only but tree went DIRTY before accept → reopened + worker told, NOT skipped', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_ONLY,
    verify: vr('tests-green+clean', 'pass'), recheck: { kind: 'dirty', headSha: 'h1', reason: 'dirty_after_verify' }
  });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.notEqual(t.review.state, 'skipped', 'a dirty tree is NOT silently accepted');
  assert.equal(t.status, 'doing', 'reopened for the worker to clean');
  assert.equal(t.review.classification, 'dirty-worktree');
  assert.ok(h.sends.find((s) => s.to === 'kevin-1' && /dirty/i.test(s.subject)), 'assignee told to clean the worktree');
});

test('skip-accept: verify-only + recheck infra → parked blocked-infra, not accepted', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_ONLY,
    verify: vr('tests-green+clean', 'pass'), recheck: { kind: 'infra', reason: 'status_unreadable' }
  });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked', 'a tree we could not confirm fails closed');
  assert.equal(t.review.classification, 'skip_recheck_infra');
  assert.ok(h.sends.find((s) => s.to === 'manager'), 'escalated to a human');
});

test('skip-accept: recheck probe returning null (unwired-at-runtime) → blocked-infra', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_ONLY,
    verify: vr('tests-green+clean', 'pass'), recheck: null
  });
  await h.ctrl.tick();
  assert.equal(h.find('T1').status, 'blocked', 'a null probe fails closed');
});

test('skip-accept: trivial diff on a both-gates project re-checks clean before skipping the reviewer', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_SMART, diff: TRIVIAL_DIFF,
    verify: vr('tests-green+clean', 'pass'), recheck: { kind: 'dirty', headSha: 'h1', reason: 'dirty_after_verify' }
  });
  await h.ctrl.tick();
  const t = h.find('T1');
  assert.notEqual(t.review.state, 'skipped', 'trivial-skip does NOT bypass the clean re-check');
  assert.equal(t.status, 'doing', 'a dirty tree reopens even on the trivial-skip path');
});

// ─── Verification bookend: reviewer-PASS finalize DRIFT re-gate (review round-2 P2) ──
// When the tree drifts (HEAD moved) between the reviewer's PASS and the finalize
// probe, finalizeVerifiedPass returns { ok:false, reason:'stale' } — the card must be
// RE-GATED (fresh verify+review on the new head), not left stuck pending.

test('reviewer PASS but HEAD drifted before the probe → re-gated (not stuck pending)', async () => {
  const h = harness({
    tasks: [done('T1')], projects: P_VERIFY_REVIEW,
    verify: vr('tests-green+clean', 'pass'),
    // The probe observes a DIFFERENT head than the pinned h1 ⇒ finalize returns stale.
    recheck: { kind: 'clean', headSha: 'h2-DRIFTED' }
  });
  await h.ctrl.tick(); // verify → reviewer pending at h1 (request m-1)
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  await flush(12); // finalizer sees drift (stale) → re-gate kicks a fresh runGate
  const t = h.find('T1');
  assert.notEqual(t.review.state, 'pass', 'the stale PASS was NOT accepted');
  // Re-gate re-opens the review + re-dispatches: a SECOND review request is sent and
  // the card is pending again (not stuck on the superseded request).
  const reqs = h.sends.filter((s) => s.to === 'oscar-1');
  assert.equal(reqs.length, 2, 'a fresh review was dispatched after the drift (not left stuck)');
  assert.equal(t.review.state, 'pending', 'card is actively re-gated, not stuck');
});
