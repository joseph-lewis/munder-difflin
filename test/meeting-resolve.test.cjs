'use strict';

/**
 * Conservative meeting owner/project resolution. A WRONG assignee is worse than no
 * assignee, so these tests lock the "never guess" rules: exact id/name/alias only,
 * "me"→human (never Michael), ambiguity→unassigned, and project resolution that is
 * independent of the owner and prefers an explicit choice.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { resolveOwner, resolveMeetingProject } = loadTs('src/main/meeting/resolve.ts');

const AGENTS = [
  { id: 'god-1', name: 'Michael', orgRole: 'orchestrator' },
  { id: 'jim-1', name: 'Jim', orgRole: 'manager', projects: ['projects'] },
  { id: 'dwight-1', name: 'Dwight', orgRole: 'manager', projects: ['busminder'] },
  { id: 'jim-2', name: 'Jim', orgRole: 'worker', projects: ['busminder'] }, // a second Jim!
  { id: 'kevin-1', name: 'Kevin', orgRole: 'worker', projects: ['busminder'], aliases: ['kev'] }
];

test('an exact agent id resolves directly', () => {
  const r = resolveOwner('dwight-1', AGENTS);
  assert.equal(r.kind, 'agent');
  assert.equal(r.agentId, 'dwight-1');
  assert.equal(r.method, 'id');
});

test('a unique name resolves; an alias resolves', () => {
  assert.equal(resolveOwner('Dwight', AGENTS).agentId, 'dwight-1');
  const kev = resolveOwner('kev', AGENTS);
  assert.equal(kev.agentId, 'kevin-1');
  assert.equal(kev.method, 'alias');
});

test('"me"/"joseph" resolve to the HUMAN, never to Michael', () => {
  for (const w of ['me', 'Me', 'Joseph', 'joseph lewis', 'myself', 'I']) {
    const r = resolveOwner(w, AGENTS);
    assert.equal(r.kind, 'human', `${w} should be human`);
  }
});

test('an ambiguous name (two Jims) is left unassigned unless a project disambiguates', () => {
  const amb = resolveOwner('Jim', AGENTS);
  assert.equal(amb.kind, 'unassigned');
  assert.equal(amb.reason, 'ambiguous');
  assert.deepEqual(amb.candidates.sort(), ['jim-1', 'jim-2']);

  // With a project context, the busminder Jim wins.
  const disambig = resolveOwner('Jim', AGENTS, 'busminder');
  assert.equal(disambig.kind, 'agent');
  assert.equal(disambig.agentId, 'jim-2');
});

test('an unknown name is left unassigned (never invented)', () => {
  const r = resolveOwner('Stanley', AGENTS);
  assert.equal(r.kind, 'unassigned');
  assert.equal(r.reason, 'unknown');
});

test('a non-Latin owner name does NOT collapse and mis-match a Latin agent', () => {
  const agents = [{ id: 'li-1', name: '李' }, { id: 'jim-1', name: 'Jim' }];
  // '王' must NOT resolve to '李' (both would ASCII-strip to '').
  const r = resolveOwner('王', agents);
  assert.equal(r.kind, 'unassigned', 'different CJK names must not match');
  // But an exact CJK match still works.
  assert.equal(resolveOwner('李', agents).agentId, 'li-1');
});

test('diacritics fold so "José" matches "Jose"', () => {
  const agents = [{ id: 'jose-1', name: 'Jose' }];
  assert.equal(resolveOwner('José', agents).agentId, 'jose-1');
});

test('a punctuation-only owner never matches an agent', () => {
  const agents = [{ id: 'a-1', name: 'Anna' }];
  const r = resolveOwner('!!!', agents);
  assert.equal(r.kind, 'unassigned');
});

test('an archived agent is not a resolution candidate', () => {
  const withArchived = AGENTS.map((a) => a.id === 'dwight-1' ? { ...a, archived: true } : a);
  const r = resolveOwner('Dwight', withArchived);
  assert.equal(r.kind, 'unassigned');
});

const PROJECTS = [
  { id: 'busminder', name: 'BusMinder', aliases: ['busminder-driver'] },
  { id: 'projects', name: 'Projects' }
];

test('project resolution prefers an explicit choice', () => {
  const r = resolveMeetingProject({ preferredProjectId: 'busminder', windowTitle: 'random' }, PROJECTS);
  assert.equal(r.projectId, 'busminder');
  assert.equal(r.method, 'preferred');
});

test('project resolution matches a unique window/title alias, else null', () => {
  const hit = resolveMeetingProject({ windowApp: 'Teams', windowTitle: 'BusMinder standup' }, PROJECTS);
  assert.equal(hit.projectId, 'busminder');
  assert.equal(hit.method, 'alias');

  const miss = resolveMeetingProject({ windowTitle: 'weekly sync' }, PROJECTS);
  assert.equal(miss.projectId, null);
});

test('project resolution stays null when ambiguous (never mis-files)', () => {
  const ambProjects = [
    { id: 'a', name: 'Sync' },
    { id: 'b', name: 'Sync' }
  ];
  const r = resolveMeetingProject({ windowTitle: 'sync' }, ambProjects);
  assert.equal(r.projectId, null);
});
