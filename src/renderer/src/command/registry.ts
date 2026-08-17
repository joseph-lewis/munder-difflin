// Command palette — the pure core (registry + fuzzy matcher).
//
// This file is deliberately framework-free and side-effect-free so it can be
// unit-tested without a DOM or the zustand store. The React layer
// (CommandPalette.tsx / useCommandPalette.ts) builds a `CommandContext` from
// live state, calls `buildCommands()` to get the list, `filterCommands()` to
// rank them against the query, and invokes `command.run()` on selection.
//
// SCOPE (v1, agreed with the Codex plan-review): navigation + reversible
// actions only. No destructive or irreversible mutations from the palette
// (no delete-agent, no git checkout, no close-issue, no merge). Those stay
// behind their own confirmed surfaces.

/** A single command surfaced in the palette. */
export interface Command {
  /** Stable id (also the React key). Never shown to the user. */
  id: string;
  /** Primary label shown in the list. */
  title: string;
  /** Optional group/category shown as a muted prefix ("Navigate", "Agents"…). */
  group?: string;
  /** Extra words that should match the query but aren't in the title
   *  (synonyms / aliases). Never rendered. */
  keywords?: string[];
  /** Optional keyboard hint shown right-aligned (purely cosmetic — the palette
   *  does not bind these; the real shortcut layer lives elsewhere). */
  hint?: string;
  /** When false the command is shown greyed-out and cannot be run. Defaults to
   *  enabled. */
  enabled?: boolean;
  /** The effect. Called once when the user picks the command. The palette
   *  closes itself first, so `run` never has to. */
  run: () => void;
}

/** Everything `buildCommands` needs from live state, injected by the React
 *  layer so this module stays store-agnostic and testable. */
export interface CommandContext {
  /** Live roster (already filtered to non-archived by the caller if desired). */
  agents: { id: string; name: string; isGod?: boolean; archived?: boolean }[];
  /** Currently selected agent id, or null. */
  selectedId: string | null;
  /** The god agent's id, or null if none is on the floor. Command-Center tabs
   *  only render for the god, so tab navigation must select it first. */
  godId: string | null;
  /** Focus/select an agent by id, first dismissing any covering surface
   *  (fullscreen terminal/file, IDE) so the selection is actually visible. */
  focusAgent: (id: string) => void;
  /** Select the god agent (if any) and request a Command-Center tab, dismissing
   *  any covering surface first. No-op when there is no god. */
  navigateCommandCenter: (tab: string) => void;
  /** Open the Add-Agent modal. */
  openAddAgent: () => void;
  /** Toggle the full-window IDE panel. */
  setIdeOpen: (open: boolean) => void;
  /** Whether the IDE panel is currently open (so we can offer open XOR close). */
  ideOpen: boolean;
  /** Open Settings (optionally on a section) via the `cth:open-settings` event. */
  openSettings: (section?: string) => void;
  /** Toggle the app light/dark theme. */
  toggleTheme: () => void;
}

/** A Command-Center tab the palette can jump to. Kept in sync with the tab set
 *  in CommandCenterPanel; unknown tabs are simply ignored by the panel, so a
 *  drift here is inert (never throws). */
interface NavTab { tab: string; title: string; keywords?: string[] }
const NAV_TABS: NavTab[] = [
  { tab: 'terminal', title: 'Terminal', keywords: ['shell', 'console'] },
  { tab: 'floor', title: 'Monitor', keywords: ['fleet', 'floor'] },
  { tab: 'tasks', title: 'Tasks', keywords: ['kanban', 'board', 'todo'] },
  { tab: 'human', title: 'Ask Me', keywords: ['approvals', 'human', 'inbox'] },
  { tab: 'triggers', title: 'Triggers', keywords: ['schedule', 'webhook', 'cron'] },
  { tab: 'memory', title: 'Memory', keywords: ['recall', 'search', 'palace'] },
  { tab: 'graph', title: 'Graph', keywords: ['knowledge', 'kg'] },
  { tab: 'meetings', title: 'Meetings', keywords: ['recorder', 'transcript'] },
  { tab: 'activity', title: 'Activity', keywords: ['feed', 'log'] },
  { tab: 'handbook', title: 'Commands', keywords: ['handbook', 'slash', 'skills'] },
  { tab: 'workers', title: 'Workers', keywords: ['ephemeral', 'slack'] }
];

/** Build the full command list from live context. Order here is the default
 *  (empty-query) order; the matcher re-ranks once the user types. */
export function buildCommands(ctx: CommandContext): Command[] {
  const cmds: Command[] = [];

  // --- Global actions -------------------------------------------------------
  cmds.push({
    id: 'agent.add',
    title: 'Add agent',
    group: 'Agents',
    keywords: ['new', 'spawn', 'hire', 'create'],
    run: () => ctx.openAddAgent()
  });

  cmds.push({
    id: ctx.ideOpen ? 'ide.close' : 'ide.open',
    title: ctx.ideOpen ? 'Close IDE' : 'Open IDE',
    group: 'Navigate',
    keywords: ['editor', 'files', 'monaco', 'code'],
    run: () => ctx.setIdeOpen(!ctx.ideOpen)
  });

  cmds.push({
    id: 'settings.open',
    title: 'Open Settings',
    group: 'Navigate',
    keywords: ['preferences', 'config', 'engines', 'keys'],
    run: () => ctx.openSettings()
  });

  cmds.push({
    id: 'theme.toggle',
    title: 'Toggle theme',
    group: 'View',
    keywords: ['dark', 'light', 'appearance'],
    run: () => ctx.toggleTheme()
  });

  // --- Command-Center tab navigation ---------------------------------------
  // The Command Center only renders for the god agent, so these select the god
  // first. With no god on the floor there is nowhere to navigate — disable them.
  const hasGod = ctx.godId !== null;
  for (const t of NAV_TABS) {
    cmds.push({
      id: `nav.${t.tab}`,
      title: `Go to ${t.title}`,
      group: 'Navigate',
      keywords: t.keywords,
      enabled: hasGod,
      run: () => ctx.navigateCommandCenter(t.tab)
    });
  }

  // A friendlier alias for the most-asked one.
  cmds.push({
    id: 'nav.memory.search',
    title: 'Search memory',
    group: 'Navigate',
    keywords: ['recall', 'find', 'mempalace', 'remember'],
    enabled: hasGod,
    run: () => ctx.navigateCommandCenter('memory')
  });

  // --- Focus an agent -------------------------------------------------------
  for (const a of ctx.agents) {
    if (a.archived) continue;
    cmds.push({
      id: `agent.focus.${a.id}`,
      title: `Focus ${a.name}`,
      group: 'Agents',
      keywords: a.isGod ? ['michael', 'god', 'orchestrator', 'boss'] : ['open', 'select'],
      enabled: a.id !== ctx.selectedId,
      hint: a.id === ctx.selectedId ? 'current' : undefined,
      run: () => ctx.focusAgent(a.id)
    });
  }

  return cmds;
}

// ---------------------------------------------------------------------------
// Fuzzy matcher
// ---------------------------------------------------------------------------

/** Result of scoring one command against a query. */
export interface ScoredCommand {
  command: Command;
  score: number;
}

/** Normalize for matching: lowercase, collapse whitespace. */
function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

const BOUNDARY_RE = /[\s\-/.:_]/;

/**
 * Subsequence fuzzy score of `query` against `text`.
 *
 * Returns a number in [0, 1] where higher is better, or -1 if `query` is not a
 * subsequence of `text` at all. Rewards: contiguous runs and matches at word
 * boundaries (start of text or right after a space/`-`/`/`/`.`/`:`/`_`), plus an
 * exact/prefix short-circuit. Deterministic and allocation-light.
 *
 * Unlike a naive greedy scan, this finds the BEST alignment (not the earliest):
 * e.g. `ab` against `a xyz ab` scores on the tight trailing "ab", not the
 * scattered leading a…b. Implemented as a small memoized DP over (qi, ti); the
 * strings involved (command titles / short queries) are tiny.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = norm(query);
  const t = norm(text);
  if (!q) return 0;              // empty query matches everything (neutral)
  if (!t) return -1;
  if (t === q) return 1;         // exact
  if (t.startsWith(q)) return 0.95; // prefix

  const isBoundary = (i: number): boolean => i === 0 || BOUNDARY_RE.test(t[i - 1]);

  // best[qi][ti] = max raw points to match q[qi..] within t[ti..], or -Infinity
  // if impossible. We also track chars matched implicitly (q fully consumed).
  const NEG = -Infinity;
  const memo = new Map<number, number>(); // key = qi * (t.length+1) + ti
  const key = (qi: number, ti: number): number => qi * (t.length + 1) + ti;

  // Points for matching q[qi] at t[ti] given the current contiguous run length.
  // Contiguity is weighted decisively (a solid adjacent run should beat the same
  // characters scattered across word boundaries), with a boundary bonus on top.
  const matchPts = (ti: number, run: number): number => {
    let pts = 1;
    pts += Math.min(run, 4) * 1.0;   // contiguity bonus (each adjacent continuation)
    if (isBoundary(ti)) pts += 1;    // word-boundary bonus
    return pts;
  };

  // DP with an explicit run parameter is exponential; instead compute the best
  // ignoring cross-segment run coupling by treating each match's contiguity via
  // a lookahead. To keep it simple AND correct for our tiny inputs, we recurse
  // over (qi, ti, run) but bound run's effect (capped at 4) so the state space
  // stays small.
  const solve = (qi: number, ti: number, run: number): number => {
    if (qi >= q.length) return 0;             // all matched
    if (ti >= t.length) return NEG;           // ran out of text
    const cappedRun = Math.min(run, 4);
    const k = key(qi, ti) * 5 + cappedRun;
    const cached = memo.get(k);
    if (cached !== undefined) return cached;

    // Option 1: skip t[ti].
    let best = solve(qi, ti + 1, 0);
    // Option 2: match here if chars align.
    if (q[qi] === t[ti]) {
      const rest = solve(qi + 1, ti + 1, run + 1);
      if (rest !== NEG) best = Math.max(best, matchPts(ti, cappedRun) + rest);
    }
    memo.set(k, best);
    return best;
  };

  const raw = solve(0, 0, 0);
  if (raw === NEG) return -1;                 // not a subsequence at all

  // Normalize by an upper bound on per-char points. A fully-contiguous run at a
  // boundary earns ≈ 1 (base) + up to 4 (contiguity) + 1 (boundary) per char, so
  // the practical ceiling is ~ (1 + 1 + boundary_share). Dividing by 3 keeps a
  // tight prefix-like run near the top of the [0,0.9] band while scattered
  // matches fall well below.
  const perChar = raw / q.length;             // ~[1, 6]
  const base = Math.min(perChar / 3, 1);      // → [~0.33, 1]
  // Light length term: at equal density, prefer the target that is mostly query
  // (breaks ties toward tighter matches without dominating contiguity).
  const coverage = q.length / t.length;
  const score = base * 0.9 + coverage * 0.1;
  // Keep strictly below the prefix tier so "prefix" always outranks "scattered".
  return Math.min(score, 0.9);
}

/**
 * Rank commands against a query. With an empty/whitespace query, returns all
 * ENABLED-first commands in their natural order (disabled sink to the bottom).
 * With a query, returns only matching commands, best-first. Command title,
 * group, and keywords all contribute; the best field wins.
 */
export function filterCommands(commands: Command[], query: string): Command[] {
  const q = query.trim();

  if (!q) {
    // Stable: enabled first, otherwise preserve insertion order.
    return [...commands].sort((a, b) => {
      const ea = a.enabled === false ? 1 : 0;
      const eb = b.enabled === false ? 1 : 0;
      return ea - eb;
    });
  }

  const scored: (ScoredCommand & { idx: number })[] = [];
  commands.forEach((command, idx) => {
    const haystacks = [command.title, command.group ?? '', ...(command.keywords ?? [])];
    let best = -1;
    for (const h of haystacks) {
      const s = fuzzyScore(q, h);
      if (s > best) best = s;
    }
    if (best >= 0) scored.push({ command, score: best, idx });
  });

  scored.sort((a, b) => {
    // Enabled commands rank above disabled at equal-ish score.
    const ea = a.command.enabled === false ? 1 : 0;
    const eb = b.command.enabled === false ? 1 : 0;
    if (ea !== eb) return ea - eb;
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;         // stable tie-break by original order
  });

  return scored.map((s) => s.command);
}
