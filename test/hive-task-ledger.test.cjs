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
  // The stale assignee MUST be cleared too — otherwise the auto-dispatcher's
  // already-assigned guard would reject the reaped card forever (never auto-recover).
  assert.equal(after.assignee, undefined, 'reap clears the crashed worker assignee');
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

// ─── ledger-hardening primitives (insert / delete / move / resolveHumanQuestion) ──

test('insertTask is id-unique — a duplicate id is refused (no second card)', async (t) => {
  const { hive } = await floor(t);
  assert.equal(hive.insertTask(card('N1')).ok, true, 'first insert lands');
  const dup = hive.insertTask(card('N1', { title: 'other' }));
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'duplicate');
  assert.equal(hive.tasks().tasks.filter((t) => t.id === 'N1').length, 1, 'no duplicate id');
});

test('deleteTask requires the current rev (a stale board cannot delete a changed card)', async (t) => {
  const { hive } = await floor(t);
  hive.insertTask(card('D1'));
  const claimed = hive.claimTask('D1', 'kevin-1'); // bumps rev to 1
  assert.equal(hive.deleteTask('D1', { expectRev: 0 }).ok, false, 'stale rev (0) refused');
  const ok = hive.deleteTask('D1', { expectRev: claimed.task.rev });
  assert.equal(ok.ok, true, 'current rev deletes');
  assert.equal(hive.tasks().tasks.find((t) => t.id === 'D1'), undefined, 'card gone');
});

test('moveTask rev-checks and releases the lease when leaving doing', async (t) => {
  const { hive } = await floor(t);
  hive.insertTask(card('M1'));
  const claimed = hive.claimTask('M1', 'kevin-1'); // doing + lease, rev 1
  assert.ok(claimed.task.lease, 'claimed card has a lease');
  assert.equal(hive.moveTask('M1', 'done', { expectRev: 0 }).ok, false, 'stale move refused');
  const moved = hive.moveTask('M1', 'done', { expectRev: claimed.task.rev });
  assert.equal(moved.ok, true);
  assert.equal(moved.task.status, 'done');
  assert.equal(moved.task.lease, null, 'leaving doing releases the lease');
});

test('resolveHumanQuestion answers exactly one OPEN entry (semantic CAS, legacy {q,askedAt})', async (t) => {
  const { hive } = await floor(t);
  // Simulate a god-written card (no qaId — legacy shape) with an open question.
  hive.insertTask(card('Q1', {
    status: 'blocked',
    humanQA: [{ q: 'which env?', askedAt: '2026-01-01T00:00:00Z' }]
  }));
  const res = hive.resolveHumanQuestion('Q1', { q: 'which env?', askedAt: '2026-01-01T00:00:00Z' }, { kind: 'answer', answer: 'prod' });
  assert.equal(res.ok, true);
  assert.equal(res.entry.a, 'prod');
  assert.ok(res.entry.answeredAt, 'answeredAt minted in main');
  // Answering again is refused — the entry is no longer open.
  const again = hive.resolveHumanQuestion('Q1', { q: 'which env?', askedAt: '2026-01-01T00:00:00Z' }, { kind: 'answer', answer: 'staging' });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already-resolved');
  assert.equal(hive.tasks().tasks.find((t) => t.id === 'Q1').humanQA[0].a, 'prod', 'first answer stands');
});

test('resolveHumanQuestion refuses an ambiguous legacy match (never resolves the wrong one)', async (t) => {
  const { hive } = await floor(t);
  hive.insertTask(card('Q2', {
    status: 'blocked',
    humanQA: [{ q: 'same?' }, { q: 'same?' }] // two open entries, identical text, no askedAt
  }));
  const res = hive.resolveHumanQuestion('Q2', { q: 'same?' }, { kind: 'dismiss' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'ambiguous');
});

test('resolveHumanQuestion targets by qaId when present', async (t) => {
  const { hive } = await floor(t);
  hive.insertTask(card('Q3', {
    status: 'blocked',
    humanQA: [{ qaId: 'a', q: 'dup' }, { qaId: 'b', q: 'dup' }]
  }));
  const res = hive.resolveHumanQuestion('Q3', { qaId: 'b' }, { kind: 'answer', answer: 'yes' });
  assert.equal(res.ok, true);
  const qa = hive.tasks().tasks.find((t) => t.id === 'Q3').humanQA;
  assert.equal(qa.find((e) => e.qaId === 'a').a, undefined, 'entry a untouched');
  assert.equal(qa.find((e) => e.qaId === 'b').a, 'yes', 'entry b answered');
});

test('a corrupt tasks.json fails CLOSED — mutators refuse rather than overwrite', async (t) => {
  const { home, hive } = await floor(t);
  hive.insertTask(card('C1'));
  const ledgerPath = path.join(home, 'hive', 'tasks.json');
  // Corrupt the ledger on disk (simulate a torn/partial write from an external editor).
  fs.writeFileSync(ledgerPath, '{ "tasks": [ {"id":"C1"', 'utf8');
  assert.throws(() => hive.insertTask(card('C2')), /corrupt|unreadable/i, 'insert refuses on corrupt ledger');
  assert.throws(() => hive.deleteTask('C1'), /corrupt|unreadable/i, 'delete refuses on corrupt ledger');
  // The corrupt file is left intact (not overwritten with a near-empty ledger).
  assert.match(fs.readFileSync(ledgerPath, 'utf8'), /C1/, 'corrupt file not clobbered');
});

test('a duplicate-id ledger is rejected by the strict read (torn-write guard)', async (t) => {
  const { home, hive } = await floor(t);
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [card('X'), card('X')] }), 'utf8');
  assert.throws(() => hive.moveTask('X', 'done'), /duplicate id/i, 'strict read rejects duplicate ids');
});

// ─── #23 dispatch primitives (releaseClaim + foreign-write on claim/renew) ──────

test('releaseClaim: undoes our EXACT pristine claim (todo/unassigned/unleased)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 0 })]);
  const claim = hive.claimTask('T1', 'kevin-1', { expectRev: 0 });
  assert.equal(claim.ok, true);
  const rel = hive.releaseClaim('T1', 'kevin-1', { expectRev: claim.task.rev });
  assert.equal(rel.ok, true, 'exact claim rolled back');
  const t1 = hive.tasks().tasks[0];
  assert.equal(t1.status, 'todo');
  assert.equal(t1.assignee, undefined);
  assert.equal(t1.lease, null);
});

test('releaseClaim: refuses when the card drifted (someone else already changed it)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 0 })]);
  const claim = hive.claimTask('T1', 'kevin-1', { expectRev: 0 });
  // A concurrent legitimate mutation bumps rev after our claim.
  hive.patchTask('T1', { title: 'renamed' }, { expectRev: claim.task.rev });
  const rel = hive.releaseClaim('T1', 'kevin-1', { expectRev: claim.task.rev });
  assert.equal(rel.ok, false);
  assert.equal(rel.reason, 'drifted', 'never clobbers a later legitimate change');
  // The card is untouched by the failed rollback.
  assert.equal(hive.tasks().tasks[0].title, 'renamed');
});

test('releaseClaim: refuses another agent trying to release our claim', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 0 })]);
  const claim = hive.claimTask('T1', 'kevin-1', { expectRev: 0 });
  const rel = hive.releaseClaim('T1', 'oscar-1', { expectRev: claim.task.rev });
  assert.equal(rel.ok, false);
  assert.equal(rel.reason, 'drifted');
});

test('claimTask: stands down (foreign-write) when the tripwire latches mid-flight', async (t) => {
  const { home, hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 0 })]);
  // Simulate an out-of-band edit to the ledger (an agent Edit tool clobbering it).
  const p = path.join(home, 'hive', 'tasks.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  raw.tasks[0].title = 'TAMPERED';
  fs.writeFileSync(p, JSON.stringify(raw));
  const r = hive.claimTask('T1', 'kevin-1', { expectRev: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'foreign-write', 'claim refuses to act on a foreign-written ledger');
});

test('renewLease: stands down (foreign-write) when the tripwire latches', async (t) => {
  const { home, hive } = await floor(t);
  hive.writeTasks([card('T1', { status: 'doing', assignee: 'kevin-1', lease: { agentId: 'kevin-1', at: 0, until: Date.now() + 60000 }, rev: 0 })]);
  const p = path.join(home, 'hive', 'tasks.json');
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  raw.tasks[0].title = 'TAMPERED';
  fs.writeFileSync(p, JSON.stringify(raw));
  const r = hive.renewLease('T1', 'kevin-1');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'foreign-write');
});

test('claimTask: refuses a card already assigned to a DIFFERENT live worker', async (t) => {
  const { hive } = await floor(t);
  // Kevin holds a live lease on T1.
  hive.writeTasks([card('T1', { status: 'doing', assignee: 'kevin-1', lease: { agentId: 'kevin-1', at: 0, until: Date.now() + 60000 }, rev: 0 })]);
  const r = hive.claimTask('T1', 'oscar-1', { expectRev: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-claimable', 'never yanks a card from a live owner');
});
