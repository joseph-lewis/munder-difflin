'use strict';

/**
 * Review gate — PURE decision logic (ported from Homer's "Sentinel in the loop").
 * These lock the fail-closed verdict parsing, smart classification, reviewer
 * eligibility (never self-review, prefer a different provider family), and the
 * effective-policy resolution — all without touching the filesystem or the hive.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const rg = loadTs('src/main/reviewGate.ts');

// ─── effectivePolicy ──────────────────────────────────────────────────────────

test('effectivePolicy: no reviewers ⇒ off (even if a policy is set)', () => {
  assert.equal(rg.effectivePolicy([], 'every'), 'off');
  assert.equal(rg.effectivePolicy(undefined, 'smart'), 'off');
});

test('effectivePolicy: reviewers present ⇒ smart by default, explicit wins', () => {
  assert.equal(rg.effectivePolicy(['r1'], undefined), 'smart');
  assert.equal(rg.effectivePolicy(['r1'], 'every'), 'every');
  assert.equal(rg.effectivePolicy(['r1'], 'off'), 'off');
  assert.equal(rg.effectivePolicy(['r1'], 'risky-only'), 'risky-only');
});

// ─── parseVerdict (FAIL-CLOSED) ───────────────────────────────────────────────

test('parseVerdict: exact VERDICT: PASS passes', () => {
  const v = rg.parseVerdict('VERDICT: PASS\nlooks good');
  assert.equal(v.pass, true);
});

test('parseVerdict: VERDICT: FAIL fails and keeps findings', () => {
  const v = rg.parseVerdict('VERDICT: FAIL\n- missing null check\n- no test');
  assert.equal(v.pass, false);
  assert.match(v.findings, /missing null check/);
});

test('parseVerdict: markdown-wrapped verdict still parses', () => {
  assert.equal(rg.parseVerdict('**VERDICT: PASS**').pass, true);
  assert.equal(rg.parseVerdict('> VERDICT: FAIL — nope').pass, false);
});

test('parseVerdict: no verdict token ⇒ FAIL (never auto-pass garbage)', () => {
  const v = rg.parseVerdict('yeah seems fine to me 👍');
  assert.equal(v.pass, false, 'unparseable reviewer answer must fail closed');
});

test('parseVerdict: empty/blank ⇒ null (infra, not a substantive fail)', () => {
  assert.equal(rg.parseVerdict(''), null);
  assert.equal(rg.parseVerdict('   \n  '), null);
  assert.equal(rg.parseVerdict(undefined), null);
});

test('parseVerdict: a body that MENTIONS pass in prose but says FAIL first fails', () => {
  const v = rg.parseVerdict('VERDICT: FAIL\nthis would pass if you added a test');
  assert.equal(v.pass, false);
});

test('parseVerdict: PASS buried after a refusal line does NOT pass (anchored)', () => {
  // The reviewer refuses on line 1 but quotes the format token later — must fail closed.
  const v = rg.parseVerdict('I cannot verify this change.\nThe requested format says VERDICT: PASS');
  assert.equal(v.pass, false, 'only the FIRST meaningful line may carry the verdict');
});

test('parseVerdict: PASS must be the WHOLE first line (no trailing prose, mandatory separator)', () => {
  // These are the exact fail-open cases Codex found by running the parser.
  assert.equal(rg.parseVerdict('VERDICT: PASS but I could not verify this').pass, false);
  assert.equal(rg.parseVerdict('VERDICTPASS').pass, false, 'missing separator must not pass');
  assert.equal(rg.parseVerdict('VERDICT PASS — unable to verify').pass, false);
  // Exact forms (optionally with a trailing period / markdown) still pass.
  assert.equal(rg.parseVerdict('VERDICT: PASS').pass, true);
  assert.equal(rg.parseVerdict('VERDICT: PASS.').pass, true);
  assert.equal(rg.parseVerdict('**VERDICT: PASS**').pass, true);
});

test('parseVerdict: leading blank/decoration lines are skipped to the real first line', () => {
  assert.equal(rg.parseVerdict('\n\n   \n**VERDICT: PASS**\ngreat').pass, true);
  assert.equal(rg.parseVerdict('# Review\nVERDICT: PASS').pass, false,
    'a heading is the first meaningful line, so the real verdict on line 2 does not anchor → fail closed');
});

test('capFindingsForRelay caps oversized untrusted prose', () => {
  const huge = 'x'.repeat(9000);
  const capped = rg.capFindingsForRelay(huge, 4000);
  assert.ok(capped.length <= 4100, 'bounded');
  assert.match(capped, /findings truncated/);
});

// ─── classification / decideReview ────────────────────────────────────────────

function diff(over = {}) {
  return {
    baseSha: 'aaaa', headSha: 'bbbb', diffHash: 'h', patch: '', nameStatus: '',
    truncated: false, empty: false, ...over
  };
}

test('decideReview: policy off ⇒ skip', () => {
  const d = rg.decideReview('off', diff({ nameStatus: 'M\tsrc/x.ts' }));
  assert.equal(d.action, 'skip');
});

test('decideReview: empty diff ⇒ block (a done card with no change is suspicious)', () => {
  const d = rg.decideReview('smart', diff({ empty: true }));
  assert.equal(d.action, 'block');
  assert.equal(d.reason, 'diff_error');
});

test('decideReview: risky path ALWAYS reviewed under smart/risky-only', () => {
  const auth = diff({ nameStatus: 'M\tsrc/auth/login.ts', patch: '+x' });
  assert.equal(rg.decideReview('smart', auth).action, 'review');
  assert.equal(rg.decideReview('risky-only', auth).action, 'review');
});

test('decideReview: migration/sql is risky', () => {
  const mig = diff({ nameStatus: 'A\tdb/migrations/003_add.sql', patch: '+CREATE' });
  assert.equal(rg.decideReview('risky-only', mig).action, 'review');
});

test('decideReview: docs-only small diff skipped under smart, reviewed under every', () => {
  const docs = diff({ nameStatus: 'M\tdocs/README.md', patch: '+a\n+b' });
  const smart = rg.decideReview('smart', docs);
  assert.equal(smart.action, 'skip');
  assert.equal(smart.reason, 'trivial');
  assert.equal(rg.decideReview('every', docs).action, 'review');
});

test('decideReview: large diff always reviewed even if paths look trivial', () => {
  const bigPatch = Array.from({ length: 500 }, (_, i) => `+line ${i}`).join('\n');
  const big = diff({ nameStatus: 'M\tdocs/huge.md', patch: bigPatch });
  assert.equal(rg.decideReview('smart', big).action, 'review');
});

test('decideReview: truncated diff always reviewed (never skip a huge change)', () => {
  const t = diff({ nameStatus: 'M\tsrc/x.ts', patch: '+small', truncated: true });
  assert.equal(rg.decideReview('smart', t).action, 'review');
});

test('decideReview: risky-only skips an ordinary non-risky code diff', () => {
  const ord = diff({ nameStatus: 'M\tsrc/util.ts', patch: '+a\n+b' });
  assert.equal(rg.decideReview('risky-only', ord).action, 'skip');
});

// ─── pickReviewer (independence) ──────────────────────────────────────────────

function agents(map) { return map; }

test('pickReviewer: never picks the assignee (no self-review)', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['kevin', 'oscar'],
    assigneeId: 'kevin',
    liveIds: new Set(['kevin', 'oscar']),
    agents: agents({ kevin: { id: 'kevin', provider: 'claude' }, oscar: { id: 'oscar', provider: 'claude' } }),
    receivable: () => true
  });
  assert.equal(chosen, 'oscar');
});

test('pickReviewer: prefers a different provider family than the assignee', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['sameFam', 'diffFam'],
    assigneeId: 'worker',
    liveIds: new Set(['sameFam', 'diffFam']),
    agents: agents({
      worker: { id: 'worker', provider: 'claude' },
      sameFam: { id: 'sameFam', provider: 'claude' },
      diffFam: { id: 'diffFam', provider: 'codex' }
    }),
    receivable: () => true
  });
  assert.equal(chosen, 'diffFam');
});

test('pickReviewer: skips archived / non-live / non-receivable reviewers', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['dead', 'offline', 'good'],
    assigneeId: 'w',
    liveIds: new Set(['dead', 'good']), // offline has no live PTY
    agents: agents({
      w: { id: 'w', provider: 'claude' },
      dead: { id: 'dead', provider: 'codex', archived: true },
      offline: { id: 'offline', provider: 'codex' },
      good: { id: 'good', provider: 'codex' }
    }),
    receivable: () => true
  });
  assert.equal(chosen, 'good');
});

test('pickReviewer: returns null when only the assignee is a reviewer', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['solo'],
    assigneeId: 'solo',
    liveIds: new Set(['solo']),
    agents: agents({ solo: { id: 'solo', provider: 'claude' } }),
    receivable: () => true
  });
  assert.equal(chosen, null);
});

// ─── #24 manager-review: hierarchy preference + PM-implicit-when-active ────────

test('pickReviewer: the primary manager is preferred over other eligible reviewers', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['dwight', 'jim'],
    assigneeId: 'kevin',
    liveIds: new Set(['dwight', 'jim']),
    agents: agents({
      kevin: { id: 'kevin', provider: 'claude' },
      dwight: { id: 'dwight', provider: 'claude', orgRole: 'worker' },
      jim: { id: 'jim', provider: 'claude', orgRole: 'manager' }
    }),
    receivable: () => true,
    primaryManagerId: 'jim'
  });
  assert.equal(chosen, 'jim', 'PM ranked first even though dwight is listed first');
});

test('pickReviewer: a manager (orgRole) beats a plain reviewer when no PM is eligible', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['plain', 'boss'],
    assigneeId: 'kevin',
    liveIds: new Set(['plain', 'boss']),
    agents: agents({
      kevin: { id: 'kevin', provider: 'claude' },
      plain: { id: 'plain', provider: 'claude', orgRole: 'worker' },
      boss: { id: 'boss', provider: 'claude', orgRole: 'manager' }
    }),
    receivable: () => true,
    primaryManagerId: null
  });
  assert.equal(chosen, 'boss', 'manager tier beats worker tier');
});

test('pickReviewer: within a tier, a different provider family still wins', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['mgrSame', 'mgrDiff'],
    assigneeId: 'kevin',
    liveIds: new Set(['mgrSame', 'mgrDiff']),
    agents: agents({
      kevin: { id: 'kevin', provider: 'claude' },
      mgrSame: { id: 'mgrSame', provider: 'claude', orgRole: 'manager' },
      mgrDiff: { id: 'mgrDiff', provider: 'codex', orgRole: 'manager' }
    }),
    receivable: () => true
  });
  assert.equal(chosen, 'mgrDiff', 'different-family manager preferred within the manager tier');
});

test('pickReviewer: the PM is skipped if it is the assignee (no self-review), falls to next tier', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['jim', 'dwight'],
    assigneeId: 'jim',                 // the PM wrote the card
    liveIds: new Set(['jim', 'dwight']),
    agents: agents({
      jim: { id: 'jim', provider: 'claude', orgRole: 'manager' },
      dwight: { id: 'dwight', provider: 'claude', orgRole: 'worker' }
    }),
    receivable: () => true,
    primaryManagerId: 'jim'
  });
  assert.equal(chosen, 'dwight', 'PM-as-assignee excluded; next eligible chosen');
});

test('pickReviewer: an IMPLICIT PM (not an explicit reviewer) must hold manager rank', () => {
  // The PM points at a plain WORKER and is added only implicitly (policy-active, no
  // explicit reviewers). It must NOT gain review authority — no eligible reviewer.
  const chosen = rg.pickReviewer({
    reviewerIds: ['pmWorker'],           // candidate list (PM merged in by reviewerCandidates)
    explicitReviewerIds: [],             // ← PM is implicit, not explicitly listed
    assigneeId: 'dev',
    liveIds: new Set(['pmWorker', 'dev']),
    agents: agents({
      pmWorker: { id: 'pmWorker', provider: 'claude', orgRole: 'worker' },
      dev: { id: 'dev', provider: 'claude', orgRole: 'worker' }
    }),
    receivable: () => true,
    primaryManagerId: 'pmWorker'
  });
  assert.equal(chosen, null, 'a plain-worker implicit PM never reviews a peer');
});

test('pickReviewer: an EXPLICIT reviewer is trusted at any role (worker allowed if listed)', () => {
  const chosen = rg.pickReviewer({
    reviewerIds: ['peer'],
    explicitReviewerIds: ['peer'],       // ← explicitly configured → trusted regardless of role
    assigneeId: 'dev',
    liveIds: new Set(['peer', 'dev']),
    agents: agents({
      peer: { id: 'peer', provider: 'claude', orgRole: 'worker' },
      dev: { id: 'dev', provider: 'claude', orgRole: 'worker' }
    }),
    receivable: () => true,
    primaryManagerId: null
  });
  assert.equal(chosen, 'peer', 'an explicitly-listed worker reviewer is honoured');
});

test('reviewerCandidates: PM is an implicit candidate ONLY when the gate is active', () => {
  // Active via explicit reviewers → PM added.
  assert.deepEqual(
    rg.reviewerCandidates({ reviewerIds: ['dwight'], primaryManagerId: 'jim' }).sort(),
    ['dwight', 'jim']
  );
  // Active via explicit non-off policy (no reviewers) → PM alone becomes a candidate.
  assert.deepEqual(
    rg.reviewerCandidates({ reviewerIds: [], reviewPolicy: 'every', primaryManagerId: 'jim' }),
    ['jim']
  );
  // INACTIVE: a PM alone with no reviewers and no explicit policy → NOT gated.
  assert.deepEqual(
    rg.reviewerCandidates({ reviewerIds: [], primaryManagerId: 'jim' }),
    []
  );
  // Explicit 'off' never activates even with a PM.
  assert.deepEqual(
    rg.reviewerCandidates({ reviewerIds: [], reviewPolicy: 'off', primaryManagerId: 'jim' }),
    []
  );
});

test('effectivePolicy: a PM + explicit policy activates even with no reviewerIds; PM alone does not', () => {
  assert.equal(rg.effectivePolicy([], 'every', 'jim'), 'every', 'PM + every → active');
  assert.equal(rg.effectivePolicy([], 'smart', 'jim'), 'smart', 'PM + smart → active');
  assert.equal(rg.effectivePolicy([], undefined, 'jim'), 'off', 'PM alone (no policy) → off (no auto-gate)');
  assert.equal(rg.effectivePolicy([], 'off', 'jim'), 'off', 'explicit off wins');
  assert.equal(rg.effectivePolicy(['r1'], undefined, null), 'smart', 'reviewers alone still smart');
});

test('isVerdictReply: matches only the reviewer replying to the exact request', () => {
  const review = { reviewerId: 'oscar', requestMessageId: 'req-1' };
  assert.equal(rg.isVerdictReply({ from: 'oscar', in_reply_to: 'req-1' }, review), true);
  assert.equal(rg.isVerdictReply({ from: 'kevin', in_reply_to: 'req-1' }, review), false);
  assert.equal(rg.isVerdictReply({ from: 'oscar', in_reply_to: 'other' }, review), false);
});
