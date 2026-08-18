'use strict';

/**
 * Review gate — HIVE state machine + acceptance predicate.
 *
 * Locks the transactional review mutators (openReview / markReviewPending /
 * recordReviewVerdict / markReviewSkipped / blockReviewInfra) and, crucially,
 * isAcceptedDone(): a card that is status:'done' but has a pending/failed review is
 * NOT an accepted completion. Back-compat: a card with no review record is accepted
 * on status alone (legacy / ungated projects).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager, isAcceptedDone } = loadTs('src/main/hive.ts');

function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'md-review-')); }

async function floor(t) {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'kevin-1', name: 'Kevin', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['p1'] });
  await hive.ensureAgent({ id: 'oscar-1', name: 'Oscar', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['p1'] });
  return { home, hive };
}

function doneCard(id, over = {}) {
  return {
    id, title: `task ${id}`, status: 'done', dependsOn: [], priority: 1,
    createdAt: new Date().toISOString(), projectId: 'p1', assignee: 'kevin-1', ...over
  };
}

// ─── isAcceptedDone ───────────────────────────────────────────────────────────

test('isAcceptedDone: legacy card (no review) accepted on status:done', () => {
  assert.equal(isAcceptedDone({ status: 'done' }), true);
  assert.equal(isAcceptedDone({ status: 'doing' }), false);
});

test('isAcceptedDone: gated card is NOT accepted until pass/skipped', () => {
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'awaiting' } }), false);
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'pending' } }), false);
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'fail' } }), false);
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'blocked' } }), false);
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'pass' } }), true);
  assert.equal(isAcceptedDone({ status: 'done', review: { required: true, state: 'skipped' } }), true);
});

// ─── state machine ────────────────────────────────────────────────────────────

test('openReview stamps awaiting + mints an attemptId; not yet accepted', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const r = hive.openReview('T1', { baseSha: 'b', headSha: 'h1', diffHash: 'd1' });
  assert.equal(r.ok, true);
  assert.ok(r.attemptId, 'an attemptId is minted');
  const card = hive.tasks().tasks[0];
  assert.equal(card.review.state, 'awaiting');
  assert.equal(isAcceptedDone(card), false, 'awaiting review is not accepted');
});

test('markReviewPending binds reviewer + request id (only from awaiting)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  assert.equal(hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1').ok, true);
  const card = hive.tasks().tasks[0];
  assert.equal(card.review.state, 'pending');
  assert.equal(card.review.reviewerId, 'oscar-1');
  assert.equal(card.review.requestMessageId, 'req-1');
  // A second pending with a wrong attempt is refused.
  assert.equal(hive.markReviewPending('T1', 'bogus', 'oscar-1', 'req-2').ok, false);
});

test('PASS verdict accepts the card', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  const res = hive.recordReviewVerdict('T1', {
    attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: true, verdict: 'VERDICT: PASS'
  }, { maxRounds: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.disposition, 'pass');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'done');
  assert.equal(isAcceptedDone(card), true);
});

test('FAIL within budget reopens to doing (same assignee) — not accepted', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  const res = hive.recordReviewVerdict('T1', {
    attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: false, verdict: 'VERDICT: FAIL', findings: 'add a test'
  }, { maxRounds: 1 });
  assert.equal(res.disposition, 'reopened');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'doing', 'reopened for the worker');
  assert.equal(card.assignee, 'kevin-1', 'same assignee keeps it');
  assert.equal(card.review.state, 'fail');
  assert.equal(card.review.fixRounds, 1);
  assert.match(card.review.findings, /add a test/);
});

test('FAIL beyond budget parks blocked (never silently accepted)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  // Round 1 fail → reopen.
  let { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  hive.recordReviewVerdict('T1', { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: false, findings: 'x' }, { maxRounds: 1 });
  // Worker "redone" → back to done → re-open on same head keeps fixRounds.
  hive.patchTask('T1', { status: 'done' });
  const re = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', re.attemptId, 'oscar-1', 'req-2');
  const res = hive.recordReviewVerdict('T1', { attemptId: re.attemptId, requestMessageId: 'req-2', reviewerId: 'oscar-1', pass: false, findings: 'still broken' }, { maxRounds: 1 });
  assert.equal(res.disposition, 'blocked');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'blocked');
  assert.equal(card.review.state, 'blocked');
  assert.equal(card.review.classification, 'budget_exhausted');
  assert.equal(isAcceptedDone(card), false);
});

test('a stale reviewer reply (wrong attempt/request) is rejected', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  // Wrong requestMessageId → stale.
  const stale = hive.recordReviewVerdict('T1', { attemptId, requestMessageId: 'OLD', reviewerId: 'oscar-1', pass: true }, { maxRounds: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale');
  // The card is still pending (not accepted).
  assert.equal(hive.tasks().tasks[0].review.state, 'pending');
});

test('recordReviewVerdict refuses when not pending', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const r = hive.recordReviewVerdict('T1', { pass: true }, { maxRounds: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing'); // no review record at all
});

test('markReviewSkipped durably accepts a trivial diff', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  hive.markReviewSkipped('T1', { headSha: 'h1', diffHash: 'd1' }, 'trivial');
  const card = hive.tasks().tasks[0];
  assert.equal(card.review.state, 'skipped');
  assert.equal(card.review.classification, 'trivial');
  assert.equal(isAcceptedDone(card), true);
});

test('blockReviewInfra parks blocked without consuming a fix round', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  hive.blockReviewInfra('T1', 'reviewer_unavailable');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'blocked');
  assert.equal(card.review.state, 'blocked');
  assert.equal(card.review.classification, 'reviewer_unavailable');
  assert.equal(card.review.fixRounds ?? 0, 0, 'infra block does not burn a fix round');
  assert.equal(card.review.infraAttempts, 1);
});

test('openReview is idempotent for the same passed head', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  hive.recordReviewVerdict('T1', { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: true }, { maxRounds: 1 });
  // Re-open on the SAME head that already passed ⇒ no-op, keeps pass.
  const again = hive.openReview('T1', { headSha: 'h1' });
  assert.equal(again.ok, true);
  assert.equal(hive.tasks().tasks[0].review.state, 'pass', 'a passed head is not re-reviewed');
});

test('fixRounds are CUMULATIVE across a repair commit (new HEAD does not reset budget)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  // Round 1: review on head h1 → FAIL → reopen (fixRounds=1).
  const a1 = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', a1.attemptId, 'oscar-1', 'req-1');
  hive.recordReviewVerdict('T1', { attemptId: a1.attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: false, findings: 'x' }, { maxRounds: 1 });
  assert.equal(hive.tasks().tasks[0].review.fixRounds, 1);
  // Worker makes a REPAIR COMMIT → NEW head h2 → back to done → re-review.
  hive.patchTask('T1', { status: 'done' });
  const a2 = hive.openReview('T1', { headSha: 'h2' }); // different head!
  assert.equal(hive.tasks().tasks[0].review.fixRounds, 1, 'the repair did not reset the budget');
  hive.markReviewPending('T1', a2.attemptId, 'oscar-1', 'req-2');
  const res = hive.recordReviewVerdict('T1', { attemptId: a2.attemptId, requestMessageId: 'req-2', reviewerId: 'oscar-1', pass: false, findings: 'still bad' }, { maxRounds: 1 });
  assert.equal(res.disposition, 'blocked', 'second failure exhausts the budget despite the new head');
});

test('a NEW head after a pass mints a fresh attempt (re-review)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const first = hive.openReview('T1', { headSha: 'h1' });
  hive.markReviewPending('T1', first.attemptId, 'oscar-1', 'req-1');
  hive.recordReviewVerdict('T1', { attemptId: first.attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', pass: true }, { maxRounds: 1 });
  const second = hive.openReview('T1', { headSha: 'h2' });
  assert.notEqual(second.attemptId, first.attemptId, 'new work ⇒ new attempt');
  assert.equal(hive.tasks().tasks[0].review.state, 'awaiting');
  assert.equal(isAcceptedDone(hive.tasks().tasks[0]), false, 'a changed head needs a fresh pass');
});

// ─── recordVerificationResult (the deterministic bookend) ──────────────────────

/** Drive a card to state:'awaiting' with a pinned head so verification can record. */
function toAwaiting(hive, id = 'T1', head = 'h1') {
  hive.writeTasks([doneCard(id)]);
  const { attemptId } = hive.openReview(id, { headSha: head });
  return attemptId;
}

test('recordVerificationResult: pass keeps awaiting + caches the green result', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toAwaiting(hive);
  const res = hive.recordVerificationResult('T1', attemptId, {
    outcome: 'tests-green+clean', reason: 'verified', disposition: 'pass', headSha: 'h1', commandHash: 'cmd'
  }, { maxRounds: 1 });
  assert.equal(res.disposition, 'verified');
  const card = hive.tasks().tasks[0];
  assert.equal(card.review.state, 'awaiting', 'reviewer stage still proceeds');
  assert.equal(card.review.verification.outcome, 'tests-green+clean');
  assert.equal(card.review.verification.commandHash, 'cmd');
});

test('recordVerificationResult: work-defect reopens within budget (fix round burned)', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toAwaiting(hive);
  const res = hive.recordVerificationResult('T1', attemptId, {
    outcome: 'tests-fail', reason: 'verify_exit_1', disposition: 'work-defect', headSha: 'h1'
  }, { maxRounds: 1 });
  assert.equal(res.disposition, 'reopened');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'doing');
  assert.equal(card.review.fixRounds, 1);
});

test('recordVerificationResult: infra parks blocked, no fix round burned', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toAwaiting(hive);
  const res = hive.recordVerificationResult('T1', attemptId, {
    outcome: 'infra-error', reason: 'verify_timeout', disposition: 'infra', headSha: 'h1'
  }, { maxRounds: 1 });
  assert.equal(res.disposition, 'blocked-infra');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'blocked');
  assert.equal(card.review.fixRounds ?? 0, 0, 'infra never burns a fix round');
  assert.equal(card.review.infraAttempts, 1);
});

test('recordVerificationResult: a stale attempt is dropped', async (t) => {
  const { hive } = await floor(t);
  toAwaiting(hive);
  const res = hive.recordVerificationResult('T1', 'WRONG-ATTEMPT', {
    outcome: 'tests-green+clean', reason: 'verified', disposition: 'pass', headSha: 'h1'
  }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stale');
});

// ─── finalizeVerifiedPass (reviewer-PASS acceptance re-check, review P1) ────────

/** Drive to a PENDING reviewer with a cached green verification for head h1/cmdX. */
function toPendingWithGreen(hive, { head = 'h1', cmd = 'cmdX' } = {}) {
  hive.writeTasks([doneCard('T1')]);
  const { attemptId } = hive.openReview('T1', { headSha: head });
  hive.recordVerificationResult('T1', attemptId, {
    outcome: 'tests-green+clean', reason: 'verified', disposition: 'pass', headSha: head, commandHash: cmd
  }, { maxRounds: 1 });
  hive.markReviewPending('T1', attemptId, 'oscar-1', 'req-1');
  return attemptId;
}

test('finalizeVerifiedPass: clean re-check accepts the reviewer PASS', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive);
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'cmdX' },
    { kind: 'clean', headSha: 'h1' }, { maxRounds: 1 });
  assert.equal(res.disposition, 'pass');
  assert.equal(isAcceptedDone(hive.tasks().tasks[0]), true);
});

test('finalizeVerifiedPass: a DIRTY re-check reopens (does not accept) + keeps green cache', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive);
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'cmdX' },
    { kind: 'dirty', headSha: 'h1', reason: 'dirty_after_verify' }, { maxRounds: 1 });
  assert.equal(res.disposition, 'reopened');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'doing');
  assert.equal(card.review.classification, 'dirty-worktree');
  assert.equal(card.review.verification.outcome, 'tests-green+clean', 'original green suite result preserved');
  assert.equal(card.review.verification.acceptanceCheck.outcome, 'dirty', 'the later dirt is recorded separately');
});

test('finalizeVerifiedPass: an INFRA re-check parks blocked-infra, no fix round', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive);
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'cmdX' },
    { kind: 'infra', reason: 'status_unreadable' }, { maxRounds: 1 });
  assert.equal(res.disposition, 'blocked-infra');
  const card = hive.tasks().tasks[0];
  assert.equal(card.status, 'blocked');
  assert.equal(card.review.classification, 'verify_recheck_infra');
  assert.equal(card.review.fixRounds ?? 0, 0);
});

test('finalizeVerifiedPass: refuses when the green verification is for a different command', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive, { cmd: 'OLD-CMD' });
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'NEW-CMD' },
    { kind: 'clean', headSha: 'h1' }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'no-green-verification', 'a changed command invalidates the cached green');
});

test('finalizeVerifiedPass: refuses a stale request (wrong requestMessageId)', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive);
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'OLD', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'cmdX' },
    { kind: 'clean', headSha: 'h1' }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stale');
});

test('finalizeVerifiedPass: refuses when a HEAD drift is observed during the probe', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toPendingWithGreen(hive);
  const res = hive.finalizeVerifiedPass('T1',
    { attemptId, requestMessageId: 'req-1', reviewerId: 'oscar-1', expectedHead: 'h1', expectedCommandHash: 'cmdX' },
    { kind: 'clean', headSha: 'DRIFTED' }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stale');
});

test('finalizeVerifiedPass: refuses when there is no review record (missing)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([doneCard('T1')]);
  const res = hive.finalizeVerifiedPass('T1', { attemptId: 'x' }, { kind: 'clean' }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'missing');
});

test('finalizeVerifiedPass: refuses when the review exists but is not pending (awaiting)', async (t) => {
  const { hive } = await floor(t);
  const attemptId = toAwaiting(hive); // opens review in 'awaiting', never marked pending
  const res = hive.finalizeVerifiedPass('T1', { attemptId }, { kind: 'clean', headSha: 'h1' }, { maxRounds: 1 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not-pending');
});
