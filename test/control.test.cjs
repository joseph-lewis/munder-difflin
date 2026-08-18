'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { ControlRegistry, canonicalInputHash } = loadTs('src/main/control.ts');

test('auto-delivery pause is independent from tool pause and halt', () => {
  const control = new ControlRegistry();
  control.pauseAutoDelivery('dev1', true);

  assert.equal(control.isAutoDeliveryPaused('dev1'), true);
  assert.equal(control.snapshot('dev1').autoDeliveryPaused, true);
  assert.equal(control.snapshot('dev1').paused, false);
  assert.equal(control.snapshot('dev1').halted, false);

  control.resume('dev1');
  assert.equal(control.isAutoDeliveryPaused('dev1'), true, 'normal resume must not spend queued work');
  control.pauseAutoDelivery('dev1', false);
  assert.equal(control.isAutoDeliveryPaused('dev1'), false);
});

test('persisted delivery pauses replace stale in-memory state', () => {
  const control = new ControlRegistry();
  control.pauseAutoDelivery('old', true);
  control.replaceAutoDeliveryPauses(['dev2', 'dev3']);

  assert.equal(control.isAutoDeliveryPaused('old'), false);
  assert.equal(control.isAutoDeliveryPaused('dev2'), true);
  assert.equal(control.isAutoDeliveryPaused('dev3'), true);
});

// ─── Feature A: approval gate ────────────────────────────────────────────────

test('canonicalInputHash is key-order invariant but value/array sensitive', () => {
  assert.equal(
    canonicalInputHash({ a: 1, b: { c: 2, d: 3 } }),
    canonicalInputHash({ b: { d: 3, c: 2 }, a: 1 })
  );
  assert.notEqual(canonicalInputHash({ a: 1 }), canonicalInputHash({ a: 2 }));
  // array order matters
  assert.notEqual(canonicalInputHash({ a: [1, 2] }), canonicalInputHash({ a: [2, 1] }));
  // unicode + deep nesting don't throw
  assert.equal(typeof canonicalInputHash({ x: '你好', y: { z: [{ w: '🚀' }] } }), 'string');
});

test('canonicalInputHash handles DEEP nesting without overflow and stays distinct', () => {
  // Build a 20k-deep nested object — the old recursive version would overflow.
  const deep = (n) => { let o = { leaf: 1 }; for (let i = 0; i < n; i++) o = { k: o }; return o; };
  const a = deep(20000);
  const b = deep(20000);
  // mutate the innermost leaf of b
  let p = b; while (p.k) p = p.k; p.leaf = 2;
  const ha = canonicalInputHash(a);
  const hb = canonicalInputHash(b);
  assert.equal(typeof ha, 'string');
  assert.notEqual(ha, hb, 'a distinct deep leaf yields a distinct digest (no lossy collapse)');
  // deep arrays too
  let arr = [1]; for (let i = 0; i < 20000; i++) arr = [arr];
  assert.equal(typeof canonicalInputHash(arr), 'string');
});

test('canonicalInputHash does not collapse distinct objects to a shared fallback', () => {
  // The old fallback stringified objects to "[object Object]" — these must differ.
  assert.notEqual(canonicalInputHash({ a: 1 }), canonicalInputHash({ b: 1 }));
  assert.notEqual(canonicalInputHash({ a: 1 }), canonicalInputHash({ a: 1, c: 3 }));
});

test('canonicalInputHash resists delimiter-shift collisions (Codex R2 P1-1)', () => {
  // The unframed scheme streamed a type tag + raw bytes, so moving a delimiter
  // byte across an element boundary produced the SAME digest. Length-prefixing
  // must keep these DISTINCT.
  assert.notEqual(
    canonicalInputHash(['a\u0002', 'b']),
    canonicalInputHash(['a', '\u0002b'])
  );
  // Same idea for object keys vs values, and for a key/value boundary shift.
  assert.notEqual(
    canonicalInputHash({ ab: 'c' }),
    canonicalInputHash({ a: 'bc' })
  );
  // A string that contains our structural tokens can't impersonate structure.
  assert.notEqual(
    canonicalInputHash({ k: 'k;x' }),
    canonicalInputHash({ k: { x: null } })
  );
  // Numbers vs the string form of the same number stay distinct (type framing).
  assert.notEqual(canonicalInputHash({ a: 1 }), canonicalInputHash({ a: '1' }));
});

test('canonicalInputHash is LOSSLESS for lone surrogates and distinguishes scalar types (Codex R3 P1-1)', () => {
  // UTF-8/Buffer folds lone surrogates onto U+FFFD → collision. UTF-16LE framing
  // keeps them distinct, both as values and as keys.
  assert.notEqual(canonicalInputHash('\uD800'), canonicalInputHash('\uD801'));
  assert.notEqual(canonicalInputHash({ ['\uD800']: 1 }), canonicalInputHash({ ['\uD801']: 1 }));
  // Distinct JS scalar types never share an encoding.
  assert.notEqual(canonicalInputHash({ a: 1 }), canonicalInputHash({ a: 1n }));
  assert.notEqual(canonicalInputHash({ a: true }), canonicalInputHash({ a: 'true' }));
  assert.notEqual(canonicalInputHash({ a: null }), canonicalInputHash({ a: undefined }));
  // +0 and -0 are distinguished (Object.is semantics).
  assert.notEqual(canonicalInputHash({ a: 0 }), canonicalInputHash({ a: -0 }));
  // NaN is stable (same digest for two NaNs) and distinct from strings.
  assert.equal(canonicalInputHash({ a: NaN }), canonicalInputHash({ a: NaN }));
  assert.notEqual(canonicalInputHash({ a: NaN }), canonicalInputHash({ a: 'NaN' }));
});

function seedUnattended(control, id, tools = ['Bash']) {
  control.setRuntime(id, 'rt1', true, tools);
}

test('approvalRequired only for unattended runs with the tool in policy', () => {
  const control = new ControlRegistry();
  control.setRuntime('w', 'rt1', true, ['Bash']);
  assert.equal(control.approvalRequired('w', 'Bash'), true);
  assert.equal(control.approvalRequired('w', 'Read'), false);
  // attended run: gate never applies
  control.setRuntime('att', 'rt1', false, ['Bash']);
  assert.equal(control.approvalRequired('att', 'Bash'), false);
  // unknown agent
  assert.equal(control.approvalRequired('nobody', 'Bash'), false);
});

test('openApproval is idempotent on the exact call (no duplicate request)', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'rm -rf x' });
  const a = control.openApproval('w', 'Bash', h, 'rm -rf x');
  assert.equal(a.created, true);
  const b = control.openApproval('w', 'Bash', h, 'rm -rf x');
  assert.equal(b.created, false);
  assert.equal(b.request.requestId, a.request.requestId);
  assert.equal(control.listPendingApprovals().length, 1);
});

test('grantOnce lets the EXACT call through exactly once', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  const { request } = control.openApproval('w', 'Bash', h, 'ls');
  // not granted yet
  assert.equal(control.takeGrant('w', 'Bash', h), false);
  const res = control.grantOnce('w', request.requestId);
  assert.equal(res.ok, true);
  // consume once
  assert.equal(control.takeGrant('w', 'Bash', h), true);
  // second attempt: grant already spent
  assert.equal(control.takeGrant('w', 'Bash', h), false);
});

test('a grant does NOT cover a different input', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h1 = canonicalInputHash({ command: 'a' });
  const h2 = canonicalInputHash({ command: 'b' });
  const { request } = control.openApproval('w', 'Bash', h1, 'a');
  control.grantOnce('w', request.requestId);
  assert.equal(control.takeGrant('w', 'Bash', h2), false, 'different input not covered');
  assert.equal(control.takeGrant('w', 'Bash', h1), true);
});

test('two-window approve: only one grantOnce succeeds (CAS)', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  const { request } = control.openApproval('w', 'Bash', h, 'ls');
  const first = control.grantOnce('w', request.requestId);
  const second = control.grantOnce('w', request.requestId);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'already-resolved');
});

test('approve-vs-deny race: whichever lands first wins, the other is already-resolved', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  const { request } = control.openApproval('w', 'Bash', h, 'ls');
  const g = control.grantOnce('w', request.requestId);
  const d = control.denyApproval('w', request.requestId);
  assert.equal(g.ok, true);
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'already-resolved');
});

test('deny leaves a tombstone that keeps the exact call denied without reopening', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'rm -rf /' });
  const { request } = control.openApproval('w', 'Bash', h, 'rm -rf /');
  control.denyApproval('w', request.requestId);
  assert.equal(control.isDenied('w', 'Bash', h), true);
  // a different call is NOT tombstoned
  assert.equal(control.isDenied('w', 'Bash', canonicalInputHash({ command: 'ls' })), false);
});

test('grant expiry: an unconsumed grant is not honored after its TTL', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  const { request } = control.openApproval('w', 'Bash', h, 'ls');
  control.grantOnce('w', request.requestId, 1_000_000);
  // far in the future — past the 10min TTL
  assert.equal(control.takeGrant('w', 'Bash', h, 1_000_000 + 11 * 60 * 1000), false);
});

test('ABA: a NEW runtime invalidates prior grants, tombstones, and pending', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  const { request } = control.openApproval('w', 'Bash', h, 'ls');
  control.grantOnce('w', request.requestId);
  // respawn → new runtime
  control.setRuntime('w', 'rt2', true, ['Bash']);
  assert.equal(control.takeGrant('w', 'Bash', h), false, 'grant does not survive respawn');
  assert.equal(control.listPendingApprovals().length, 0);
  // grantOnce on the old requestId now fails
  const late = control.grantOnce('w', request.requestId);
  assert.equal(late.ok, false);
});

test('forgetAgent drops all approval state', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const h = canonicalInputHash({ command: 'ls' });
  control.openApproval('w', 'Bash', h, 'ls');
  assert.equal(control.listPendingApprovals().length, 1);
  control.forgetAgent('w');
  assert.equal(control.listPendingApprovals().length, 0);
  assert.equal(control.approvalRequired('w', 'Bash'), false);
});

test('denial set saturates and then fails closed for every approval-required call', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  // Open + deny far past the denial cap (500) to force saturation.
  for (let i = 0; i < 520; i++) {
    const r = control.openApproval('w', 'Bash', canonicalInputHash({ command: `c${i}` }), `c${i}`);
    if (r && r.created) control.denyApproval('w', r.request.requestId);
  }
  assert.equal(control.isDenialSaturated('w'), true, 'saturated after many denials');
  // A brand-NEW exact call is now treated as denied (fail closed) without a fresh request.
  assert.equal(control.isDenied('w', 'Bash', canonicalInputHash({ command: 'brand-new' })), true);
});

test('resolved records are pruned so the map cannot grow without bound', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  // Grant AND consume many distinct calls (each becomes a resolved 'consumed'
  // record; consuming also frees the live-grant slot so we never hit the grant
  // cap while still exercising resolved-record pruning).
  for (let i = 0; i < 260; i++) {
    const h = canonicalInputHash({ command: `g${i}` });
    const r = control.openApproval('w', 'Bash', h, `g${i}`);
    if (r && r.created) {
      control.grantOnce('w', r.request.requestId);
      control.takeGrant('w', 'Bash', h); // consume → frees the grant slot
    }
  }
  // Internal map is bounded — assert via snapshot that pending stays 0 and the
  // registry didn't retain all 260 resolved records unbounded. We can't read the
  // private map, but listPendingApprovals must be empty and further ops still work.
  assert.equal(control.listPendingApprovals().length, 0);
  // A fresh grant still works after pruning.
  const r = control.openApproval('w', 'Bash', canonicalInputHash({ command: 'after-prune' }), 'after-prune');
  assert.equal(control.grantOnce('w', r.request.requestId).ok, true);
});

test('live grants are capped: grantOnce refuses past the cap and leaves the request pending', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  // Grant up to the cap (100) of DISTINCT live grants (never consumed).
  let granted = 0;
  for (let i = 0; i < 100; i++) {
    const r = control.openApproval('w', 'Bash', canonicalInputHash({ command: `g${i}` }), `g${i}`);
    if (r && r.created && control.grantOnce('w', r.request.requestId).ok) granted++;
  }
  assert.equal(granted, 100, 'first 100 distinct grants install');
  // The 101st distinct grant is refused (cap) — request stays pending, not granted.
  const over = control.openApproval('w', 'Bash', canonicalInputHash({ command: 'g100' }), 'g100');
  const res = control.grantOnce('w', over.request.requestId);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'grants-full');
  // It's still pending, so the human could retry after some grants are consumed.
  const stillPending = control.listPendingApprovals().some((p) => p.requestId === over.request.requestId);
  assert.equal(stillPending, true, 'refused-for-cap request remains pending');
  // Consuming one live grant frees a slot; the retry now succeeds.
  assert.equal(control.takeGrant('w', 'Bash', canonicalInputHash({ command: 'g0' })), true);
  assert.equal(control.grantOnce('w', over.request.requestId).ok, true);
});

test('grant expiry uses <= now (a grant is dead at its exact expiry epoch)', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  const r = control.openApproval('w', 'Bash', canonicalInputHash({ command: 'x' }), 'x');
  const t0 = 1_000_000;
  control.grantOnce('w', r.request.requestId, t0);
  // At exactly t0 + TTL (10 min) the grant must be treated as expired.
  const atExpiry = t0 + 10 * 60 * 1000;
  assert.equal(control.takeGrant('w', 'Bash', canonicalInputHash({ command: 'x' }), atExpiry), false);
});

test('forgetAgentIfRuntime only clears when the runtime still matches (ABA guard)', () => {
  const control = new ControlRegistry();
  control.setRuntime('w', 'rtA', true, ['Bash']);
  // A stale PTY carrying the OLD runtime id must be a no-op after respawn.
  control.setRuntime('w', 'rtB', true, ['Bash']);
  control.forgetAgentIfRuntime('w', 'rtA'); // stale — no-op
  assert.equal(control.approvalRequired('w', 'Bash'), true, 'gate survives a stale teardown');
  assert.equal(control.runtimeMatches('w', 'rtB'), true);
  // The CURRENT runtime's teardown does clear it.
  control.forgetAgentIfRuntime('w', 'rtB');
  assert.equal(control.approvalRequired('w', 'Bash'), false);
});

test('runtimeMatches guards against a stale/missing runtime id', () => {
  const control = new ControlRegistry();
  control.setRuntime('w', 'rtA', true, ['Bash']);
  assert.equal(control.runtimeMatches('w', 'rtA'), true);
  assert.equal(control.runtimeMatches('w', 'rtB'), false);
  assert.equal(control.runtimeMatches('w', undefined), false);
  assert.equal(control.runtimeMatches('w', null), false);
  assert.equal(control.runtimeMatches('unknown', 'rtA'), false);
});

test('pending cap: a worker cannot open unbounded distinct requests', () => {
  const control = new ControlRegistry();
  seedUnattended(control, 'w');
  let opened = 0;
  for (let i = 0; i < 60; i++) {
    const r = control.openApproval('w', 'Bash', canonicalInputHash({ command: `c${i}` }), `c${i}`);
    if (r && r.created) opened++;
  }
  assert.ok(opened <= 50, `pending cap enforced, opened=${opened}`);
  // once capped, further distinct calls return null (caller still denies)
  const capped = control.openApproval('w', 'Bash', canonicalInputHash({ command: 'overflow' }), 'overflow');
  assert.equal(capped, null);
});
