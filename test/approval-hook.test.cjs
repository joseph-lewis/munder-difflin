'use strict';

/**
 * Feature A — HookServer approval branch (integration over the real Unix socket).
 *
 * Drives the actual HookServer.handle path by connecting to its socket like the
 * shim does, and asserts the deny-and-resteer + one-shot-grant contract:
 *   - an UNATTENDED worker calling a policy tool → PreToolUse permissionDecision:'deny'
 *   - after grantOnce for that exact call → the SAME call falls through (allow, {})
 *   - a DIFFERENT input for the same tool is still denied
 *   - an attended (non-bypass) runtime is never gated
 * Also unit-tests the bounded, control-stripped approvalPreview.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { HookServer, approvalPreview, fullInputForApproval } = loadTs('src/main/hooks.ts');
const { ControlRegistry, canonicalInputHash } = loadTs('src/main/control.ts');

// ─── approvalPreview ─────────────────────────────────────────────────────────

test('approvalPreview surfaces the meaningful field per tool, stripped + bounded', () => {
  assert.equal(approvalPreview('Bash', { command: 'ls -la' }), 'ls -la');
  assert.equal(approvalPreview('WebFetch', { url: 'https://x.test' }), 'https://x.test');
  assert.equal(approvalPreview('Edit', { file_path: '/a/b.ts' }), '/a/b.ts');
  // control chars are REMOVED (not spaced), surrounding whitespace collapsed
  assert.equal(approvalPreview('Bash', { command: 'a\u0000b\t\tc' }), 'ab c');
  // long input capped with an ellipsis
  const long = approvalPreview('Bash', { command: 'x'.repeat(1000) });
  assert.ok(long.length <= 301 && long.endsWith('…'), 'preview capped');
});

test('fullInputForApproval pretty-prints the FULL input and flags truncation (Codex R3)', () => {
  const small = fullInputForApproval({ command: 'ls -la', flag: true });
  assert.equal(small.truncated, false);
  assert.match(small.json, /"command": "ls -la"/);
  assert.match(small.json, /"flag": true/);
  // A payload past the cap is truncated + flagged (so the confirm dialog warns),
  // and the marker fits INSIDE the cap (Codex R4 nit — no 8014-char overflow).
  const big = fullInputForApproval({ content: 'x'.repeat(20000) }, 8000);
  assert.equal(big.truncated, true);
  assert.ok(big.json.length <= 8000, `bounded within cap, got ${big.json.length}`);
  assert.match(big.json, /\[truncated\]$/);
});

test('fullInputForApproval flags inputs JSON cannot render faithfully (Codex R4 P1)', () => {
  // -0 / NaN / Infinity / undefined / bigint all LOSE info through JSON — the human
  // must be warned rather than shown a misleading exact input.
  assert.equal(fullInputForApproval({ a: -0 }).truncated, true);
  assert.equal(fullInputForApproval({ a: NaN }).truncated, true);
  assert.equal(fullInputForApproval({ a: Infinity }).truncated, true);
  assert.equal(fullInputForApproval({ a: undefined }).truncated, true);
  assert.equal(fullInputForApproval({ a: 10n }).truncated, true);
  assert.equal(fullInputForApproval({ a: [{ b: NaN }] }).truncated, true, 'nested too');
  // A cyclic / unstringifiable root yields a best-effort render, flagged truncated.
  const cyc = {}; cyc.self = cyc;
  const r = fullInputForApproval(cyc);
  assert.equal(r.truncated, true);
  // A clean input is NOT flagged.
  assert.equal(fullInputForApproval({ a: 1, b: 'ok', c: [1, 2, 3] }).truncated, false);
});

// ─── socket-driven handle() ──────────────────────────────────────────────────

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'md-apr-hook-'));
}

// A minimal HiveManager stub: only the surface HookServer touches on this path.
function stubHive(sock) {
  return {
    sockPath: () => sock,
    isProtectedLedgerEdit: () => false,
    isGod: () => false,
    agentName: () => 'Worker',
    rosterContext: () => null,
    recordSession: () => {},
    // Anything else the handler might defensively call:
    displayName: () => 'Worker'
  };
}

/** Send one hook payload to the server socket and resolve its JSON reply. */
function callHook(sock, payload) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock, () => c.write(JSON.stringify(payload) + '\n'));
    let buf = '';
    c.on('data', (d) => { buf += d; });
    c.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch (e) { reject(e); } });
    c.on('error', reject);
    setTimeout(() => reject(new Error('hook timeout')), 3000).unref?.();
  });
}

test('unattended worker: policy tool is denied, then a grant lets the EXACT call through', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  const control = new ControlRegistry();
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), control);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  // Seed an unattended runtime that gates Bash.
  control.setRuntime('w1', 'rt1', true, ['Bash']);
  const input = { command: 'rm -rf build' };

  // 1) First PreToolUse → DENY. (runtime_id must match the seeded runtime.)
  const r1 = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w1', runtime_id: 'rt1', tool_name: 'Bash', tool_input: input });
  assert.equal(r1?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(r1.hookSpecificOutput.permissionDecisionReason, /HUMAN APPROVAL|approval/i);
  assert.equal(control.listPendingApprovals().length, 1, 'a pending request was parked');

  // 2) Human approves that exact call.
  const req = control.listPendingApprovals()[0];
  assert.equal(control.grantOnce('w1', req.requestId).ok, true);

  // 3) Same call now falls through (allow → empty object, no deny).
  const r2 = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w1', runtime_id: 'rt1', tool_name: 'Bash', tool_input: input });
  assert.ok(!r2?.hookSpecificOutput || r2.hookSpecificOutput.permissionDecision !== 'deny', 'granted call is allowed');

  // 4) A DIFFERENT input for the same tool is still denied.
  const r3 = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w1', runtime_id: 'rt1', tool_name: 'Bash', tool_input: { command: 'echo other' } });
  assert.equal(r3?.hookSpecificOutput?.permissionDecision, 'deny', 'a different call is not covered by the spent grant');
});

test('a hook with a STALE/missing runtime_id fails closed and touches no state', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  const control = new ControlRegistry();
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), control);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  control.setRuntime('w1', 'rt-current', true, ['Bash']);
  // A delayed old shim carrying the PRIOR runtime id → deny, but NO pending opened.
  const stale = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w1', runtime_id: 'rt-old', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(stale?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(control.listPendingApprovals().length, 0, 'a stale-runtime hook must not open a request');
  // Missing runtime id → also denied.
  const missing = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w1', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.equal(missing?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(control.listPendingApprovals().length, 0);
});

test('attended (non-bypass) runtime is never gated', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  const control = new ControlRegistry();
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), control);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  control.setRuntime('att', 'rt1', false, ['Bash']); // unattended=false
  const r = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'att', runtime_id: 'rt1', tool_name: 'Bash', tool_input: { command: 'ls' } });
  assert.ok(!r?.hookSpecificOutput || r.hookSpecificOutput.permissionDecision !== 'deny', 'attended run is not gated');
  assert.equal(control.listPendingApprovals().length, 0);
});

test('a handler exception on a gated PreToolUse fails CLOSED (deny), not open (Codex R2 P1-3)', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  // A control stub that CLASSIFIES the call as gate-required but THROWS the moment
  // the approval branch tries to act — exercising the server's fail-closed catch.
  const boom = {
    approvalRequired: () => true,      // yes, this tool is gated…
    runtimeMatches: () => { throw new Error('boom'); }, // …then blow up mid-branch
    // failClosedFor re-checks approvalRequired; keep it truthy so it denies.
    snapshot: () => null
  };
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), boom);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  const r = await callHook(sock, {
    hook_event_name: 'PreToolUse', agent_id: 'w', hive_agent_id: 'w',
    runtime_id: 'rt1', tool_name: 'Bash', tool_input: { command: 'ls' }
  });
  assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', 'exception must not leak a gated tool through as allow');
});

test('subagent tool call is gated under the PARENT policy via hive_agent_id (Codex R2 P1-2)', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  const control = new ControlRegistry();
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), control);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  // The gate is seeded for the HIVE agent 'parent'. A Task-tool subagent fires a
  // hook whose `agent_id` is a UNIQUE subagent id, but the shim stamps
  // hive_agent_id=parent (and inherits the parent's HIVE_RUNTIME_ID). The server
  // must authorize by hive_agent_id → deny, and park the request under 'parent'.
  control.setRuntime('parent', 'rt1', true, ['Bash']);
  const r = await callHook(sock, {
    hook_event_name: 'PreToolUse',
    agent_id: 'sub_abc123',        // Claude's subagent id — MUST NOT bypass
    hive_agent_id: 'parent',
    subagent_id: 'sub_abc123',
    runtime_id: 'rt1',
    tool_name: 'Bash',
    tool_input: { command: 'rm -rf /' }
  });
  assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', 'subagent cannot bypass the parent gate');
  const pending = control.listPendingApprovals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].agentId, 'parent', 'request parked under the parent hive id');
});

test('denied exact call stays denied (tombstone) on retry', async (t) => {
  const home = tmpHome();
  const sock = path.join(home, 'hooks.sock');
  const control = new ControlRegistry();
  const server = new HookServer(stubHive(sock), () => null, () => ({ notifications: false }), control);
  server.start();
  t.after(() => { server.stop(); fs.rmSync(home, { recursive: true, force: true }); });

  control.setRuntime('w2', 'rt1', true, ['Bash']);
  const input = { command: 'curl evil' };
  await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w2', runtime_id: 'rt1', tool_name: 'Bash', tool_input: input });
  const req = control.listPendingApprovals()[0];
  assert.equal(control.denyApproval('w2', req.requestId).ok, true);
  assert.equal(control.isDenied('w2', 'Bash', canonicalInputHash(input)), true);

  // retry → still denied, and NO new pending request opened
  const r = await callHook(sock, { hook_event_name: 'PreToolUse', agent_id: 'w2', runtime_id: 'rt1', tool_name: 'Bash', tool_input: input });
  assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(control.listPendingApprovals().length, 0, 'denied retry does not reopen a request');
});
