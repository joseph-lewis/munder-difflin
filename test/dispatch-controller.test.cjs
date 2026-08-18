'use strict';

/**
 * DispatchController (#23) — the autonomous work-pull controller for idle workers.
 * Ships OFF; 'observe' computes matches with ZERO ledger mutation; 'on' claims →
 * delivers → rolls back on failure. Every guard here mirrors the Codex-reviewed
 * safety envelope: foreign-write stand-down, God-authored-only cards, project
 * opt-in, dependsOn acceptance, idle+live+clean-worktree workers, rev-checked
 * claims, exact-claim rollback, and never overwriting `source`.
 *
 * Pure-DI: the controller imports nothing from hive/fs, so we drive it with a fake
 * in-memory ledger + fake availability/liveness and assert on the audit stream.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { DispatchController } = loadTs('src/main/dispatchController.ts');
const { AvailabilityTracker } = loadTs('src/main/availability.ts');

// ── A fake harness: ledger + agents + knobs, plus a spying deps object ──────────

function makeHarness(over = {}) {
  const state = {
    tasks: over.tasks ? over.tasks.map((t) => ({ ...t })) : [],
    projects: over.projects ?? [{ id: 'p1', dispatchPolicy: 'pull-when-idle' }],
    agents: over.agents ?? {},
    live: new Set(over.live ?? []),
    available: new Set(over.available ?? []),
    inbox: over.inbox ?? {},            // agentId -> backlog count
    controlBlocked: new Set(over.controlBlocked ?? []),
    worktree: over.worktree ?? {},      // agentId -> boolean|null
    foreign: over.foreign ?? false,
    mode: over.mode ?? 'on',
    deliverOk: over.deliverOk ?? true,  // whether deliver returns a msgId
    reap: over.reap ?? []
  };
  const audit = [];
  const calls = { claim: [], release: [], deliver: [], renew: [], reap: 0 };
  const order = []; // global call order across reap/renew for ordering assertions

  const bump = (c) => ({ ...c, rev: (c.rev ?? 0) + 1 });
  const findIdx = (id) => state.tasks.findIndex((t) => t.id === id);

  const deps = {
    mode: () => state.mode,
    readTasks: () => {
      if (over.readThrows) throw new Error('corrupt ledger');
      const snap = state.tasks.map((t) => ({ ...t }));
      // Simulate a concurrent writer bumping revs AFTER the tick's read but before
      // the claim (the real stale-rev race). The snapshot the controller reasons
      // over keeps the OLD rev; the ledger the claim hits has moved on.
      if (over.driftAfterRead) { for (const c of state.tasks) c.rev = (c.rev ?? 0) + 100; }
      return snap;
    },
    readProjects: () => state.projects,
    readAgents: () => state.agents,
    liveIds: () => state.live,
    foreignLedgerWrite: () => state.foreign,
    isAvailable: (id) => state.available.has(id),
    inboxBacklog: (id) => state.inbox[id] ?? 0,
    isControlBlocked: (id) => state.controlBlocked.has(id),
    worktreeReadyFor: (id) => (id in state.worktree ? state.worktree[id] : null),
    isDepSatisfied: (depId, tasks) => {
      const d = tasks.find((t) => t.id === depId);
      return !!d && d.status === 'done';   // simple "accepted" stand-in for the fake
    },
    claimTask: (taskId, agentId, opts) => {
      calls.claim.push({ taskId, agentId, opts });
      const i = findIdx(taskId);
      if (i < 0) return { ok: false, reason: 'missing' };
      const cur = state.tasks[i];
      const rev = cur.rev ?? 0;
      if (opts.expectRev !== rev) return { ok: false, reason: 'stale-rev', currentRev: rev };
      if (cur.assignee && cur.assignee !== agentId) return { ok: false, reason: 'not-claimable' };
      const next = bump({ ...cur, status: 'doing', assignee: agentId, lease: { agentId, at: 0, until: Date.now() + 900000 } });
      state.tasks[i] = next;
      return { ok: true, task: next };
    },
    releaseClaim: (taskId, agentId, opts) => {
      calls.release.push({ taskId, agentId, opts });
      const i = findIdx(taskId);
      if (i < 0) return { ok: false, reason: 'missing' };
      const cur = state.tasks[i];
      const ours = cur.status === 'doing' && cur.assignee === agentId && (cur.rev ?? 0) === opts.expectRev;
      if (!ours) return { ok: false, reason: 'drifted' };
      state.tasks[i] = bump({ ...cur, status: 'todo', assignee: undefined, lease: null });
      return { ok: true };
    },
    deliver: (workerId, task) => {
      calls.deliver.push({ workerId, taskId: task.id });
      return state.deliverOk ? `msg_${task.id}` : null;
    },
    renewLease: (taskId, agentId) => { calls.renew.push({ taskId, agentId }); order.push('renew'); return { ok: true }; },
    reapExpiredLeases: () => {
      calls.reap++; order.push('reap');
      // Optionally mutate the ledger so a reaped card is visibly reset for the renewer.
      if (over.reapMutates) {
        for (const id of state.reap) {
          const i = findIdx(id);
          if (i >= 0) state.tasks[i] = { ...state.tasks[i], status: 'todo', assignee: undefined, lease: null, rev: (state.tasks[i].rev ?? 0) + 1 };
        }
      }
      return state.reap;
    },
    audit: (e) => audit.push(e),
    log: () => {}
  };

  return { state, audit, calls, order, controller: new DispatchController(deps) };
}

function worker(id, over = {}) {
  return { id, provider: 'claude', orgRole: 'worker', projects: ['p1'], ...over };
}
function card(id, over = {}) {
  return { id, title: `t ${id}`, status: 'todo', projectId: 'p1', priority: 1, createdAt: '2020-01-01', rev: 0, source: { kind: 'god' }, dependsOn: [], ...over };
}

// ── Mode gating ────────────────────────────────────────────────────────────────

test('mode off: fully inert — no ledger read, no claim, no audit', (t) => {
  const h = makeHarness({ mode: 'off', tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0);
  assert.equal(h.audit.length, 0);
});

test('foreign-write latched: stand down (audit only, no mutation)', (t) => {
  const h = makeHarness({ mode: 'on', foreign: true, tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0);
  assert.equal(h.calls.reap, 0);
  assert.equal(h.audit.filter((e) => e.kind === 'stand-down' && e.reason === 'foreign-write').length, 1);
});

test('corrupt ledger read throws: stand down (ledger-error), never crash', (t) => {
  const h = makeHarness({ mode: 'on', readThrows: true, agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.audit.filter((e) => e.kind === 'stand-down' && e.reason === 'ledger-error').length, 1);
});

// ── Observe mode: matches but NEVER mutates ──────────────────────────────────────

test('observe: emits a match but performs NO claim/deliver/renew/reap', (t) => {
  const h = makeHarness({ mode: 'observe', tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0, 'no claim in observe');
  assert.equal(h.calls.deliver.length, 0, 'no deliver in observe');
  assert.equal(h.calls.renew.length, 0, 'no renew in observe');
  assert.equal(h.calls.reap, 0, 'no reap in observe');
  const matches = h.audit.filter((e) => e.kind === 'match');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].taskId, 'T1');
  assert.equal(matches[0].workerId, 'w1');
});

test('observe: a repeated match is de-duped across ticks', (t) => {
  const h = makeHarness({ mode: 'observe', tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  h.controller.tick();
  assert.equal(h.audit.filter((e) => e.kind === 'match').length, 1, 'same match logged once');
});

// ── Card eligibility ─────────────────────────────────────────────────────────────

test('only GOD-authored cards are pulled (meeting/webhook/github/human excluded)', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [
      card('G', { source: { kind: 'god' } }),
      card('M', { source: { kind: 'meeting' } }),
      card('W', { source: { kind: 'webhook' } }),
      card('H', { source: { kind: 'human' } }),
      card('N', { source: undefined })
    ],
    agents: { w1: worker('w1'), w2: worker('w2'), w3: worker('w3'), w4: worker('w4'), w5: worker('w5') },
    live: ['w1', 'w2', 'w3', 'w4', 'w5'], available: ['w1', 'w2', 'w3', 'w4', 'w5']
  });
  h.controller.tick();
  const dispatched = h.audit.filter((e) => e.kind === 'dispatched').map((e) => e.taskId);
  assert.deepEqual(dispatched, ['G'], 'only the god-authored card dispatched');
});

test('project must opt in (assigned-only never pulls)', (t) => {
  const h = makeHarness({
    mode: 'on',
    projects: [{ id: 'p1', dispatchPolicy: 'assigned-only' }],
    tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0);
});

test("'auto' policy pulls too", (t) => {
  const h = makeHarness({
    mode: 'on',
    projects: [{ id: 'p1', dispatchPolicy: 'auto' }],
    tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.audit.filter((e) => e.kind === 'dispatched').length, 1);
});

test('dependsOn: a card with an unfinished dep is NOT dispatched; done dep unblocks it', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [card('DEP', { status: 'todo' }), card('T1', { dependsOn: ['DEP'] })],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  // DEP itself is dispatchable (no deps); T1 blocked on DEP. Only DEP goes out.
  let dispatched = h.audit.filter((e) => e.kind === 'dispatched').map((e) => e.taskId);
  assert.deepEqual(dispatched, ['DEP']);
  // Mark DEP done; now T1 is eligible.
  const h2 = makeHarness({
    mode: 'on',
    tasks: [card('DEP', { status: 'done' }), card('T1', { dependsOn: ['DEP'] })],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h2.controller.tick();
  dispatched = h2.audit.filter((e) => e.kind === 'dispatched').map((e) => e.taskId);
  assert.deepEqual(dispatched, ['T1']);
});

test('dependsOn: a self-dependency blocks the card', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [card('T1', { dependsOn: ['T1'] })],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0);
});

test('an already-assigned card is not pulled', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [card('T1', { assignee: 'someoneElse' })],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0);
});

// ── Worker eligibility ───────────────────────────────────────────────────────────

test('worker must be live + available + drained inbox + not control-blocked + a plain worker', (t) => {
  const base = () => card('T1');
  // not live
  let h = makeHarness({ mode: 'on', tasks: [base()], agents: { w1: worker('w1') }, live: [], available: ['w1'] });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'not live → skip');
  // not available (busy)
  h = makeHarness({ mode: 'on', tasks: [base()], agents: { w1: worker('w1') }, live: ['w1'], available: [] });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'busy → skip');
  // inbox backlog
  h = makeHarness({ mode: 'on', tasks: [base()], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'], inbox: { w1: 2 } });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'inbox backlog → skip');
  // control-blocked
  h = makeHarness({ mode: 'on', tasks: [base()], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'], controlBlocked: ['w1'] });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'paused/awaiting-approval → skip');
  // a manager/orchestrator/assistant/archived is never a puller
  for (const bad of [{ orgRole: 'manager' }, { orgRole: 'orchestrator' }, { isGod: true }, { isAssistant: true }, { archived: true }]) {
    h = makeHarness({ mode: 'on', tasks: [base()], agents: { w1: worker('w1', bad) }, live: ['w1'], available: ['w1'] });
    h.controller.tick(); assert.equal(h.calls.claim.length, 0, `${JSON.stringify(bad)} → not a puller`);
  }
});

test('worktree: a dirty/unmerged worktree blocks the worker (false); n/a (null) is fine', (t) => {
  // false ⇒ dirty/unmerged ⇒ skip
  let h = makeHarness({ mode: 'on', tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'], worktree: { w1: false } });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'dirty worktree → skip');
  // true ⇒ clean ⇒ dispatch
  h = makeHarness({ mode: 'on', tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'], worktree: { w1: true } });
  h.controller.tick(); assert.equal(h.audit.filter((e) => e.kind === 'dispatched').length, 1, 'clean worktree → dispatch');
});

test('project scope: a worker only pulls its own projects unless canWorkAnyProject', (t) => {
  // w1 belongs to p2 only → cannot take a p1 card
  let h = makeHarness({
    mode: 'on', tasks: [card('T1')],
    agents: { w1: worker('w1', { projects: ['p2'] }) }, live: ['w1'], available: ['w1']
  });
  h.controller.tick(); assert.equal(h.calls.claim.length, 0, 'out-of-project worker → skip');
  // floater can take it
  h = makeHarness({
    mode: 'on', tasks: [card('T1')],
    agents: { w1: worker('w1', { projects: [], canWorkAnyProject: true }) }, live: ['w1'], available: ['w1']
  });
  h.controller.tick(); assert.equal(h.audit.filter((e) => e.kind === 'dispatched').length, 1, 'floater → dispatch');
});

test('specialist is matched before a floater (least-flexible first)', (t) => {
  const h = makeHarness({
    mode: 'on', tasks: [card('T1')],
    agents: {
      floater: worker('floater', { projects: [], canWorkAnyProject: true }),
      spec: worker('spec', { projects: ['p1'] })
    },
    live: ['floater', 'spec'], available: ['floater', 'spec']
  });
  h.controller.tick();
  const d = h.audit.find((e) => e.kind === 'dispatched');
  assert.equal(d.workerId, 'spec', 'the p1 specialist took the p1 card, not the floater');
});

// ── Claim / deliver / rollback (on) ─────────────────────────────────────────────

test('on: CAS-claim with the read rev, then deliver — one card per worker', (t) => {
  const h = makeHarness({ mode: 'on', tasks: [card('T1', { rev: 3 })], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 1);
  assert.equal(h.calls.claim[0].opts.expectRev, 3, 'claims with the rev it read');
  assert.equal(h.calls.deliver.length, 1);
  assert.equal(h.audit.filter((e) => e.kind === 'dispatched').length, 1);
});

test('on: a stale claim (rev drifted between read and claim) is skipped, not retried destructively', (t) => {
  const h = makeHarness({ mode: 'on', driftAfterRead: true, tasks: [card('T1', { rev: 0 })], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.audit.filter((e) => e.kind === 'rejected' && e.reason === 'stale-rev').length, 1);
  assert.equal(h.calls.deliver.length, 0, 'no delivery on a failed claim');
});

test('on: delivery failure rolls back the EXACT claim', (t) => {
  const h = makeHarness({ mode: 'on', deliverOk: false, tasks: [card('T1', { rev: 0 })], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 1);
  assert.equal(h.calls.release.length, 1, 'a failed delivery rolls back');
  assert.equal(h.calls.release[0].opts.expectRev, 1, 'rolls back the claimed rev (0+1)');
  // The card is back to todo/unassigned.
  assert.equal(h.state.tasks[0].status, 'todo');
  assert.equal(h.state.tasks[0].assignee, undefined);
  assert.equal(h.audit.filter((e) => e.kind === 'rollback').length, 1);
});

// ── Lease maintenance (on) ──────────────────────────────────────────────────────

test('on: a near-expiry lease held by a live lessee is renewed; a far one is not', (t) => {
  const soon = Date.now() + 60_000;        // within the 5-min renew window
  const later = Date.now() + 30 * 60_000;  // outside it
  const h = makeHarness({
    mode: 'on',
    tasks: [
      { id: 'A', title: 'a', status: 'doing', projectId: 'p1', rev: 1, lease: { agentId: 'w1', at: 0, until: soon } },
      { id: 'B', title: 'b', status: 'doing', projectId: 'p1', rev: 1, lease: { agentId: 'w1', at: 0, until: later } }
    ],
    agents: { w1: worker('w1') }, live: ['w1'], available: []
  });
  h.controller.tick();
  const renewed = h.calls.renew.map((r) => r.taskId);
  assert.deepEqual(renewed, ['A'], 'only the near-expiry lease is renewed');
});

test('on: reaper runs (once) and audits reset ids', (t) => {
  const h = makeHarness({ mode: 'on', reap: ['X', 'Y'], tasks: [], agents: {}, live: [] });
  h.controller.tick();
  assert.equal(h.calls.reap, 1);
  assert.equal(h.audit.filter((e) => e.kind === 'reap').length, 2);
});

test('observe/off: the reaper never runs (only on maintains leases)', (t) => {
  for (const mode of ['observe', 'off']) {
    const h = makeHarness({ mode, reap: ['X'], tasks: [card('T1')], agents: { w1: worker('w1') }, live: ['w1'], available: ['w1'] });
    h.controller.tick();
    assert.equal(h.calls.reap, 0, `${mode}: no reap`);
    assert.equal(h.calls.renew.length, 0, `${mode}: no renew`);
  }
});

// ── AvailabilityTracker (the idle signal) ────────────────────────────────────────

test('AvailabilityTracker: Stop marks idle after the settle window; any work marks busy', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 3000, now: () => now });
  av.record('w1', 'Stop');
  assert.equal(av.isAvailable('w1'), false, 'not yet — inside settle window');
  now += 3500;
  assert.equal(av.isAvailable('w1'), true, 'idle after settle window');
  // A tool call flips it busy immediately.
  av.record('w1', 'PreToolUse');
  assert.equal(av.isAvailable('w1'), false, 'busy on activity');
});

test('AvailabilityTracker: telemetry events (Status/CostSample) do not flip idle→busy', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 0, now: () => now });
  av.record('w1', 'Stop');
  now += 10;
  av.record('w1', 'Status');
  av.record('w1', 'CostSample');
  assert.equal(av.isAvailable('w1'), true, 'telemetry ignored — still idle');
});

test('AvailabilityTracker: a stale idle mark ages out (not trusted forever)', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 0, maxIdleAgeMs: 60_000, now: () => now });
  av.record('w1', 'Stop');
  assert.equal(av.isAvailable('w1'), true);
  now += 61_000;
  assert.equal(av.isAvailable('w1'), false, 'stale idle mark no longer trusted');
});

test('AvailabilityTracker: forget clears the signal', (t) => {
  const av = new AvailabilityTracker({ minIdleMs: 0 });
  av.record('w1', 'Stop');
  assert.equal(av.isAvailable('w1'), true);
  av.forget('w1');
  assert.equal(av.isAvailable('w1'), false);
});

test('AvailabilityTracker: an idle-prompt Notification marks idle; a permission one does not flip busy→idle', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 0, now: () => now });
  // Working, then an "idle / waiting for your input" notification → idle boundary.
  av.record('w1', 'PreToolUse');
  assert.equal(av.isAvailable('w1'), false);
  av.record('w1', 'Notification', { notificationType: 'idle', message: 'Claude is waiting for your input' });
  assert.equal(av.isAvailable('w1'), true, 'idle-prompt notification = safe idle');
  // A permission-request notification must NOT create a fresh idle mark from busy.
  av.record('w2', 'PreToolUse');
  av.record('w2', 'Notification', { notificationType: 'permission', message: 'needs your permission to run X' });
  assert.equal(av.isAvailable('w2'), false, 'permission notification never marks idle');
});

test('AvailabilityTracker: PostInvocation (Antigravity per-turn boundary) marks idle', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 0, now: () => now });
  av.record('w1', 'PostInvocation');
  assert.equal(av.isAvailable('w1'), true, 'Antigravity idle boundary honoured');
});

test('AvailabilityTracker: SubagentStop does NOT mark the parent idle (child finished, parent works on)', (t) => {
  let now = 1_000_000;
  const av = new AvailabilityTracker({ minIdleMs: 0, now: () => now });
  av.record('w1', 'SubagentStop');
  assert.equal(av.isAvailable('w1'), false, 'a finished child never frees the parent');
  // And a SubagentStop after a genuine Stop flips the parent back to busy.
  av.record('w2', 'Stop');
  assert.equal(av.isAvailable('w2'), true);
  av.record('w2', 'SubagentStop');
  assert.equal(av.isAvailable('w2'), false, 'SubagentStop clears a prior idle mark');
});

// ── Codex round-2 fixes ─────────────────────────────────────────────────────────

test('on: the reaper runs BEFORE lease renewal (an expired lease is reaped, not renewed)', (t) => {
  const expired = Date.now() - 1000; // already past → must be reaped, never renewed
  const h = makeHarness({
    mode: 'on', reap: ['A'], reapMutates: true,
    tasks: [{ id: 'A', title: 'a', status: 'doing', projectId: 'p1', rev: 1, lease: { agentId: 'w1', at: 0, until: expired } }],
    agents: { w1: worker('w1') }, live: ['w1'], available: []
  });
  h.controller.tick();
  // reap comes first in the global order; the reaped/expired lease is NOT renewed.
  assert.equal(h.order[0], 'reap', 'reap precedes renew');
  assert.equal(h.calls.renew.length, 0, 'an already-expired lease is never renewed');
});

test('on: a worker that already OWNS an active card is excluded from a new pull', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [
      { id: 'OWNED', title: 'owned', status: 'doing', projectId: 'p1', rev: 1, assignee: 'w1', lease: { agentId: 'w1', at: 0, until: Date.now() + 900000 } },
      card('FREE', { rev: 0 })
    ],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 0, 'w1 already has a doing card → not dispatched a second');
  assert.equal(h.audit.filter((e) => e.kind === 'dispatched').length, 0);
});

test('worker eligible again once its owned card is done (single-assignment guard is per-active-card)', (t) => {
  const h = makeHarness({
    mode: 'on',
    tasks: [
      { id: 'DONE', title: 'done', status: 'done', projectId: 'p1', rev: 2, assignee: 'w1' },
      card('FREE', { rev: 0 })
    ],
    agents: { w1: worker('w1') }, live: ['w1'], available: ['w1']
  });
  h.controller.tick();
  assert.equal(h.calls.claim.length, 1, 'a completed card no longer blocks the worker');
  assert.equal(h.calls.claim[0].taskId, 'FREE');
});

test('canDeliverTo=false (non-durable provider) excludes the worker before any claim', (t) => {
  // Inject the durable-inbox gate: w1 is a proxy-terminal provider → never dispatched.
  const audit = [];
  const calls = { claim: 0 };
  const deps = {
    mode: () => 'on',
    readTasks: () => [card('T1')],
    readProjects: () => [{ id: 'p1', dispatchPolicy: 'pull-when-idle' }],
    readAgents: () => ({ w1: worker('w1') }),
    liveIds: () => new Set(['w1']),
    foreignLedgerWrite: () => false,
    isAvailable: () => true,
    inboxBacklog: () => 0,
    isControlBlocked: () => false,
    canDeliverTo: () => false, // ← non-durable
    worktreeReadyFor: () => null,
    isDepSatisfied: () => true,
    claimTask: () => { calls.claim++; return { ok: false, reason: 'missing' }; },
    releaseClaim: () => ({ ok: true }),
    deliver: () => 'msg',
    renewLease: () => ({ ok: true }),
    reapExpiredLeases: () => [],
    audit: (e) => audit.push(e),
    log: () => {}
  };
  new DispatchController(deps).tick();
  assert.equal(calls.claim, 0, 'no claim for a non-durable-inbox worker');
  assert.equal(audit.filter((e) => e.kind === 'dispatched').length, 0);
});

test('observe: re-checks the foreign-write latch after the strict read (never emits from an untrusted snapshot)', (t) => {
  let latched = false;
  const audit = [];
  const deps = {
    mode: () => 'observe',
    // The STRICT read is what trips the tripwire — flip it true AS the read happens.
    readTasks: () => { latched = true; return [card('T1')]; },
    readProjects: () => [{ id: 'p1', dispatchPolicy: 'pull-when-idle' }],
    readAgents: () => ({ w1: worker('w1') }),
    liveIds: () => new Set(['w1']),
    foreignLedgerWrite: () => latched,
    isAvailable: () => true,
    inboxBacklog: () => 0,
    isControlBlocked: () => false,
    worktreeReadyFor: () => null,
    isDepSatisfied: () => true,
    claimTask: () => ({ ok: false, reason: 'missing' }),
    releaseClaim: () => ({ ok: true }),
    deliver: () => 'msg',
    renewLease: () => ({ ok: true }),
    reapExpiredLeases: () => [],
    audit: (e) => audit.push(e),
    log: () => {}
  };
  new DispatchController(deps).tick();
  assert.equal(audit.filter((e) => e.kind === 'stand-down' && e.reason === 'foreign-write').length, 1, 'stands down on the post-read latch');
  assert.equal(audit.filter((e) => e.kind === 'match' || e.kind === 'dispatched').length, 0, 'no matches emitted');
});
