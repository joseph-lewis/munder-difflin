'use strict';

/**
 * Project validation must PRESERVE the review-gate policy fields across an edit.
 * upsertProject REPLACES the stored project, so if validateProject drops
 * reviewPolicy/reviewMaxRounds an edit silently downgrades an 'every' gate to the
 * default 'smart' (Codex verify P1). These lock that they round-trip + are validated.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { validateProject } = loadTs('src/main/projects.ts');

test('validateProject preserves reviewPolicy + reviewMaxRounds', () => {
  const r = validateProject({ id: 'p1', name: 'P1', reviewerIds: ['r'], reviewPolicy: 'every', reviewMaxRounds: 3 });
  assert.equal(r.ok, true);
  assert.equal(r.value.reviewPolicy, 'every', 'policy survives the edit');
  assert.equal(r.value.reviewMaxRounds, 3, 'budget survives the edit');
});

test('validateProject rejects a bad reviewPolicy', () => {
  const r = validateProject({ id: 'p1', name: 'P1', reviewPolicy: 'sometimes' });
  assert.equal(r.ok, false);
  assert.match(r.error, /reviewPolicy/);
});

test('validateProject rejects a bad reviewMaxRounds', () => {
  assert.equal(validateProject({ id: 'p1', name: 'P1', reviewMaxRounds: -1 }).ok, false);
  assert.equal(validateProject({ id: 'p1', name: 'P1', reviewMaxRounds: 2.5 }).ok, false);
  assert.equal(validateProject({ id: 'p1', name: 'P1', reviewMaxRounds: 99 }).ok, false);
  assert.equal(validateProject({ id: 'p1', name: 'P1', reviewMaxRounds: 0 }).ok, true, '0 rounds is valid (block on first fail)');
});

test('validateProject leaves review fields unset when omitted (back-compat)', () => {
  const r = validateProject({ id: 'p1', name: 'P1' });
  assert.equal(r.ok, true);
  assert.equal(r.value.reviewPolicy, undefined);
  assert.equal(r.value.reviewMaxRounds, undefined);
});
