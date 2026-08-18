'use strict';

/**
 * Feature A — tool-approval POLICY validation + effective (global ∪ project)
 * resolution. Project validation must PRESERVE approvalTools across an edit
 * (upsert REPLACES the stored project), and the sanitizer must reject junk so a
 * malformed list can never mis-gate a worker. The effective-policy resolver must
 * union the global list with the agent's projects (a floater gets ALL projects).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { validateProject, sanitizeToolList, unionApprovalTools } = loadTs('src/main/projects.ts');

// ─── sanitizeToolList ────────────────────────────────────────────────────────

test('sanitizeToolList trims, dedups, drops blanks, keeps order', () => {
  const r = sanitizeToolList(['Bash', ' WebFetch ', '', 'Bash', 'Read']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, ['Bash', 'WebFetch', 'Read']);
});

test('sanitizeToolList rejects non-arrays, non-strings, malformed, oversized', () => {
  assert.equal(sanitizeToolList('Bash').ok, false);
  assert.equal(sanitizeToolList([123]).ok, false);
  assert.equal(sanitizeToolList(['has space']).ok, false);
  assert.equal(sanitizeToolList(['x'.repeat(41)]).ok, false);
  const many = Array.from({ length: 41 }, (_, i) => `T${i}`);
  assert.equal(sanitizeToolList(many).ok, false, 'list length capped');
});

// ─── validateProject round-trip ──────────────────────────────────────────────

test('validateProject preserves approvalTools across an edit', () => {
  const r = validateProject({ id: 'p1', name: 'P1', approvalTools: ['Bash', 'WebFetch'] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value.approvalTools, ['Bash', 'WebFetch']);
});

test('validateProject rejects a malformed approvalTools list', () => {
  const r = validateProject({ id: 'p1', name: 'P1', approvalTools: ['ok', 'bad name'] });
  assert.equal(r.ok, false);
  assert.match(r.error, /approvalTools/);
});

test('validateProject leaves approvalTools unset when omitted (back-compat)', () => {
  const r = validateProject({ id: 'p1', name: 'P1' });
  assert.equal(r.ok, true);
  assert.equal(r.value.approvalTools, undefined);
});

// ─── unionApprovalTools (global ∪ project) — pure, no config read ─────────────

const CFG = {
  approvalTools: ['Bash'],
  projects: [
    { id: 'a', approvalTools: ['WebFetch'] },
    { id: 'b', approvalTools: ['Read'] },
    { id: 'c', approvalTools: ['Edit'] }
  ]
};

test('unionApprovalTools unions global with the agent\'s assigned projects only', () => {
  const assigned = unionApprovalTools(CFG, { projects: ['a', 'b'], canWorkAnyProject: false });
  assert.deepEqual(new Set(assigned), new Set(['Bash', 'WebFetch', 'Read']));
  assert.ok(!assigned.includes('Edit'), 'project C not assigned → its tools excluded');
});

test('unionApprovalTools gives a floater every project\'s list', () => {
  const floater = unionApprovalTools(CFG, { canWorkAnyProject: true });
  assert.deepEqual(new Set(floater), new Set(['Bash', 'WebFetch', 'Read', 'Edit']));
});

test('unionApprovalTools with empty global + no projects is empty (opt-in default)', () => {
  assert.deepEqual(unionApprovalTools({ approvalTools: [], projects: [] }, { projects: ['a'] }), []);
  assert.deepEqual(unionApprovalTools({}, { canWorkAnyProject: true }), []);
});

test('unionApprovalTools re-sanitizes a hand-edited (malformed) on-disk list', () => {
  const dirty = { approvalTools: ['Bash', 'bad name', ''], projects: [{ id: 'a', approvalTools: ['WebFetch', 123] }] };
  const out = unionApprovalTools(dirty, { projects: ['a'] });
  // malformed global list → dropped entirely by sanitizer; project's bad entry too
  assert.ok(!out.includes('bad name'));
  assert.ok(!out.includes('123'));
});
