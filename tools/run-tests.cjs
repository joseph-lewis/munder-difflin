'use strict';

/**
 * Whole-suite test runner — ONE process per test file.
 *
 * Why not `node --test test/*.test.cjs`? Our tests load `.ts` sources through
 * `test/load-ts.cjs`, which keeps a module-level compile+instance cache. Running
 * every file in a SINGLE `node --test` process makes them share those cached
 * module instances (and their mutable module-level state), so a value set by one
 * file can leak into another and cause spurious failures that never reproduce
 * when the file is run on its own. Isolating each file in its own child process
 * gives every test a clean module graph — matching how each file behaves when run
 * individually (all green).
 *
 * Usage: `npm test` (all) — exit non-zero if any file fails.
 */

const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const testDir = join(__dirname, '..', 'test');
const files = readdirSync(testDir)
  .filter((f) => f.endsWith('.test.cjs'))
  .sort();

let failed = 0;
const failures = [];
for (const f of files) {
  const res = spawnSync(process.execPath, ['--test', join('test', f)], {
    stdio: 'inherit',
    cwd: join(__dirname, '..')
  });
  if (res.status !== 0) {
    failed += 1;
    failures.push(f);
  }
}

console.log(`\n=== suite: ${files.length - failed}/${files.length} files passed ===`);
if (failures.length) {
  console.log('FAILED files:\n  ' + failures.join('\n  '));
  process.exit(1);
}
