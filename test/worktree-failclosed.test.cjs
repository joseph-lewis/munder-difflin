'use strict';

/**
 * Fail-CLOSED git worktree isolation — a security regression guard.
 *
 * The gate ("agents can't push to main") assumes an isolated agent NEVER sits on
 * the protected branch. The prior addWorktree fell back to checking out the BASE
 * branch when the agent/<id> branch already existed (a respawn) — putting the
 * agent's cwd ON main, so `git push` there targeted main. These tests lock:
 *   - first spawn creates a fresh agent/<slug> branch off base
 *   - a respawn (branch already exists) RE-ATTACHES to that same agent/<slug>
 *     branch and NEVER lands on base
 *   - the worktree's checked-out branch is the agent branch, not base
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');

const { addWorktree, removeWorktree } = loadTs('src/main/git.ts');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  }).trim();
}

function tmpRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'init']);
  return dir;
}

function branchOf(wtPath) {
  return git(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
}

test('first spawn creates a fresh agent/<slug> branch off base', (t) => {
  const repo = tmpRepo(t);
  const wt = path.join(repo, '..', path.basename(repo) + '-wt-dwight');
  t.after(() => { try { removeWorktree(repo, wt); } catch { /* ignore */ } fs.rmSync(wt, { recursive: true, force: true }); });

  return addWorktree(repo, wt, 'main').then((r) => {
    assert.equal(r.ok, true, 'worktree created');
    assert.equal(r.branch, 'agent/' + path.basename(wt).toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
    assert.equal(branchOf(wt), r.branch, 'checked out the agent branch');
    assert.notEqual(branchOf(wt), 'main', 'must NOT be on base branch');
  });
});

test('respawn re-attaches to the SAME agent branch, never base', async (t) => {
  const repo = tmpRepo(t);
  const wt = path.join(repo, '..', path.basename(repo) + '-wt-jim');
  t.after(() => { try { removeWorktree(repo, wt); } catch { /* ignore */ } fs.rmSync(wt, { recursive: true, force: true }); });

  const r1 = await addWorktree(repo, wt, 'main');
  assert.equal(r1.ok, true);
  const agentBranch = r1.branch;

  // Make a commit ON the agent branch so we can prove re-attach keeps its history.
  fs.writeFileSync(path.join(wt, 'work.txt'), 'agent work\n');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-qm', 'agent commit']);
  const agentTip = git(wt, ['rev-parse', 'HEAD']);

  // Simulate a respawn: remove the worktree dir (branch persists), then add again.
  await removeWorktree(repo, wt);
  const r2 = await addWorktree(repo, wt, 'main');
  assert.equal(r2.ok, true, 'respawn re-attaches');
  assert.equal(r2.branch, agentBranch, 'same agent branch');
  assert.equal(branchOf(wt), agentBranch, 'checked out the agent branch, not base');
  assert.notEqual(branchOf(wt), 'main', 'must NOT fall back to base branch');
  // Re-attach preserves the agent branch tip (its un-integrated / would-be-PR work).
  assert.equal(git(wt, ['rev-parse', 'HEAD']), agentTip, 're-attach keeps agent branch history');
});

test('addWorktree fails closed when the path is occupied by a non-branch conflict', async (t) => {
  const repo = tmpRepo(t);
  const wt = path.join(repo, '..', path.basename(repo) + '-wt-oscar');
  // Occupy the target path with a plain file so `worktree add` cannot use it and
  // the branch does NOT pre-exist → must FAIL, not silently check out base.
  fs.writeFileSync(wt, 'occupied\n');
  t.after(() => { fs.rmSync(wt, { recursive: true, force: true }); });

  const r = await addWorktree(repo, wt, 'main');
  assert.equal(r.ok, false, 'must fail closed (no base-branch fallback)');
  assert.ok(r.error && /failed/i.test(r.error), 'reports an error');
});
