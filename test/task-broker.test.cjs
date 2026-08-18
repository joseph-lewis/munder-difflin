'use strict';

/**
 * md-task broker + ledger primitives — the GOD-only, transactional path that
 * replaces the god hand-editing tasks.json. Two layers under test:
 *
 *   1. HiveManager primitives (real temp hive):
 *      - askHumanQuestion: appends {qaId,q,askedAt}, blocks the card, clears lease,
 *        one rev bump; rev-checked; refuses a bad/empty question.
 *      - renewLease: only the live lessee can renew; extends `until`; no rev bump.
 *      - foreign-write tripwire: a write to tasks.json NOT authored by writeTasks is
 *        detected on the next strict read and latches; reapExpiredLeases stands down.
 *
 *   2. TaskBroker (fake in-memory HiveManager deps):
 *      - loopback + capability-token enforcement; non-god token refused (dynamic auth);
 *      - expectRev REQUIRED on move/patch/delete/ask; stale rev → 409 + currentRev;
 *      - patch rejects non-whitelisted fields; there is NO `resolve` op.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { TaskBroker } = loadTs('src/main/taskBroker.ts');

function tmpHome() { return fs.mkdtempSync(path.join(os.tmpdir(), 'md-mdtask-')); }

async function floor(t) {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'kevin-1', name: 'Kevin', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['p1'] });
  return { home, hive };
}
function card(id, over = {}) {
  return { id, title: `task ${id}`, status: 'todo', dependsOn: [], priority: 1, createdAt: new Date().toISOString(), projectId: 'p1', ...over };
}
function ledgerPath(home) { return path.join(home, 'hive', 'tasks.json'); }

// ─── HiveManager primitives ──────────────────────────────────────────────────

test('askHumanQuestion: appends qaId+askedAt, blocks the card, clears lease, one rev bump', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { status: 'doing', assignee: 'kevin-1', lease: { agentId: 'kevin-1', at: Date.now(), until: Date.now() + 60000 }, rev: 0 })]);
  const r = hive.askHumanQuestion('T1', 'Do you approve the prod deploy?', { expectRev: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.task.status, 'blocked', 'card is blocked');
  assert.equal(r.task.lease, null, 'lease cleared');
  assert.equal(r.task.rev, 1, 'exactly one rev bump');
  assert.equal(r.task.humanQA.length, 1);
  assert.ok(r.task.humanQA[0].qaId, 'qaId minted');
  assert.ok(r.task.humanQA[0].askedAt, 'askedAt minted');
  assert.equal(r.task.humanQA[0].q, 'Do you approve the prod deploy?');
  assert.equal(r.task.humanQA[0].a, undefined, 'no answer — only the human answers');
});

test('askHumanQuestion: rev-checked (stale rev refused with currentRev)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 3 })]);
  const r = hive.askHumanQuestion('T1', 'q?', { expectRev: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stale-rev');
  assert.equal(r.currentRev, 3);
});

test('askHumanQuestion: empty/oversized question refused', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 0 })]);
  assert.equal(hive.askHumanQuestion('T1', '   ', { expectRev: 0 }).reason, 'bad-question');
  assert.equal(hive.askHumanQuestion('T1', 'x'.repeat(2001), { expectRev: 0 }).reason, 'bad-question');
});

test('renewLease: only the live lessee renews; extends until; no rev bump', async (t) => {
  const { hive } = await floor(t);
  const until0 = Date.now() + 1000;
  hive.writeTasks([card('T1', { status: 'doing', assignee: 'kevin-1', lease: { agentId: 'kevin-1', at: Date.now(), until: until0 }, rev: 2 })]);
  // A non-lessee cannot renew.
  assert.equal(hive.renewLease('T1', 'oscar-1').reason, 'not-lessee');
  const r = hive.renewLease('T1', 'kevin-1');
  assert.equal(r.ok, true);
  assert.ok(r.until > until0, 'lease extended');
  const t1 = hive.tasks().tasks.find((x) => x.id === 'T1');
  assert.equal(t1.rev, 2, 'renewal does NOT bump rev (liveness, not a semantic change)');
});

test('renewLease: refused when card is not doing/leased', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { status: 'todo', rev: 0 })]);
  assert.equal(hive.renewLease('T1', 'kevin-1').reason, 'not-leased');
});

test('foreign-write tripwire: a non-broker write to tasks.json latches + stands down the reaper', async (t) => {
  const { home, hive } = await floor(t);
  // Anchor: a legit write establishes the baseline fingerprint.
  hive.writeTasks([card('T1', { status: 'doing', assignee: 'kevin-1', lease: { agentId: 'kevin-1', at: 0, until: 1 }, rev: 0 })]);
  assert.equal(hive.foreignLedgerWrite(), null, 'no foreign write yet');
  // Simulate an agent's Edit tool clobbering the ledger out-of-band.
  const raw = JSON.parse(fs.readFileSync(ledgerPath(home), 'utf8'));
  raw.tasks[0].title = 'TAMPERED';
  fs.writeFileSync(ledgerPath(home), JSON.stringify(raw));
  // The next strict read (reapExpiredLeases does one) must detect + latch it.
  const reaped = hive.reapExpiredLeases();
  assert.deepEqual(reaped, [], 'reaper stands down on a foreign write (returns nothing)');
  assert.ok(hive.foreignLedgerWrite(), 'foreign write latched');
  // Acknowledging clears the latch and re-anchors to current content.
  hive.acknowledgeForeignLedgerWrite();
  assert.equal(hive.foreignLedgerWrite(), null, 'latch cleared after ack');
});

test('deleteTask/moveTask guardHumanQuestion: GOD cannot erase/unblock an OPEN question', async (t) => {
  const { hive } = await floor(t);
  // A blocked card with an unanswered human question.
  hive.writeTasks([card('T1', { status: 'blocked', humanQA: [{ qaId: 'q1', q: 'approve?', askedAt: 'now' }], rev: 0 })]);
  // GOD-guarded delete is refused while the question is open.
  const del = hive.deleteTask('T1', { expectRev: 0, guardHumanQuestion: true });
  assert.equal(del.ok, false);
  assert.equal(del.reason, 'open-human-question');
  // GOD-guarded move OUT of blocked is refused too.
  const mv = hive.moveTask('T1', 'doing', { expectRev: 0, guardHumanQuestion: true });
  assert.equal(mv.ok, false);
  assert.equal(mv.reason, 'open-human-question');
  // The HUMAN path (no guard) can still act — resolve the question, then GOD may move.
  // resolveHumanQuestion(taskId, target, action): target locates the entry (qaId or
  // {q,askedAt}); action is {kind:'answer',answer} | {kind:'dismiss'}. The human path
  // is a SEMANTIC CAS (only resolves OPEN entries), so it takes no expectRev.
  const res = hive.resolveHumanQuestion('T1', { qaId: 'q1' }, { kind: 'answer', answer: 'yes' });
  assert.equal(res.ok, true, 'human answers the open question');
  const list1 = hive.tasks().tasks[0];
  const mv2 = hive.moveTask('T1', 'doing', { expectRev: list1.rev ?? 0, guardHumanQuestion: true });
  assert.equal(mv2.ok, true, 'once the human answered, GOD may proceed');
});

test('real primitives return currentRev on stale-rev (broker 409 promise is honoured)', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([card('T1', { rev: 4 })]);
  assert.equal(hive.moveTask('T1', 'doing', { expectRev: 0 }).currentRev, 4);
  assert.equal(hive.patchTask('T1', { title: 'x' }, { expectRev: 0 }).currentRev, 4);
  assert.equal(hive.deleteTask('T1', { expectRev: 0 }).currentRev, 4);
});

// ─── TaskBroker (fake in-memory deps) ────────────────────────────────────────

// A tiny in-memory ledger that mimics the HiveManager primitives the broker calls.
function fakeHive(initial = []) {
  const tasks = new Map(initial.map((c) => [c.id, { ...c }]));
  let seq = 0;
  const bump = (c) => ({ ...c, rev: (c.rev ?? 0) + 1 });
  return {
    _tasks: tasks,
    createTask: ({ title }) => { const id = `task_${++seq}`; const c = { id, title, status: 'todo', dependsOn: [], priority: 0, createdAt: 'now', source: { kind: 'god' }, rev: 0 }; tasks.set(id, c); return { ok: true, task: c }; },
    moveTask: (id, status, opts) => { const c = tasks.get(id); if (!c) return { ok: false, reason: 'missing' }; if (opts.expectRev !== (c.rev ?? 0)) return { ok: false, reason: 'stale-rev', currentRev: c.rev ?? 0 }; if (opts.guardHumanQuestion && c.status === 'blocked' && status !== 'blocked' && (c.humanQA ?? []).some((e) => !e.a && !e.dismissedAt)) return { ok: false, reason: 'open-human-question' }; const n = bump({ ...c, status }); tasks.set(id, n); return { ok: true, task: n }; },
    patchTask: (id, patch, opts) => { const c = tasks.get(id); if (!c) return { ok: false, reason: 'missing' }; if (opts.expectRev !== (c.rev ?? 0)) return { ok: false, reason: 'stale-rev', currentRev: c.rev ?? 0 }; const n = bump({ ...c, ...patch }); tasks.set(id, n); return { ok: true, task: n }; },
    deleteTask: (id, opts) => { const c = tasks.get(id); if (!c) return { ok: false, reason: 'missing' }; if (opts.expectRev !== (c.rev ?? 0)) return { ok: false, reason: 'stale-rev', currentRev: c.rev ?? 0 }; if (opts.guardHumanQuestion && (c.humanQA ?? []).some((e) => !e.a && !e.dismissedAt)) return { ok: false, reason: 'open-human-question' }; tasks.delete(id); return { ok: true }; },
    askHumanQuestion: (id, q, opts) => { const c = tasks.get(id); if (!c) return { ok: false, reason: 'missing' }; if (opts.expectRev !== (c.rev ?? 0)) return { ok: false, reason: 'stale-rev', currentRev: c.rev ?? 0 }; const n = bump({ ...c, status: 'blocked', lease: null, humanQA: [...(c.humanQA ?? []), { qaId: 'qa1', q, askedAt: 'now' }] }); tasks.set(id, n); return { ok: true, task: n, qaId: 'qa1' }; },
    getTask: (id) => tasks.get(id),
    listTasks: () => [...tasks.values()]
  };
}

async function brokerWith(t, deps) {
  const audits = [];
  const authRef = { ok: true };
  const broker = new TaskBroker({
    isAuthorizedGodSession: () => authRef.ok,
    createTask: deps.createTask, moveTask: deps.moveTask, patchTask: deps.patchTask,
    deleteTask: deps.deleteTask, askHumanQuestion: deps.askHumanQuestion,
    getTask: deps.getTask, listTasks: deps.listTasks,
    audit: (e) => audits.push(e)
  });
  const r = await broker.start(0);
  assert.equal(r.ok, true);
  t.after(() => broker.stop());
  return { broker, audits, authRef };
}

function callOp(broker, token, op, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const u = new URL(broker.url() + '/v1/' + op);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, ...(token ? { 'x-md-broker-token': token } : {}) } }, (res) => {
      let out = ''; res.on('data', (c) => out += c); res.on('end', () => { let j; try { j = JSON.parse(out); } catch { j = { raw: out }; } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', () => resolve({ status: 0, json: {} }));
    req.end(data);
  });
}

test('TaskBroker: missing/invalid token is refused (401)', async (t) => {
  const { broker } = await brokerWith(t, fakeHive());
  assert.equal((await callOp(broker, null, 'list', {})).status, 401);
  assert.equal((await callOp(broker, 'bogus', 'list', {})).status, 401);
});

test('TaskBroker: a non-god session (dynamic auth false) is forbidden (403)', async (t) => {
  const fh = fakeHive([card('T1', { rev: 0 })]);
  const { broker, authRef } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'kevin-1');
  authRef.ok = false; // registry no longer names this a live god
  const r = await callOp(broker, token, 'list', {});
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'forbidden');
});

test('TaskBroker: create → list roundtrips; create always mints a card', async (t) => {
  const fh = fakeHive();
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  const c = await callOp(broker, token, 'create', { title: 'ship it' });
  assert.equal(c.status, 200);
  assert.equal(c.json.task.status, 'todo');
  const l = await callOp(broker, token, 'list', {});
  assert.equal(l.json.tasks.length, 1);
});

test('TaskBroker: move/patch/delete/ask REQUIRE expectRev', async (t) => {
  const fh = fakeHive([card('T1', { rev: 0 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  for (const [op, body] of [['move', { id: 'T1', status: 'doing' }], ['patch', { id: 'T1', patch: { title: 'x' } }], ['delete', { id: 'T1' }], ['ask', { id: 'T1', q: 'hi?' }]]) {
    const r = await callOp(broker, token, op, body);
    assert.equal(r.status, 400, `${op} without expectRev is 400`);
    assert.equal(r.json.code, 'need_rev', `${op} demands a rev`);
  }
});

test('TaskBroker: a stale expectRev returns 409 + the current rev', async (t) => {
  const fh = fakeHive([card('T1', { rev: 5 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  const r = await callOp(broker, token, 'move', { id: 'T1', status: 'doing', expectRev: 0 });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'stale_rev');
  assert.equal(r.json.currentRev, 5, 'the god learns the current rev to retry');
});

test('TaskBroker: patch rejects non-whitelisted fields (never status/rev/lease/humanQA)', async (t) => {
  const fh = fakeHive([card('T1', { rev: 0 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  for (const bad of ['status', 'rev', 'lease', 'humanQA', 'review', 'source']) {
    const r = await callOp(broker, token, 'patch', { id: 'T1', expectRev: 0, patch: { [bad]: 'x' } });
    assert.equal(r.status, 400, `patch ${bad} refused`);
    assert.equal(r.json.code, 'bad_patch_field');
  }
});

test('TaskBroker: ask blocks the card in one op; there is NO resolve op', async (t) => {
  const fh = fakeHive([card('T1', { rev: 0 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  const r = await callOp(broker, token, 'ask', { id: 'T1', q: 'approve deploy?', expectRev: 0 });
  assert.equal(r.status, 200);
  assert.equal(r.json.task.status, 'blocked');
  // resolve is NOT a broker op — only the human answers questions.
  const noResolve = await callOp(broker, token, 'resolve', { id: 'T1' });
  assert.equal(noResolve.status, 404);
  assert.equal(noResolve.json.code, 'unknown_op');
});

test('TaskBroker: delete/move-out-of-blocked with an OPEN question → 409 open_human_question', async (t) => {
  const fh = fakeHive([card('T1', { status: 'blocked', humanQA: [{ qaId: 'q1', q: 'approve?', askedAt: 'now' }], rev: 0 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  const del = await callOp(broker, token, 'delete', { id: 'T1', expectRev: 0 });
  assert.equal(del.status, 409);
  assert.equal(del.json.code, 'open_human_question');
  const mv = await callOp(broker, token, 'move', { id: 'T1', status: 'doing', expectRev: 0 });
  assert.equal(mv.status, 409);
  assert.equal(mv.json.code, 'open_human_question');
});

test('TaskBroker: parseExpectRev rejects "5junk"/"5.9" (no silent coercion)', async (t) => {
  const fh = fakeHive([card('T1', { rev: 5 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  for (const bad of ['5junk', '5.9', '', 'abc']) {
    const r = await callOp(broker, token, 'move', { id: 'T1', status: 'doing', expectRev: bad });
    assert.equal(r.status, 400, `expectRev="${bad}" refused`);
    assert.equal(r.json.code, 'need_rev');
  }
});

test('TaskBroker: revoke kills the session token', async (t) => {
  const fh = fakeHive([card('T1', { rev: 0 })]);
  const { broker } = await brokerWith(t, fh);
  const token = broker.grant('sess-1', 'god-1');
  assert.equal((await callOp(broker, token, 'list', {})).status, 200);
  broker.revoke('sess-1');
  assert.equal((await callOp(broker, token, 'list', {})).status, 401);
});
