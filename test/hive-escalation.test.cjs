'use strict';

/**
 * Escalation ladder + hop accounting + real human endpoint.
 *
 * The office has an org ladder: worker → project manager → god → human. These tests
 * lock the router's symbolic-target behaviour that makes that ladder real:
 *   - 'manager'/'escalate' resolves ONE hop up (project PM first, then reportsTo,
 *     then god) and bumps the hop counter so a manager⇄worker ping-pong terminates.
 *   - 'human' is a TERMINAL destination (durable ASK-ME record), NOT a god alias —
 *     this is what lets a human merge/deploy gate exist (god can't self-approve).
 *   - a reply (in_reply_to set) must not RESET the hop counter to 0 (the observed
 *     reply-reset loop-guard bug).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-escalation-'));
}

/** Build a 4-agent floor: Michael(god), Jim(PM of "projects"), Dwight(PM of
 *  "busminder"), Kevin(worker on busminder). */
async function floor(t) {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true, orgRole: 'orchestrator' });
  await hive.ensureAgent({ id: 'jim-1', name: 'Jim', provider: 'claude', cwd: home, orgRole: 'manager', projects: ['projects'], reportsTo: 'god-1' });
  await hive.ensureAgent({ id: 'dwight-1', name: 'Dwight', provider: 'claude', cwd: home, orgRole: 'manager', projects: ['busminder'], reportsTo: 'god-1' });
  await hive.ensureAgent({ id: 'kevin-1', name: 'Kevin', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['busminder'], reportsTo: 'dwight-1' });

  hive.setProjectsProvider(() => [
    { id: 'projects', primaryManagerId: 'jim-1' },
    { id: 'busminder', primaryManagerId: 'dwight-1' }
  ]);
  return { home, hive };
}

test('a worker escalating to "manager" reaches its PROJECT manager first (not god)', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'manager', act: 'request', subject: 'stuck on the driver build', projectId: 'busminder' }, 'kevin-1');

  const dwight = hive.inbox('dwight-1').filter((m) => m.from === 'kevin-1');
  assert.equal(dwight.length, 1, 'the busminder PM (Dwight) should get it');
  assert.equal(hive.inbox('god-1').filter((m) => m.from === 'kevin-1').length, 0, 'god must NOT get a first-hop escalation');
  assert.ok(dwight[0].hops >= 1, 'escalation must bump the hop counter');
});

test('escalation without projectId uses the sender\'s own first project PM', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'escalate', act: 'query', subject: 'which env?' }, 'kevin-1'); // Kevin.projects = [busminder]
  assert.equal(hive.inbox('dwight-1').filter((m) => m.from === 'kevin-1').length, 1, 'falls back to sender.projects[0] PM');
});

test('a MANAGER escalating up skips their own project and reaches god', async (t) => {
  const { hive } = await floor(t);
  // Dwight is the busminder PM; escalating "manager" for busminder must NOT loop to himself.
  hive.send({ to: 'manager', act: 'request', subject: 'need a call on scope', projectId: 'busminder' }, 'dwight-1');
  assert.equal(hive.inbox('god-1').filter((m) => m.from === 'dwight-1').length, 1, 'the PM escalates to god, not to self');
  assert.equal(hive.inbox('dwight-1').filter((m) => m.from === 'dwight-1').length, 0, 'never self-deliver');
});

test('"human" is a terminal endpoint — durable record + observer, NOT routed to god', async (t) => {
  const { home, hive } = await floor(t);
  const seen = [];
  hive.setHumanObserver((m) => seen.push(m));

  hive.send({ to: 'human', act: 'request', subject: 'approve the merge?' }, 'god-1');

  assert.equal(seen.length, 1, 'the human observer must fire');
  assert.equal(seen[0].subject, 'approve the merge?');
  // god must NOT receive its own human-directed message back (the old alias bug).
  assert.equal(hive.inbox('god-1').filter((m) => m.subject === 'approve the merge?').length, 0,
    'human is not a god alias — god must not receive it');
  // durable on-disk record survives a restart.
  const parked = fs.readdirSync(path.join(home, 'hive', 'human-inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(parked.length, 1, 'a durable human-inbox record must be written');
});

test('a reply does not reset the hop counter to zero (loop-guard integrity)', async (t) => {
  const { hive } = await floor(t);
  // Simulate a reply message: in_reply_to set, no explicit hops → must seed to >=1,
  // so a runaway reply chain still accrues toward HOP_CAP instead of resetting.
  const msg = hive.send({ to: 'dwight-1', in_reply_to: 'prev-1', act: 'inform', subject: 're: build' }, 'kevin-1');
  assert.ok(msg.hops >= 1, 'a reply must not reset hops to 0');
  const fresh = hive.send({ to: 'dwight-1', act: 'inform', subject: 'fresh' }, 'kevin-1');
  assert.equal(fresh.hops, 0, 'a brand-new (non-reply) message still starts at 0');
});

test('the god escalating never routes to a project PM (already at the top)', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'manager', act: 'request', subject: 'x', projectId: 'busminder' }, 'god-1');
  // Nothing should land in a PM inbox from god; a god→manager resolves to god (self, dropped).
  assert.equal(hive.inbox('dwight-1').filter((m) => m.from === 'god-1').length, 0);
});

test('a worker mis-configured as a project PM is NOT treated as a manager target', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-escalation-bad-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['p'] });
  await hive.ensureAgent({ id: 'w2', name: 'W2', provider: 'claude', cwd: home, orgRole: 'worker', projects: ['p'] });
  // w2 is a WORKER but wrongly set as the project's primaryManagerId.
  hive.setProjectsProvider(() => [{ id: 'p', primaryManagerId: 'w2' }]);
  hive.send({ to: 'manager', act: 'request', subject: 'help', projectId: 'p' }, 'w1');
  assert.equal(hive.inbox('w2').filter((m) => m.from === 'w1').length, 0, 'a worker is not a valid manager rung');
  assert.equal(hive.inbox('god-1').filter((m) => m.from === 'w1').length, 1, 'falls through to god');
});

test('a human ask id with path traversal cannot escape human-inbox', async (t) => {
  const { home, hive } = await floor(t);
  const hiveRoot = path.join(home, 'hive');
  const tasksBefore = fs.existsSync(path.join(hiveRoot, 'tasks.json'))
    ? fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8') : null;

  hive.send({ id: '../tasks', to: 'human', act: 'request', subject: 'evil' }, 'god-1');

  // The record must land INSIDE human-inbox (sanitized basename), and tasks.json must
  // be byte-identical (the traversal did not overwrite it).
  const parked = fs.readdirSync(path.join(hiveRoot, 'human-inbox')).filter((f) => f.endsWith('.json'));
  assert.equal(parked.length, 1, 'one sanitized record inside human-inbox');
  assert.ok(!parked[0].includes('/'), 'the filename is a basename, not a path');
  const tasksAfter = fs.existsSync(path.join(hiveRoot, 'tasks.json'))
    ? fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8') : null;
  assert.equal(tasksAfter, tasksBefore, 'tasks.json was NOT overwritten by the traversal');
});

test('human asks list + ack round-trip (durable ASK-ME board)', async (t) => {
  const { hive } = await floor(t);
  hive.send({ id: 'ask-1', to: 'human', act: 'request', subject: 'approve merge?' }, 'god-1');
  let asks = hive.listHumanAsks();
  assert.equal(asks.length, 1);
  assert.equal(asks[0].subject, 'approve merge?');
  const acked = hive.ackHumanAsk('ask-1', 'yes, go ahead');
  assert.equal(acked.ok, true);
  asks = hive.listHumanAsks();
  assert.equal(asks.length, 0, 'acked asks leave the board');
});

test('orgRole survives a respawn that omits it (no silent downgrade)', async (t) => {
  const { hive } = await floor(t);
  // Re-ensure Dwight WITHOUT orgRole (as a plain respawn might).
  await hive.ensureAgent({ id: 'dwight-1', name: 'Dwight', provider: 'claude', cwd: '/tmp' });
  const reg = hive.registry();
  assert.equal(reg.agents['dwight-1'].orgRole, 'manager', 'a respawn must not downgrade a manager to worker');
});
