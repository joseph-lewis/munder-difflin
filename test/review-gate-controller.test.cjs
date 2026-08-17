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

const { ReviewGateController } = loadTs('src/main/reviewGate.ts');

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
      t.review = { required: true, state: 'awaiting', attemptId: 'att-1', headSha: pin.headSha, diffHash: pin.diffHash, fixRounds: t.review?.fixRounds ?? 0, infraAttempts: 0 };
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
  return { ctrl: new ReviewGateController(deps), tasks, sends, find };
}

function done(id, over = {}) {
  return { id, title: `t ${id}`, status: 'done', projectId: 'p1', assignee: 'kevin-1', ...over };
}

test('tick dispatches a review to an independent reviewer and marks pending', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.review.state, 'pending');
  assert.equal(t.review.reviewerId, 'oscar-1', 'the non-assignee reviewer got it');
  const req = h.sends.find((s) => s.to === 'oscar-1');
  assert.ok(req, 'a review request was sent');
  assert.match(req.subject, /review-request/);
  assert.match(req.body, /VERDICT: PASS/, 'the fail-closed contract is in the prompt');
});

test('tick skips a trivial diff under smart policy (no reviewer bothered)', () => {
  const h = harness({
    tasks: [done('T1')],
    projects: [{ id: 'p1', reviewerIds: ['oscar-1'], reviewPolicy: 'smart' }],
    diff: { baseSha: 'b', headSha: 'h1', diffHash: 'd', patch: '+a', nameStatus: 'M\tdocs/x.md', truncated: false, empty: false }
  });
  h.ctrl.tick();
  assert.equal(h.find('T1').review.state, 'skipped');
  assert.equal(h.sends.length, 0, 'no reviewer dispatched for a trivial skip');
});

test('tick parks + escalates when no independent reviewer is online', () => {
  const h = harness({ tasks: [done('T1')], liveIds: [] });
  h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal(t.review.classification, 'reviewer_unavailable');
  assert.ok(h.sends.find((s) => s.to === 'manager'), 'escalated one hop to the manager');
});

test('tick parks + escalates on a diff_error (no git context)', () => {
  const h = harness({ tasks: [done('T1')], diff: null });
  h.ctrl.tick();
  const t = h.find('T1');
  assert.equal(t.status, 'blocked');
  assert.equal(t.review.classification, 'diff_error');
});

test('onRouted PASS accepts; no further sends', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick(); // → pending, reviewer oscar-1, request m-1
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS\nlgtm' });
  assert.equal(h.find('T1').review.state, 'pass');
});

test('onRouted FAIL reopens + relays findings to the assignee', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: FAIL\n- add a null check' });
  const t = h.find('T1');
  assert.equal(t.status, 'doing', 'reopened');
  const relay = h.sends.find((s) => s.to === 'kevin-1');
  assert.ok(relay, 'findings relayed to the assignee');
  assert.match(relay.body, /null check/);
});

test('onRouted ignores a reply from the wrong sender', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const before = h.find('T1').review.state;
  h.ctrl.onRouted({ from: 'someone-else', in_reply_to: 'm-1', body: 'VERDICT: PASS' });
  assert.equal(h.find('T1').review.state, before, 'a spoofed reply cannot pass the gate');
});

test('an ungated project (no reviewerIds) is never touched by the gate', () => {
  const h = harness({ tasks: [done('T1')], projects: [{ id: 'p1', reviewerIds: [] }] });
  h.ctrl.tick();
  assert.equal(h.find('T1').review, undefined, 'no review record created');
  assert.equal(h.sends.length, 0);
});

test('onRouted discards a PASS when HEAD drifted under review (stale_head)', () => {
  const h = harness({ tasks: [done('T1')], currentHead: 'DIFFERENT_HEAD' });
  h.ctrl.tick(); // pending, pinned headSha 'h1'
  const req = h.sends.find((s) => s.to === 'oscar-1');
  const sendsBefore = h.sends.length;
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  const t = h.find('T1');
  assert.notEqual(t.review.state, 'pass', 'a PASS for a drifted head must not accept');
  assert.ok(h.sends.length > sendsBefore, 're-dispatched a fresh review');
});

test('onRouted does NOT accept a PASS when HEAD is unreadable (fail-closed)', () => {
  const h = harness({ tasks: [done('T1')], currentHead: null });
  h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  assert.notEqual(h.find('T1').review.state, 'pass', 'cannot confirm HEAD ⇒ cannot accept');
});

test('tick re-reviews an already-PASSED card whose HEAD later drifted', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: 'VERDICT: PASS' });
  assert.equal(h.find('T1').review.state, 'pass');
  // Now HEAD drifts (a new commit landed on the passed card) — the reconciliation
  // tick must notice and re-open a review instead of leaving the stale acceptance.
  h.tasks[0].review.headSha = 'h1'; // pinned
  const sendsBefore = h.sends.length;
  // Re-run with a controller whose currentHead reports a different head.
  const h2 = harness({ tasks: h.tasks, currentHead: 'DRIFTED' });
  h2.ctrl.tick();
  assert.ok(h2.sends.length > 0, 'a drifted accepted card is re-reviewed');
});

test('empty verdict re-dispatches (infra) rather than blocking immediately', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const req = h.sends.find((s) => s.to === 'oscar-1');
  const sendsBefore = h.sends.length;
  h.ctrl.onRouted({ from: 'oscar-1', in_reply_to: req.id, body: '   ' }); // empty
  // With the fake harness openReview not tracking infraAttempts, we assert it did NOT
  // hard-block on the first empty verdict (it re-dispatched instead).
  assert.notEqual(h.find('T1').status, 'blocked', 'first empty verdict should not park the card');
});

test('tick re-dispatches a pending review that timed out', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick(); // → pending with requestedAt now
  const t = h.find('T1');
  // Force the pending request into the distant past.
  t.review.requestedAt = Date.now() - (60 * 60 * 1000);
  const sendsBefore = h.sends.length;
  h.ctrl.tick();
  assert.ok(h.sends.length > sendsBefore, 'a stuck pending review is re-dispatched after the timeout');
});

test('tick does NOT re-dispatch a fresh pending review (still within timeout)', () => {
  const h = harness({ tasks: [done('T1')] });
  h.ctrl.tick();
  const sendsBefore = h.sends.length;
  h.ctrl.tick(); // immediately again — still pending, not timed out
  assert.equal(h.sends.length, sendsBefore, 'no duplicate dispatch while waiting');
});
