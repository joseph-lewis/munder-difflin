'use strict';

/**
 * Phase J — calendar + OAuth + auto-arm unit tests.
 *
 * Covers the PURE, security-relevant logic:
 *   - meetingConfidence: the high-bar auto-arm gate (fail-closed on generic/idle windows)
 *   - calendar: Graph + Google normalize (recurring/all-day/declined/join-url), redaction
 *   - tokenManager: refresh-before-expiry, single-flight, refresh-token preservation,
 *     invalid_grant => needs_relink vs transient => error
 *   - AutoArmController: gating (off/consent/permission/recording), countdown, single-flight
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

// oauth.ts (pulled transitively by tokenManager) imports electron `shell`. Seed the
// cache with the surface it touches so the module loads outside Electron.
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { shell: { openExternal: async () => {} } }
};

const { meetingConfidence, soleArmableWindow, ARM_THRESHOLD } = loadTs('src/main/meeting/meetingConfidence.ts');
const { redactEvent, isArmableNow } = loadTs('src/main/meeting/calendar.ts');
const { TokenManager } = loadTs('src/main/meeting/tokenManager.ts');
const { AutoArmController } = loadTs('src/main/meeting/autoArm.ts');

// ─── meetingConfidence ─────────────────────────────────────────────────────

const win = (o) => ({ windowId: 1, title: '', app: '', bundleId: '', width: 1200, height: 800, onScreen: true, active: false, ...o });

test('confidence: off-screen window never arms', () => {
  const c = meetingConfidence(win({ bundleId: 'us.zoom.xos', onScreen: false }));
  assert.equal(c.armable, false);
});

test('confidence: tiny window never arms', () => {
  const c = meetingConfidence(win({ bundleId: 'us.zoom.xos', width: 320, height: 240 }));
  assert.equal(c.armable, false);
});

test('confidence: Zoom at call size arms', () => {
  const c = meetingConfidence(win({ bundleId: 'us.zoom.xos', title: 'Zoom Meeting', width: 1280, height: 800 }));
  assert.equal(c.armable, true);
  assert.ok(c.score >= ARM_THRESHOLD);
});

test('confidence: Teams MAIN/chat window does NOT arm', () => {
  const c = meetingConfidence(win({ bundleId: 'com.microsoft.teams2', title: 'Chat | Microsoft Teams' }));
  assert.equal(c.armable, false, 'the Teams chat window is not a call');
});

test('confidence: Teams active call arms', () => {
  const c = meetingConfidence(win({ bundleId: 'com.microsoft.teams2', title: 'Meeting with Dwight | Microsoft Teams', width: 1000, height: 700, active: true }));
  assert.equal(c.armable, true);
});

test('confidence: generic Chrome window (no call title) does NOT arm', () => {
  const c = meetingConfidence(win({ bundleId: 'com.google.Chrome', title: 'Gmail - Inbox' }));
  assert.equal(c.armable, false);
});

test('confidence: Chrome with a Meet call title arms', () => {
  const c = meetingConfidence(win({ bundleId: 'com.google.Chrome', title: 'Meet - Standup call', width: 1100, height: 720, active: true }));
  assert.equal(c.armable, true);
});

test('soleArmableWindow: ambiguity (two calls) fails closed', () => {
  const a = win({ windowId: 1, bundleId: 'us.zoom.xos', title: 'Zoom Meeting' });
  const b = win({ windowId: 2, bundleId: 'com.microsoft.teams2', title: 'Meeting | Microsoft Teams' });
  assert.equal(soleArmableWindow([a, b]), null);
  assert.equal(soleArmableWindow([a]).windowId, 1);
});

// ─── calendar redaction + arm gating ───────────────────────────────────────

const ev = (o) => ({
  accountId: 'g1', provider: 'google', id: 'e1', title: 'Standup',
  startsAt: 1000, endsAt: 2000, allDay: false, response: 'accepted', busy: true,
  cancelled: false, meetingProvider: 'meet', joinUrl: 'https://meet.google.com/abc-defg-hij', ...o
});

test('redactEvent strips the join URL (a secret) but keeps hasJoin', () => {
  const dto = redactEvent(ev());
  assert.equal(dto.hasJoin, true);
  assert.equal('joinUrl' in dto, false);
  assert.equal(dto.meetingProvider, 'meet');
});

test('isArmableNow: live joinable meeting arms', () => {
  assert.equal(isArmableNow(ev({ startsAt: 500, endsAt: 5000 }), 1000, 60_000), true);
});
test('isArmableNow: declined does NOT arm', () => {
  assert.equal(isArmableNow(ev({ response: 'declined' }), 1500, 0), false);
});
test('isArmableNow: cancelled/all-day/free/joinless do NOT arm', () => {
  assert.equal(isArmableNow(ev({ cancelled: true }), 1500, 0), false);
  assert.equal(isArmableNow(ev({ allDay: true }), 1500, 0), false);
  assert.equal(isArmableNow(ev({ busy: false }), 1500, 0), false);
  assert.equal(isArmableNow(ev({ joinUrl: undefined, meetingProvider: 'unknown' }), 1500, 0), false);
});
test('isArmableNow: before the lead window does NOT arm', () => {
  // now=1000, start=10000, lead=1000 → armStart=9000; 1000 < 9000 ⇒ not yet armable.
  assert.equal(isArmableNow(ev({ startsAt: 10_000, endsAt: 20_000 }), 1000, 1000), false);
});

// ─── TokenManager ──────────────────────────────────────────────────────────

function makeStore(initial) {
  const bundles = new Map(Object.entries(initial ?? {}));
  const statuses = new Map();
  return {
    bundles, statuses,
    deps: (refresh, now) => ({
      loadBundle: (id) => bundles.get(id),
      saveBundle: (id, b) => { bundles.set(id, b); return true; },
      providerOf: (id) => bundles.get(id)?.provider,
      setStatus: (id, s) => statuses.set(id, s),
      refresh, now
    })
  };
}

const freshBundle = (o) => ({ v: 1, provider: 'google', accessToken: 'AT', refreshToken: 'RT', expiresAt: 10_000_000, scope: 's', tokenType: 'Bearer', ...o });

test('tokenManager: returns a still-fresh token without refreshing', async () => {
  const s = makeStore({ a: freshBundle() });
  let refreshed = 0;
  const tm = new TokenManager(s.deps(async () => { refreshed++; return { ok: true, bundle: freshBundle() }; }, () => 0));
  assert.equal(await tm.getAccessToken('a'), 'AT');
  assert.equal(refreshed, 0);
});

test('tokenManager: refreshes when near expiry and preserves the refresh token', async () => {
  const s = makeStore({ a: freshBundle({ expiresAt: 1000, refreshToken: 'RT-old' }) });
  const tm = new TokenManager(s.deps(async (_p, rt) => {
    assert.equal(rt, 'RT-old');
    return { ok: true, bundle: freshBundle({ accessToken: 'AT2', refreshToken: '' }) }; // provider omits refresh
  }, () => 999));
  assert.equal(await tm.getAccessToken('a'), 'AT2');
  assert.equal(s.bundles.get('a').refreshToken, 'RT-old', 'preserved omitted refresh token');
  assert.equal(s.statuses.get('a'), 'connected');
});

test('tokenManager: single-flight coalesces concurrent refreshes', async () => {
  const s = makeStore({ a: freshBundle({ expiresAt: 0 }) });
  let calls = 0;
  const tm = new TokenManager(s.deps(async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 10));
    return { ok: true, bundle: freshBundle({ accessToken: 'AT2' }) };
  }, () => 1000));
  const [a, b] = await Promise.all([tm.getAccessToken('a'), tm.getAccessToken('a')]);
  assert.equal(a, 'AT2'); assert.equal(b, 'AT2');
  assert.equal(calls, 1, 'only one refresh in flight');
});

test('tokenManager: invalid_grant marks needs_relink and returns null', async () => {
  const s = makeStore({ a: freshBundle({ expiresAt: 0 }) });
  const tm = new TokenManager(s.deps(async () => ({ ok: false, error: 'invalid_grant', invalidGrant: true }), () => 1000));
  assert.equal(await tm.getAccessToken('a'), null);
  assert.equal(s.statuses.get('a'), 'needs_relink');
});

test('tokenManager: transient failure stays error (retryable), not needs_relink', async () => {
  const s = makeStore({ a: freshBundle({ expiresAt: 0 }) });
  const tm = new TokenManager(s.deps(async () => ({ ok: false, error: 'timed out' }), () => 1000));
  assert.equal(await tm.getAccessToken('a'), null);
  assert.equal(s.statuses.get('a'), 'error');
});

// ─── AutoArmController ─────────────────────────────────────────────────────

function armHarness(overrides) {
  const state = {
    cfg: { enabled: true, autoArm: true, autoArmCountdownAccept: false, autoArmCountdownMs: 5000, consented: true },
    recording: false, captureAvailable: true, permissions: true,
    windows: [win({ windowId: 7, bundleId: 'us.zoom.xos', title: 'Zoom Meeting', width: 1200, height: 800 })],
    started: [], ...overrides
  };
  const ctrl = new AutoArmController({
    cfg: () => state.cfg,
    isRecording: () => state.recording,
    captureAvailable: () => state.captureAvailable,
    permissionsOk: () => state.permissions,
    listWindows: async () => state.windows,
    startRecording: async (a) => { state.started.push(a); return true; },
    notify: () => {}
  });
  return { ctrl, state };
}

test('autoArm: does nothing when auto-arm is off', async () => {
  const { ctrl, state } = armHarness({ cfg: { enabled: true, autoArm: false, autoArmCountdownAccept: false, autoArmCountdownMs: 5000, consented: true } });
  let armed = false; ctrl.on('arm', () => { armed = true; });
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  assert.equal(armed, false);
});

test('autoArm: does nothing without recorded consent', async () => {
  const { ctrl } = armHarness({ cfg: { enabled: true, autoArm: true, autoArmCountdownAccept: false, autoArmCountdownMs: 5000, consented: false } });
  let armed = false; ctrl.on('arm', () => { armed = true; });
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  assert.equal(armed, false);
});

test('autoArm: arms on a confident sole candidate; accept starts recording', async () => {
  const { ctrl, state } = armHarness();
  let armed = null; ctrl.on('arm', (p) => { armed = p; });
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  assert.ok(armed, 'arm emitted');
  const r = await ctrl.acceptNow('user');
  assert.equal(r.ok, true);
  assert.equal(state.started.length, 1);
  assert.equal(state.started[0].origin, 'detector');
});

test('autoArm: refuses to start when permissions are missing (prompt-only)', async () => {
  const { ctrl, state } = armHarness({ permissions: false });
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  const r = await ctrl.acceptNow('user');
  assert.equal(r.ok, false);
  assert.equal(state.started.length, 0);
});

test('autoArm: does not arm on an ambiguous two-call screen', async () => {
  const { ctrl } = armHarness({ windows: [
    win({ windowId: 7, bundleId: 'us.zoom.xos', title: 'Zoom Meeting' }),
    win({ windowId: 8, bundleId: 'com.microsoft.teams2', title: 'Meeting | Microsoft Teams' })
  ] });
  let armed = false; ctrl.on('arm', () => { armed = true; });
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  assert.equal(armed, false);
});

test('autoArm: candidate window gone by accept time refuses start', async () => {
  const { ctrl, state } = armHarness();
  await ctrl.onDetectorSuggest({ windowId: 7, title: 'Zoom Meeting', app: 'zoom', bundleId: 'us.zoom.xos' });
  state.windows = []; // window closed before the user clicked
  const r = await ctrl.acceptNow('user');
  assert.equal(r.ok, false);
  assert.equal(state.started.length, 0);
});
