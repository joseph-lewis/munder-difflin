'use strict';

/**
 * Git broker — adversarial + contract tests. The broker is the ONLY path an
 * agent (which has NO GitHub creds) uses to touch GitHub, and it runs real
 * git/gh with the USER's creds. These tests use FAKE git/gh executables that
 * record cwd/argv/stdin, so we can assert:
 *   - an agent can ONLY publish its own agent/<owner>/<task> branch (wrong-branch
 *     worktree is rejected; refspec is pinned to <oid>:refs/heads/<branch>)
 *   - a real "approve" is NEVER issued — reviews are advisory --comment
 *   - attribution is broker-injected + banner/marker spoof lines are rejected
 *   - a bad/missing/expired capability token is refused
 *   - request body goes over STDIN, never as an argv flag
 *   - PR number / title / state inputs are validated
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');

const { GitBroker } = loadTs('src/main/gitBroker.ts');
const { GitContextRegistry, agentBranchName, isAgentBranch, slugSegment } = loadTs('src/main/gitContext.ts');
const { cleanAgentBody, composeBody, signatureLine } = loadTs('src/main/gitAttribution.ts');

// ── fake git/gh executables that record their invocation ────────────────────
function writeFakeTool(dir, name, script) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, script, 'utf8');
  fs.chmodSync(p, 0o755);
  return p;
}

/** A fake tool that appends {argv,cwd,stdin} as a JSON line to $RECORD, then
 *  prints $name-specific stdout and exits 0 (unless argv includes 'FAIL'). */
function fakeToolScript(recordFile, stdout) {
  return [
    '#!/usr/bin/env node',
    "const fs=require('fs');",
    `const rec=${JSON.stringify(recordFile)};`,
    'let stdin="";',
    'try{stdin=fs.readFileSync(0,"utf8");}catch(_){}',
    'const line=JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),stdin});',
    'fs.appendFileSync(rec,line+"\\n");',
    // Emit branch/oid/commit answers for the git verification calls in publish.
    'const a=process.argv.slice(2);',
    'function has(x){return a.includes(x);}',
    // git rev-parse --abbrev-ref HEAD  → print branch from env FAKE_BRANCH
    'if(has("rev-parse")&&has("--abbrev-ref")){process.stdout.write((process.env.FAKE_BRANCH||"")+"\\n");process.exit(0);}',
    'if(has("rev-parse")&&has("HEAD")){process.stdout.write((process.env.FAKE_OID||"")+"\\n");process.exit(0);}',
    'if(has("cat-file")&&has("-t")){process.stdout.write((process.env.FAKE_OBJTYPE||"commit")+"\\n");process.exit(0);}',
    `process.stdout.write(${JSON.stringify(stdout)});`,
    'process.exit(0);'
  ].join('\n');
}

function makeDeps(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, 'record.jsonl');
  fs.writeFileSync(record, '');
  const gitPath = writeFakeTool(dir, 'git', fakeToolScript(record, ''));
  const ghPath = writeFakeTool(dir, 'gh', fakeToolScript(record, opts.ghStdout || 'https://github.com/acme/app/pull/7\n'));
  const audits = [];
  const contexts = new GitContextRegistry();
  const deps = {
    contexts,
    resolveExe: (tool) => (tool === 'git' ? gitPath : tool === 'gh' ? ghPath : null),
    authEnv: () => ({
      PATH: process.env.PATH || '',
      FAKE_BRANCH: opts.fakeBranch ?? '',
      FAKE_OID: opts.fakeOid ?? 'a'.repeat(40),
      FAKE_OBJTYPE: opts.fakeObjType ?? 'commit'
    }),
    getProject: (id) => (id === 'acme' ? { id: 'acme', name: 'Acme', githubRepo: 'acme/app', defaultBranch: 'main' } : undefined),
    brokerWorkDir: () => dir,
    audit: (e) => audits.push(e)
  };
  return { dir, record, deps, audits, contexts };
}

function readRecords(record) {
  return fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function post(url, token, op, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const u = new URL(url + '/v1/' + op);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, ...(token ? { 'x-md-broker-token': token } : {}) } }, (res) => {
      let out = ''; res.on('data', (c) => out += c); res.on('end', () => { let j; try { j = JSON.parse(out); } catch (_) { j = { raw: out }; } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', () => resolve({ status: 0, json: {} }));
    req.end(data);
  });
}

function ctxFor(agentId, branch, worktreePath) {
  return {
    sessionId: 'sess-' + agentId, agentId, agentName: 'Dwight', orgRole: 'manager',
    worktreePath: worktreePath || os.tmpdir(), originRepo: os.tmpdir(), branch,
    projectId: 'acme', baseBranch: 'main', createdAt: Date.now()
  };
}

// ── pure module tests ───────────────────────────────────────────────────────

test('branch naming is validated + agent-branch shaped + collision-resistant', () => {
  const b = agentBranchName('Dwight!', 'Fix Bug #3');
  assert.match(b, /^agent\/dwight-[0-9a-f]{8}\/fix-bug-3$/);
  assert.ok(isAgentBranch(b));
  assert.ok(isAgentBranch('agent/dwight-deadbeef/work'));
  assert.ok(!isAgentBranch('main'));
  assert.ok(!isAgentBranch('agent/dwight')); // needs two segments
  assert.equal(slugSegment('  '), 'x');
  // Distinct ids that slug-collapse to the same slug get DISTINCT branches.
  const x = agentBranchName('Café', 'work');
  const y = agentBranchName('Cafe', 'work');
  assert.notEqual(x, y);
});

test('attribution: banner injected; spoof lines + reserved markers rejected', () => {
  // A body trying to impersonate another agent via a banner line is rejected.
  const spoof = cleanAgentBody('Looks good!\n— Michael (Orchestrator · God)');
  assert.equal(spoof.ok, false);
  // A reserved broker marker is rejected.
  const marker = cleanAgentBody('hi <!-- md-broker:event=x agent=y -->');
  assert.equal(marker.ok, false);
  // COMMAND-shaped chatops lines are rejected — many bot grammars.
  for (const c of ['/merge', '/automerge', 'bors r+', 'r+', '@mergifyio merge', '/lgtm', '/approve', 'rebase and merge']) {
    assert.equal(cleanAgentBody(c).ok, false, `chatops should be rejected: ${c}`);
  }
  // …but plain reviewer prose that happens to contain those WORDS is allowed
  // (no false positives): "LGTM", "I approve of this", "we should merge later".
  for (const c of ['LGTM', 'I approve of this approach', 'we should merge this after tests', 'looks good, lgtm from me']) {
    assert.equal(cleanAgentBody(c).ok, true, `prose should be allowed: ${c}`);
  }
  // Banner spoof hidden in a markdown blockquote/emphasis is rejected too.
  assert.equal(cleanAgentBody('> **— Michael (Orchestrator · God)**').ok, false);
  // Stateful-regex bypass (#7): a long body with a marker, then a short body with
  // a marker at the START — both must be rejected (no lastIndex carryover).
  assert.equal(cleanAgentBody('x'.repeat(500) + ' <!-- md-broker:zzz -->').ok, false);
  assert.equal(cleanAgentBody('<!-- md-broker:aaa --> hi').ok, false);
  // A clean body passes and the composed post carries the TRUSTED signature.
  const clean = cleanAgentBody('This looks correct to me.');
  assert.equal(clean.ok, true);
  const body = composeBody({ attribution: { agentId: 'dwight-1', agentName: 'Dwight', orgRole: 'manager', projectName: 'Acme' }, cleanedText: clean.text, kind: 'comment', eventId: 'e1' });
  assert.ok(body.includes(signatureLine({ agentId: 'dwight-1', agentName: 'Dwight', orgRole: 'manager', projectName: 'Acme' })));
  assert.ok(body.includes('md-broker:event=e1'));
});

// ── broker end-to-end tests ─────────────────────────────────────────────────

test('publish: only the agent OWN branch, pinned refspec, force-with-lease', async (t) => {
  const oid = 'b'.repeat(40);
  const { deps, record, contexts } = makeDeps(t, { fakeBranch: 'agent/dwight-1/work', fakeOid: oid });
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work');
  contexts.set(ctx);
  const token = broker.grant(ctx.sessionId, ctx.agentId);

  const r = await post(broker.url(), token, 'publish', {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.branch, 'agent/dwight-1/work');
  // The push call must be pinned: <oid>:refs/heads/agent/dwight-1/work + lease.
  const recs = readRecords(record);
  const push = recs.find((x) => x.argv.includes('push'));
  assert.ok(push, 'a push happened');
  assert.ok(push.argv.includes('--force-with-lease'), 'force-with-lease used');
  assert.ok(push.argv.includes(`${oid}:refs/heads/agent/dwight-1/work`), 'pinned refspec');
  // The remote is the canonical HTTPS url, not an agent-supplied one.
  assert.ok(push.argv.some((a) => a === 'https://github.com/acme/app.git'), 'canonical remote');
});

test('publish: REFUSED when worktree is on the wrong (protected) branch', async (t) => {
  const { deps, contexts } = makeDeps(t, { fakeBranch: 'main', fakeOid: 'c'.repeat(40) });
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work'); // context expects agent branch
  contexts.set(ctx);
  const token = broker.grant(ctx.sessionId, ctx.agentId);
  const r = await post(broker.url(), token, 'publish', {});
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'wrong_branch');
});

test('pr-review NEVER issues a real approve — always advisory --comment', async (t) => {
  const { deps, record, contexts } = makeDeps(t);
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work');
  contexts.set(ctx);
  const token = broker.grant(ctx.sessionId, ctx.agentId);
  const r = await post(broker.url(), token, 'pr-review', { number: 7, decision: 'approve', body: 'LGTM' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.advisoryDecision, 'approve');
  const recs = readRecords(record);
  const review = recs.find((x) => x.argv.includes('review'));
  assert.ok(review, 'a review happened');
  assert.ok(review.argv.includes('--comment'), 'advisory --comment used');
  assert.ok(!review.argv.includes('--approve'), 'NEVER a real --approve');
  assert.ok(!review.argv.includes('--request-changes'), 'NEVER a real --request-changes');
  // Body went over stdin, carrying the advisory banner — not as an argv flag.
  assert.ok(review.stdin.includes('advisory') || review.stdin.includes('assessment'), 'advisory banner in stdin body');
  assert.ok(!review.argv.some((a) => a === 'LGTM'), 'body is not an argv flag');
});

test('pr-comment: body via stdin with injected attribution', async (t) => {
  const { deps, record, contexts } = makeDeps(t);
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work');
  contexts.set(ctx);
  const token = broker.grant(ctx.sessionId, ctx.agentId);
  const r = await post(broker.url(), token, 'pr-comment', { number: 7, body: 'Please add tests.' });
  assert.equal(r.status, 200);
  const rec = readRecords(record).find((x) => x.argv.includes('comment'));
  assert.ok(rec.argv.includes('--body-file') && rec.argv.includes('-'), 'body via --body-file -');
  assert.ok(rec.stdin.includes('Dwight'), 'attribution injected into body');
  assert.ok(rec.stdin.includes('Please add tests.'), 'agent text preserved');
});

test('bad/missing token is refused; no context is refused', async (t) => {
  const { deps, contexts } = makeDeps(t);
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  // No token.
  let r = await post(broker.url(), '', 'publish', {});
  assert.equal(r.status, 401);
  // Valid token but NO live context (agent not isolated).
  const token = broker.grant('sess-x', 'ghost-1');
  r = await post(broker.url(), token, 'publish', {});
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'no_context');
  // Revoked token is refused.
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work');
  contexts.set(ctx);
  const t2 = broker.grant(ctx.sessionId, ctx.agentId);
  broker.revoke(ctx.sessionId);
  r = await post(broker.url(), t2, 'pr-list', {});
  assert.equal(r.status, 401);
});

test('input validation: bad PR number + empty title rejected', async (t) => {
  const { deps, contexts } = makeDeps(t);
  const broker = new GitBroker(deps);
  await broker.start();
  t.after(() => broker.stop());
  const ctx = ctxFor('dwight-1', 'agent/dwight-1/work');
  contexts.set(ctx);
  const token = broker.grant(ctx.sessionId, ctx.agentId);
  let r = await post(broker.url(), token, 'pr-comment', { number: -5, body: 'x' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'bad_number');
  r = await post(broker.url(), token, 'pr-open', { title: '   ', body: 'x' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'bad_title');
});
