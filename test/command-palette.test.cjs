'use strict';

/**
 * Command palette — PURE core (fuzzy matcher + registry builder).
 *
 * These lock the ranking guarantees the ⌘K UI depends on (exact > prefix >
 * scattered-subsequence, word-boundary/contiguity bonuses, disabled sinks to
 * the bottom, empty query preserves order) and that `buildCommands` emits the
 * expected nav/agent commands with correct enabled-state — all without a DOM
 * or the zustand store.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const reg = loadTs('src/renderer/src/command/registry.ts');
const { fuzzyScore, filterCommands, buildCommands } = reg;
const shortcut = loadTs('src/renderer/src/command/useCommandPalette.ts');
const { classifyPaletteKey } = shortcut;

// ─── fuzzyScore ───────────────────────────────────────────────────────────────

test('fuzzyScore: empty query is neutral (0), empty text is no-match (-1)', () => {
  assert.equal(fuzzyScore('', 'anything'), 0);
  assert.equal(fuzzyScore('x', ''), -1);
});

test('fuzzyScore: exact match scores 1, prefix scores just below', () => {
  assert.equal(fuzzyScore('tasks', 'tasks'), 1);
  const prefix = fuzzyScore('ta', 'tasks');
  assert.ok(prefix > 0.9 && prefix < 1, `prefix ${prefix} should be in (0.9,1)`);
});

test('fuzzyScore: case- and whitespace-insensitive', () => {
  assert.equal(fuzzyScore('  GO to   Tasks ', 'go to tasks'), 1);
});

test('fuzzyScore: non-subsequence returns -1', () => {
  assert.equal(fuzzyScore('zzz', 'tasks'), -1);
  assert.equal(fuzzyScore('tax', 'tasks'), -1); // order matters: no "x" after "ta"
});

test('fuzzyScore: subsequence matches but ranks below prefix', () => {
  // "gtt" is a scattered subsequence of "go to tasks"
  const scattered = fuzzyScore('gtt', 'go to tasks');
  assert.ok(scattered > 0, 'scattered subsequence should match');
  assert.ok(scattered < 0.95, 'scattered should rank below the prefix tier');
});

test('fuzzyScore: word-boundary matches outrank mid-word matches', () => {
  // query "at" — boundary hit in "add task" ("...  [t]ask" boundary) vs a
  // buried hit. Compare a boundary-rich target against a buried one.
  const boundary = fuzzyScore('at', 'add tasks');   // a(boundary) ... t(boundary)
  const buried = fuzzyScore('at', 'placate');       // "pl-a-c-a-[t]e": a then t, mid-word
  assert.ok(boundary > buried, `boundary ${boundary} should beat buried ${buried}`);
});

test('fuzzyScore: contiguous run outranks scattered run for same chars', () => {
  const contiguous = fuzzyScore('task', 'task list');    // solid prefix run
  const scattered = fuzzyScore('task', 'trap a silk');   // t..a..s..k, all scattered
  assert.ok(contiguous > 0);
  assert.ok(scattered > 0, 'still a subsequence, just weaker');
  assert.ok(contiguous > scattered, `contiguous ${contiguous} > scattered ${scattered}`);
});

test('fuzzyScore: best-alignment, not greedy-earliest (regression)', () => {
  // "ab" has a tight trailing "ab" in the first, only scattered a…b in the
  // second. The tight alignment must win even though it starts LATER.
  const tight = fuzzyScore('ab', 'a xyz ab');
  const loose = fuzzyScore('ab', 'a x b----');
  assert.ok(tight > loose, `tight ${tight} should beat loose ${loose}`);
});

test('fuzzyScore: pathologically long text is bounded, never throws (regression)', () => {
  // A 10k-char agent name must not overflow the stack or hang the renderer.
  const t0 = Date.now();
  assert.equal(fuzzyScore('z', 'a'.repeat(10000)), -1);      // no "z" ⇒ no match
  assert.ok(fuzzyScore('a', 'a'.repeat(10000)) > 0);          // matches, bounded
  assert.ok(Date.now() - t0 < 200, 'must complete quickly on huge input');
});

// ─── classifyPaletteKey (pure shortcut policy) ────────────────────────────────

function keyEv(over = {}) {
  return { key: 'k', altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, repeat: false, ...over };
}

test('classifyPaletteKey: ⌘K on mac, Ctrl+K off mac', () => {
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true }), true), true);
  assert.equal(classifyPaletteKey(keyEv({ ctrlKey: true }), false), true);
  // wrong modifier for the platform
  assert.equal(classifyPaletteKey(keyEv({ ctrlKey: true }), true), false);
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true }), false), false);
});

test('classifyPaletteKey: rejects shift, alt, repeat, and the other modifier', () => {
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true, shiftKey: true }), true), false);
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true, altKey: true }), true), false);
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true, repeat: true }), true), false);
  assert.equal(classifyPaletteKey(keyEv({ metaKey: true, ctrlKey: true }), true), false);
});

test('classifyPaletteKey: only the K key (case-insensitive), never others', () => {
  assert.equal(classifyPaletteKey(keyEv({ key: 'K', metaKey: true }), true), true);
  assert.equal(classifyPaletteKey(keyEv({ key: 'j', metaKey: true }), true), false);
  assert.equal(classifyPaletteKey(keyEv({ key: 'Dead', metaKey: true }), true), false);
});

// ─── filterCommands ─────────────────────────────────────────────────────────

function cmd(id, title, extra = {}) {
  return { id, title, run: () => {}, ...extra };
}

test('filterCommands: empty query preserves order, enabled before disabled', () => {
  const list = [
    cmd('a', 'Alpha'),
    cmd('b', 'Bravo', { enabled: false }),
    cmd('c', 'Charlie')
  ];
  const out = filterCommands(list, '');
  assert.deepEqual(out.map((c) => c.id), ['a', 'c', 'b']);
});

test('filterCommands: ranks exact/prefix above scattered', () => {
  const list = [
    cmd('scatter', 'go to tasks'),      // "gtt" scattered
    cmd('prefix', 'gtt-report'),        // prefix hit on "gtt"
  ];
  const out = filterCommands(list, 'gtt');
  assert.equal(out[0].id, 'prefix');
});

test('filterCommands: matches keywords and group, not just title', () => {
  const list = [
    cmd('mem', 'Go to Memory', { keywords: ['recall', 'palace'] }),
    cmd('tasks', 'Go to Tasks', { group: 'Navigate' })
  ];
  // "recall" only appears as a keyword of the memory command.
  const out = filterCommands(list, 'recall');
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'mem');
});

test('filterCommands: non-matching query yields empty list', () => {
  const out = filterCommands([cmd('a', 'Alpha')], 'zzzzz');
  assert.equal(out.length, 0);
});

test('filterCommands: disabled sinks below enabled at similar score', () => {
  const list = [
    cmd('dis', 'Focus Jim', { enabled: false }),
    cmd('en', 'Focus Jim2')
  ];
  const out = filterCommands(list, 'focus jim');
  assert.equal(out[0].id, 'en');
});

// ─── buildCommands ──────────────────────────────────────────────────────────

function makeCtx(overrides = {}) {
  const calls = { focus: [], addAgent: 0, ide: [], ccTab: [], settings: 0, theme: 0 };
  const ctx = {
    agents: [
      { id: 'god', name: 'Michael', isGod: true },
      { id: 'a1', name: 'Jim' },
      { id: 'a2', name: 'Pam', archived: true }
    ],
    selectedId: 'a1',
    godId: 'god',
    focusAgent: (id) => calls.focus.push(id),
    navigateCommandCenter: (t) => calls.ccTab.push(t),
    openAddAgent: () => { calls.addAgent++; },
    setIdeOpen: (o) => calls.ide.push(o),
    ideOpen: false,
    openSettings: () => { calls.settings++; },
    toggleTheme: () => { calls.theme++; },
    ...overrides
  };
  return { ctx, calls };
}

test('buildCommands: includes core global actions', () => {
  const { ctx } = makeCtx();
  const ids = buildCommands(ctx).map((c) => c.id);
  assert.ok(ids.includes('agent.add'));
  assert.ok(ids.includes('settings.open'));
  assert.ok(ids.includes('theme.toggle'));
  assert.ok(ids.includes('nav.tasks'));
  assert.ok(ids.includes('nav.memory.search'));
});

test('buildCommands: IDE command reflects open state', () => {
  const closed = buildCommands(makeCtx({ ideOpen: false }).ctx);
  assert.ok(closed.some((c) => c.id === 'ide.open' && c.title === 'Open IDE'));
  const open = buildCommands(makeCtx({ ideOpen: true }).ctx);
  assert.ok(open.some((c) => c.id === 'ide.close' && c.title === 'Close IDE'));
});

test('buildCommands: focus commands skip archived, disable the current agent', () => {
  const { ctx } = makeCtx();
  const focus = buildCommands(ctx).filter((c) => c.id.startsWith('agent.focus.'));
  const ids = focus.map((c) => c.id);
  assert.ok(ids.includes('agent.focus.god'));
  assert.ok(ids.includes('agent.focus.a1'));
  assert.ok(!ids.includes('agent.focus.a2'), 'archived agent must be skipped');
  const current = focus.find((c) => c.id === 'agent.focus.a1');
  assert.equal(current.enabled, false, 'the selected agent is not re-focusable');
});

test('buildCommands: handlers invoke the injected context', () => {
  const { ctx, calls } = makeCtx();
  const cmds = buildCommands(ctx);
  cmds.find((c) => c.id === 'agent.add').run();
  cmds.find((c) => c.id === 'settings.open').run();
  cmds.find((c) => c.id === 'theme.toggle').run();
  cmds.find((c) => c.id === 'ide.open').run();
  cmds.find((c) => c.id === 'nav.tasks').run();
  cmds.find((c) => c.id === 'agent.focus.god').run();
  assert.equal(calls.addAgent, 1);
  assert.equal(calls.settings, 1);
  assert.equal(calls.theme, 1);
  assert.deepEqual(calls.ide, [true]);
  assert.deepEqual(calls.ccTab, ['tasks']);
  assert.deepEqual(calls.focus, ['god']);
});

test('buildCommands: nav commands are DISABLED when no god is on the floor', () => {
  const { ctx } = makeCtx({
    agents: [{ id: 'a1', name: 'Jim' }],
    godId: null,
    selectedId: 'a1'
  });
  const cmds = buildCommands(ctx);
  const tasks = cmds.find((c) => c.id === 'nav.tasks');
  const memory = cmds.find((c) => c.id === 'nav.memory.search');
  assert.equal(tasks.enabled, false, 'no Command Center without a god → disabled');
  assert.equal(memory.enabled, false);
  // focus still works with no god
  assert.ok(cmds.some((c) => c.id === 'agent.focus.a1' && c.enabled === false)); // a1 is current
});
