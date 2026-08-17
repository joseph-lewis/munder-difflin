'use strict';

/**
 * Transactional task ledger — the concurrency primitive under autonomous pull-work.
 *
 * Two idle grunts must never both grab the same card; a crashed worker must not
 * strand a card as 'doing' forever; and re-filing a meeting's action items must
 * UPSERT (never duplicate). These tests lock claimTask / patchTask / reapExpiredLeases
 * / upsertTask against exactly those failure modes (Codex-flagged as high-risk).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-tasks-'));
}

async function floor(t) {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'kevin-1', name: 'Kevin', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['busminder'] });
  await hive.ensureAgent({ id: 'oscar-1', name: 'Oscar', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['busminder'] });
  return { home, hive };
}

function card(id, over = {}) {
  return {
    id, title: `task ${id}`, status: 'todo', dependsOn: [], priority: 1,
    createdAt: new Date().toISOString(), projectId: 'busminder', ...over
  };
}

test('two workers cannot both claim the same card', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1')]);

  const a = hive.claimTask('T1', 'kevin-1', { expectRev: 0 });
  const b = hive.claimTask('T1', 'oscar-1', { expectRev: 0 });

  assert.equal(a.ok, true, 'first claim wins');
  assert.equal(b.ok, false, 'second claim is refused');
  assert.equal(b.reason, 'stale-rev', 'the loser saw a stale revision (T1 already at rev 1)');
  const list = hive.tasks().tasks;
  assert.equal(list[0].assignee, 'kevin-1');
  assert.equal(list[0].status, 'doing');
  assert.ok(list[0].lease && list[0].lease.agentId === 'kevin-1');
});

test('a claim without expectRev still cannot grab an already-leased card', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1')]);
  assert.equal(hive.claimTask('T1', 'kevin-1').ok, true);
  const second = hive.claimTask('T1', 'oscar-1');
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'not-claimable', 'a live lease blocks the claim even without a rev check');
});

test('an expired lease is reaped back to todo and becomes claimable again', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1')]);
  hive.claimTask('T1', 'kevin-1', { leaseMs: 30_000 });

  // Force the lease into the past.
  const list = hive.tasks().tasks;
  list[0].lease.until = Date.now() - 1000;
  hive.writeTasks(list);

  const reaped = hive.reapExpiredLeases();
  assert.deepEqual(reaped, ['T1']);
  const after = hive.tasks().tasks[0];
  assert.equal(after.status, 'todo');
  assert.equal(after.lease, null);
  assert.equal(hive.claimTask('T1', 'oscar-1').ok, true, 'reclaimable after reap');
});

test('a card leased to a dead (archived) agent is reclaimable', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1')]);
  hive.claimTask('T1', 'kevin-1');
  hive.setArchived('kevin-1', true); // Kevin's tab closed

  // Even with a live lease window, a dead lessee must not block a new claim.
  const second = hive.claimTask('T1', 'oscar-1');
  assert.equal(second.ok, true, 'a dead lessee frees the card');
});

test('patchTask rejects a stale revision', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1')]);
  const claimed = hive.claimTask('T1', 'kevin-1');
  const rev = claimed.task.rev;
  assert.equal(hive.patchTask('T1', { status: 'done' }, { expectRev: rev - 1 }).ok, false, 'stale rev rejected');
  assert.equal(hive.patchTask('T1', { status: 'done', lease: null }, { expectRev: rev }).ok, true, 'current rev accepted');
  assert.equal(hive.tasks().tasks[0].status, 'done');
});

test('upsertTask dedups by id — a re-file updates instead of duplicating', async (t) => {
  const { hive } = await floor(t);
  const c = card('mtg-abc', { title: 'ship the thing', source: { kind: 'meeting', ref: 'm1' } });
  assert.equal(hive.upsertTask(c).inserted, true, 'first file inserts');
  assert.equal(hive.upsertTask({ ...c, title: 'ship the thing (v2)' }).inserted, false, 'second file updates');
  const list = hive.tasks().tasks.filter((t) => t.id === 'mtg-abc');
  assert.equal(list.length, 1, 'no duplicate');
  assert.equal(list[0].title, 'ship the thing (v2)', 'title updated in place');
});

test('upsert never downgrades an in-flight card back to todo', async (t) => {
  const { hive } = await floor(t);
  hive.upsertTask(card('mtg-x', { status: 'todo' }));
  hive.claimTask('mtg-x', 'kevin-1'); // now 'doing'
  hive.upsertTask(card('mtg-x', { status: 'todo', title: 're-filed' }));
  const after = hive.tasks().tasks.find((t) => t.id === 'mtg-x');
  assert.equal(after.status, 'doing', 'a re-file must not yank a working card back to todo');
  assert.equal(after.title, 're-filed', 'but non-status fields still update');
});

test('upsert on an in-flight card preserves assignee + lease (no contradictory ownership)', async (t) => {
  const { hive } = await floor(t);
  hive.upsertTask(card('mtg-y', { status: 'todo', createdAt: '2020-01-01T00:00:00Z' }));
  hive.claimTask('mtg-y', 'kevin-1'); // doing, assignee kevin, lease kevin
  // A re-file that tries to set a DIFFERENT assignee must NOT create doing+kevin-lease+oscar-assignee.
  hive.upsertTask(card('mtg-y', { status: 'todo', assignee: 'oscar-1', title: 'v2', createdAt: '2099-01-01T00:00:00Z' }));
  const after = hive.tasks().tasks.find((t) => t.id === 'mtg-y');
  assert.equal(after.status, 'doing');
  assert.equal(after.assignee, 'kevin-1', 'assignee preserved for an in-flight card');
  assert.equal(after.lease.agentId, 'kevin-1', 'lease stays consistent with assignee');
  assert.equal(after.createdAt, '2020-01-01T00:00:00Z', 'createdAt is never rewritten');
  assert.equal(after.title, 'v2', 'meeting metadata still refreshes');
});
