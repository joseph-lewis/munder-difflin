'use strict';

// Free Flow provider default flipped 'groq' → 'local' (local-first). This tests
// the PURE migration decision (resolveFreeflowProviderMigration) that protects an
// existing Groq-only install from silently losing dictation when the default
// changes. The decision is extracted from readConfig so it needs no Electron stub.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { resolveFreeflowProviderMigration } = loadTs('src/main/config.ts');

test('explicit on-disk provider always wins (no migration override)', () => {
  // rawHadProvider === true ⇒ null == "leave the explicit choice alone",
  // regardless of whether a Groq key is present.
  assert.equal(resolveFreeflowProviderMigration(true, true), null);
  assert.equal(resolveFreeflowProviderMigration(true, false), null);
});

test('existing install, no provider set, HAS Groq key → pinned to groq', () => {
  // Preserve a previously-working cloud dictation setup: an install that had a key
  // and relied on the old implicit 'groq' default must not silently break.
  assert.equal(resolveFreeflowProviderMigration(false, true), 'groq');
});

test('existing install, no provider set, NO Groq key → adopts local default', () => {
  // No key means cloud dictation never worked here anyway; adopt local-first.
  assert.equal(resolveFreeflowProviderMigration(false, false), 'local');
});

test('new install (no provider, no key) → local (local-first default)', () => {
  // A genuinely fresh install has neither a provider nor a key; it should default
  // to on-device transcription so audio never leaves the machine.
  assert.equal(resolveFreeflowProviderMigration(false, false), 'local');
});

test('decision is a pure total function over its two booleans', () => {
  // Exhaustive truth table — documents the full contract and guards against a
  // regression that would, say, upload audio for a keyless install.
  const table = [
    [true, true, null],
    [true, false, null],
    [false, true, 'groq'],
    [false, false, 'local']
  ];
  for (const [rawHadProvider, hasGroqKey, expected] of table) {
    assert.equal(
      resolveFreeflowProviderMigration(rawHadProvider, hasGroqKey),
      expected,
      `rawHadProvider=${rawHadProvider} hasGroqKey=${hasGroqKey}`
    );
  }
});
