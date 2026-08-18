'use strict';
/**
 * Progress-fingerprint tests (Homer stall-detection port). Covers:
 *   1. the pure mutation-attempt classifiers (tool + shell), repo-scoped;
 *   2. the pure observation reducer truth table;
 *   3. a REAL temp git repo end-to-end: baseline → edit → commit-only → clean,
 *      proving the fingerprint is content-sensitive AND commit-sensitive, and that
 *      the tracker's single-flight + mutation-gen bookkeeping yield the right
 *      RepoProgress across beats.
 *
 * progressFingerprint.ts imports only node builtins, so it transpiles standalone.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');

const SRC = path.join(__dirname, '..', 'src', 'main', 'progressFingerprint.ts');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pfp-'));
const js = ts.transpileModule(fs.readFileSync(SRC, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;
fs.writeFileSync(path.join(out, 'pfp.js'), js, 'utf8');
const mod = require(path.join(out, 'pfp.js'));
const {
  normalizeToolName, isMutatingTool, shellAttemptsMutation, toolAttemptsRepoMutation,
  reduceObservation, computeFingerprint, ProgressTracker
} = mod;

let failures = 0;
function test(name, fn) {
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ok  ${name}`))
    .catch((e) => { failures++; console.error(`FAIL  ${name}\n      ${e.stack || e.message}`); });
}
// Ensure we exit non-zero if anything failed, after the microtask queue drains.
process.on('beforeExit', () => process.exit(failures ? 1 : 0));

const ROOT = '/repo';

// ── 1. tool-name normalization + mutating-tool detection ─────────────────────

test('normalizeToolName strips namespaced/MCP prefixes', () => {
  assert.equal(normalizeToolName('mcp__fs__write_file'), 'write_file');
  assert.equal(normalizeToolName('filesystem.str_replace_editor'), 'str_replace_editor');
  assert.equal(normalizeToolName('Edit'), 'Edit');
  assert.equal(normalizeToolName(undefined), '');
});

test('isMutatingTool recognizes file writers across CLIs, rejects reads', () => {
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'write_file', 'apply_patch', 'mcp__fs__str_replace_editor']) {
    assert.equal(isMutatingTool(t), true, `${t} should be mutating`);
  }
  for (const t of ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'WebFetch', undefined]) {
    assert.equal(isMutatingTool(t), false, `${t} should NOT be mutating`);
  }
});

// ── 2. shell mutation classifier (high-confidence only) ──────────────────────

test('shellAttemptsMutation: high-confidence writes → true', () => {
  const yes = [
    'echo hi > file.txt',
    'cat x >> log',
    'cd sub && printf y > out',
    'tee config < in',
    'sed -i "s/a/b/" f.js',
    'perl -i -pe "s/x/y/" f',
    'touch newfile',
    'mkdir dir',
    'cp a b', 'mv a b', 'rm -rf build',
    'git add -A', 'git commit -m x', 'git checkout .', 'git reset --hard', 'git apply p.patch'
  ];
  for (const c of yes) assert.equal(shellAttemptsMutation(c), true, `should be mutating: ${c}`);
});

test('shellAttemptsMutation: read-only / non-tree commands → false', () => {
  const no = [
    'npm test', 'npm run build', 'ls -la', 'cat file.txt', 'grep -r foo .',
    'git status', 'git log --oneline', 'git diff', 'echo hello',
    'node script.js 2>&1', 'python -c "print(1)"', 'curl https://x', 'echo x > /dev/null',
    'command 2>&1 | tee /dev/stderr'.replace('tee /dev/stderr', 'cat')  // pure read pipe
  ];
  for (const c of no) assert.equal(shellAttemptsMutation(c), false, `should NOT be mutating: ${c}`);
});

test('shellAttemptsMutation: /dev/null redirection is not a tree mutation', () => {
  assert.equal(shellAttemptsMutation('make 2> /dev/null'), false);
  assert.equal(shellAttemptsMutation('foo > /dev/null 2>&1'), false);
});

// Codex R2 P2: shell writes OUTSIDE the worktree root must not count as repo
// mutations (else repeated external writes over an unchanged tree fake a stall).
test('shellAttemptsMutation: writes OUTSIDE root are not repo mutations (root-scoped)', () => {
  const root = '/repo';
  // Absolute targets outside root → NOT a repo mutation.
  assert.equal(shellAttemptsMutation('echo x > /tmp/cache', root), false, 'redirect to /tmp');
  assert.equal(shellAttemptsMutation('touch /tmp/x', root), false, 'touch /tmp');
  assert.equal(shellAttemptsMutation('cd /tmp && mkdir work', root), false, 'cd /tmp then mkdir');
  assert.equal(shellAttemptsMutation('rm -rf /var/log/foo', root), false, 'rm outside root');
  // Absolute target INSIDE root, or relative (→ resolved under root) → still counts.
  assert.equal(shellAttemptsMutation('echo x > /repo/out.txt', root), true, 'redirect inside root');
  assert.equal(shellAttemptsMutation('touch /repo/newfile', root), true, 'touch inside root');
  assert.equal(shellAttemptsMutation('echo x > out.txt', root), true, 'relative redirect → in root');
  assert.equal(shellAttemptsMutation('touch newfile', root), true, 'relative touch → in root');
  // With NO root context, behaviour is unchanged (assume in-repo).
  assert.equal(shellAttemptsMutation('echo x > /tmp/cache'), true, 'no root → assume in-repo');
});

// Codex R2 round-2 P2: quote-awareness + multi-target redirects + git/cp scoping.
test('shellAttemptsMutation: quote-aware + git/cp scoping (round-2)', () => {
  const root = '/repo';
  // A `>` INSIDE quotes is NOT a redirect (false-positive fix).
  assert.equal(shellAttemptsMutation("node -e 'console.log(2 > 1)'", root), false, 'quoted > is not a redirect');
  assert.equal(shellAttemptsMutation('grep "a > b" file', root), false, 'quoted > in grep arg');
  // A real `> out` is not masked by a sibling `2>/dev/null`.
  assert.equal(shellAttemptsMutation('foo > out.txt 2>/dev/null', root), true, 'real redirect beside /dev/null');
  // `cp <external-source> <relative-dest>` → dest resolves under root → repo write.
  assert.equal(shellAttemptsMutation('cp /tmp/in out.txt', root), true, 'cp external→in-root dest');
  // `cp <external-source> <external-dest>` → not a repo write.
  assert.equal(shellAttemptsMutation('cp /tmp/in /var/out', root), false, 'cp external→external');
  // `git apply /tmp/p.patch` patches the WORKTREE (patch path is a source) → repo write.
  assert.equal(shellAttemptsMutation('git apply /tmp/p.patch', root), true, 'git apply patches the repo');
  // git run in an external cwd is not this repo.
  assert.equal(shellAttemptsMutation('cd /other && git commit -m x', root), false, 'git in external cwd');
});

// ── 3. repo-scoped tool attempt classification ───────────────────────────────

test('toolAttemptsRepoMutation: file edit INSIDE repo → true', () => {
  assert.equal(toolAttemptsRepoMutation('Edit', { file_path: '/repo/src/a.ts' }, ROOT), true);
  assert.equal(toolAttemptsRepoMutation('Write', { path: 'src/b.ts' }, ROOT), true); // relative → resolved under root
});

test('toolAttemptsRepoMutation: file edit OUTSIDE repo → false', () => {
  assert.equal(toolAttemptsRepoMutation('Edit', { file_path: '/other/x.ts' }, ROOT), false);
  assert.equal(toolAttemptsRepoMutation('Write', { file_path: '/tmp/scratch' }, ROOT), false);
});

test('toolAttemptsRepoMutation: mutating tool with NO path → true (assume in-repo)', () => {
  assert.equal(toolAttemptsRepoMutation('Edit', {}, ROOT), true);
});

test('toolAttemptsRepoMutation: shell mutating command → true; read-only → false', () => {
  assert.equal(toolAttemptsRepoMutation('Bash', { command: 'echo x > f' }, ROOT), true);
  assert.equal(toolAttemptsRepoMutation('Bash', { command: 'npm test' }, ROOT), false);
  assert.equal(toolAttemptsRepoMutation('Read', { file_path: '/repo/a' }, ROOT), false); // read tool
});

// ── 4. observation reducer truth table ───────────────────────────────────────

test('reduceObservation: full truth table', () => {
  const ok = (hash) => ({ hash, status: 'ok' });
  // status !== ok → unknown (regardless of prev/mutation)
  assert.equal(reduceObservation('x', { hash: null, status: 'error' }, true), 'unknown');
  assert.equal(reduceObservation('x', { hash: null, status: 'timeout' }, false), 'unknown');
  // first measurement (prev null/undefined) → baseline
  assert.equal(reduceObservation(null, ok('h1'), true), 'baseline');
  assert.equal(reduceObservation(undefined, ok('h1'), false), 'baseline');
  // changed hash → changed
  assert.equal(reduceObservation('h1', ok('h2'), true), 'changed');
  assert.equal(reduceObservation('h1', ok('h2'), false), 'changed');
  // unchanged + mutation attempted → stall evidence
  assert.equal(reduceObservation('h1', ok('h1'), true), 'unchanged_after_mutation');
  // unchanged + NO mutation → neutral
  assert.equal(reduceObservation('h1', ok('h1'), false), 'neutral');
});

// ── 5. real git repo end-to-end ──────────────────────────────────────────────

function git(repo, args) {
  execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } });
}
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfp-git-'));
  git(dir, ['init', '-q']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  return dir;
}

test('computeFingerprint: clean tree is stable, edits/staging/commits move it', async () => {
  const repo = makeRepo();
  const fp = () => computeFingerprint(repo);

  const clean1 = await fp();
  assert.equal(clean1.status, 'ok');
  const clean2 = await fp();
  assert.equal(clean2.hash, clean1.hash, 'clean tree fingerprint is stable across calls');

  // Edit a tracked file → fingerprint MUST change (content-sensitive).
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello world\n');
  const edited = await fp();
  assert.equal(edited.status, 'ok');
  assert.notEqual(edited.hash, clean1.hash, 'a tracked-file edit changes the fingerprint');

  // Edit the SAME dirty file again → still changes (this is what diff --stat alone misses).
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello there world\n');
  const edited2 = await fp();
  assert.notEqual(edited2.hash, edited.hash, 'a further edit to an already-dirty file changes the fingerprint');

  // Untracked file → changes.
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new\n');
  const untracked = await fp();
  assert.notEqual(untracked.hash, edited2.hash, 'an untracked file changes the fingerprint');

  // Commit everything → clean tree again, but HEAD advanced → MUST differ from the
  // original clean fingerprint (commit-only progress is real progress).
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'work']);
  const committed = await fp();
  assert.equal(committed.status, 'ok');
  assert.notEqual(committed.hash, clean1.hash, 'a commit (clean→clean) still moves the fingerprint via HEAD OID');
});

// Codex R2 P2: a path containing spaces must be parsed intact (fixed-field
// porcelain-v2 parse), so further edits to that file keep moving the fingerprint.
test('computeFingerprint: paths with SPACES are content-tracked (not truncated)', async () => {
  const repo = makeRepo();
  const fp = () => computeFingerprint(repo);
  const spaced = path.join(repo, 'my notes v2.txt');

  // Untracked file with spaces in its name.
  fs.writeFileSync(spaced, 'one\n');
  const a = await fp();
  assert.equal(a.status, 'ok');

  // Edit that same spaced file → fingerprint MUST move. If the porcelain path were
  // truncated to "v2.txt", the read would hash a nonexistent path and the edit would
  // be invisible → a false stall.
  fs.writeFileSync(spaced, 'one two three\n');
  const b = await fp();
  assert.notEqual(b.hash, a.hash, 'editing a spaced-name file must change the fingerprint');

  // Stage it (tracked, renamed-safe path) then edit again → still moves.
  git(repo, ['add', '--', 'my notes v2.txt']);
  const c = await fp();
  assert.notEqual(c.hash, b.hash, 'staging the spaced file moves the fingerprint (XY metadata)');
  fs.writeFileSync(spaced, 'one two three four\n');
  const d = await fp();
  assert.notEqual(d.hash, c.hash, 'editing a staged spaced file still moves the fingerprint');
});

// Codex R2 P2: a pure `git add` (stage) with identical content/paths/HEAD must move
// the fingerprint via folded XY status metadata — else staging reads as a false stall.
test('computeFingerprint: staging an unchanged file moves the fingerprint (XY metadata)', async () => {
  const repo = makeRepo();
  const fp = () => computeFingerprint(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'staged content\n');
  const dirty = await fp();
  git(repo, ['add', '-A']);            // stage: same path, same bytes, same HEAD
  const staged = await fp();
  assert.notEqual(staged.hash, dirty.hash, 'staging (XY worktree→index) must move the fingerprint');
});

// Codex R2 P2: SampleResult carries the runtime id so the beat can reject a result
// whose runtime no longer owns the agent.
test('ProgressTracker.sample: result carries the sampled runtimeId', async () => {
  const repo = makeRepo();
  const tr = new ProgressTracker();
  const [r] = await tr.sample([{ agentId: 'agentX', root: repo, runtimeId: 'rt-abc' }]);
  assert.equal(r.runtimeId, 'rt-abc', 'sample result must echo the runtime it measured');
  assert.equal(r.agentId, 'agentX');
});

// Codex R2 round-2 P2: a dirty symlink is hashed by its TARGET path (lstat/readlink),
// not by following it — retargeting between equal-content files must move the hash.
test('computeFingerprint: symlink is hashed by target, not followed', async () => {
  if (process.platform === 'win32') return; // symlinks need privilege on Windows
  const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'x'), 'same\n');
  fs.writeFileSync(path.join(repo, 'y'), 'same\n'); // identical content to x
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'xy']);
  const link = path.join(repo, 'link');
  fs.symlinkSync('x', link);                       // untracked symlink → x
  const a = await computeFingerprint(repo);
  fs.unlinkSync(link); fs.symlinkSync('y', link);  // retarget to y (same bytes)
  const b = await computeFingerprint(repo);
  assert.notEqual(b.hash, a.hash, 'retargeting a symlink to an equal-content file must move the fingerprint');
});

// Codex R2 round-2 P2: a NON-USABLE sample (timeout/error) must NOT consume the
// mutation-attempt window, so a transient git hiccup can't erase a genuine stall.
test('ProgressTracker: a failed sample does not consume the attempt window', async () => {
  const repo = makeRepo();
  const tr = new ProgressTracker();
  const A = 'agentFail';
  await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]); // baseline
  tr.recordMutationAttempt(A, 'rt1');
  // Break git at the SAME root for ONE beat (rename .git) → status error → 'unknown'
  // (non-usable). Root is unchanged, so this exercises the failed-sample carry path,
  // not a root-change reset.
  const gitdir = path.join(repo, '.git');
  const stash = path.join(repo, '.git-away');
  fs.renameSync(gitdir, stash);
  const [rBad] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(rBad.repoProgress, 'unknown', `broken-git sample is unknown; got ${rBad.repoProgress}`);
  fs.renameSync(stash, gitdir); // restore git
  // No NEW attempt: the carried attempt must STILL count against the restored tree.
  const [rGood] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(rGood.repoProgress, 'unchanged_after_mutation',
    `failed sample must not erase the pending attempt; got ${rGood.repoProgress}`);
});

test('computeFingerprint: non-git dir → not-git status (→ unknown for the breaker)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfp-nogit-'));
  const fp = await computeFingerprint(dir);
  assert.equal(fp.hash, null);
  assert.equal(fp.status, 'not-git');
});

test('ProgressTracker: baseline → unchanged_after_mutation → changed across beats', async () => {
  const repo = makeRepo();
  const tr = new ProgressTracker();
  const A = 'agent1';

  // Beat 1: first measurement → baseline.
  let [r1] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r1.repoProgress, 'baseline', `got ${r1.repoProgress}`);

  // Worker "attempts a mutation" but the tree does NOT change → unchanged_after_mutation.
  tr.recordMutationAttempt(A, 'rt1');
  let [r2] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r2.repoProgress, 'unchanged_after_mutation', `got ${r2.repoProgress}`);

  // Another attempt, still no change → unchanged_after_mutation again.
  tr.recordMutationAttempt(A, 'rt1');
  let [r3] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r3.repoProgress, 'unchanged_after_mutation', `got ${r3.repoProgress}`);

  // Now actually change the tree AND attempt → changed (progress).
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed now\n');
  tr.recordMutationAttempt(A, 'rt1');
  let [r4] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r4.repoProgress, 'changed', `got ${r4.repoProgress}`);

  // No mutation attempted, no change → neutral.
  let [r5] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r5.repoProgress, 'neutral', `got ${r5.repoProgress}`);
});

// Codex R2 P2: a mutation attempt recorded DURING the git await belongs to the NEXT
// window (it happened after `git status` snapshotted the tree), not the current one.
test('ProgressTracker: mid-sample mutation attempt is attributed to the NEXT window', async () => {
  const repo = makeRepo();
  const tr = new ProgressTracker();
  const A = 'agentMid';
  // Beat 1: baseline (no prior).
  await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);

  // Start beat 2's sample but inject an attempt WHILE it is in flight. We await the
  // sample promise only after recording, so the attempt lands during the async gap.
  const p = tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  tr.recordMutationAttempt(A, 'rt1');   // mid-sample attempt
  const [r2] = await p;
  // The tree didn't change AND the attempt post-dates the tree snapshot → this window
  // must NOT be a stall; it should read neutral (unchanged, no attempt in-window).
  assert.equal(r2.repoProgress, 'neutral', `mid-sample attempt must not fake a stall this window; got ${r2.repoProgress}`);

  // Beat 3: no NEW attempt, tree still unchanged, but the carried-over attempt from
  // beat 2 now belongs to THIS window → unchanged_after_mutation (not lost).
  const [r3] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rt1' }]);
  assert.equal(r3.repoProgress, 'unchanged_after_mutation', `carried attempt must count next window; got ${r3.repoProgress}`);
});

test('ProgressTracker: forget is runtime-guarded (stale teardown cannot wipe newer session)', async () => {
  const repo = makeRepo();
  const tr = new ProgressTracker();
  const A = 'agent1';
  await tr.sample([{ agentId: A, root: repo, runtimeId: 'rtNEW' }]); // establish state under rtNEW
  tr.forget(A, 'rtOLD');  // a stale teardown for an OLD runtime → must be a no-op
  // State survived: next sample sees a prior baseline (not a fresh 'baseline').
  tr.recordMutationAttempt(A, 'rtNEW');
  const [r] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rtNEW' }]);
  assert.equal(r.repoProgress, 'unchanged_after_mutation', `stale forget must not reset state; got ${r.repoProgress}`);
  // A matching-runtime forget DOES clear.
  tr.forget(A, 'rtNEW');
  const [r2] = await tr.sample([{ agentId: A, root: repo, runtimeId: 'rtNEW' }]);
  assert.equal(r2.repoProgress, 'baseline', `matching forget resets to baseline; got ${r2.repoProgress}`);
});
