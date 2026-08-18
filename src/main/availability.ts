/**
 * AvailabilityTracker — the AUTHORITATIVE "is this worker safely idle?" signal for
 * the auto-dispatcher.
 *
 * Codex plan review flagged that `registry.status` is written `'idle'` once at spawn
 * and never updated, so it CANNOT be trusted to tell a busy worker from a free one.
 * The real signal is the agent's Claude lifecycle hooks, which already flow through
 * `HookServer`. This tracker consumes those raw events and derives a safe idle
 * boundary the same way the renderer's guarded inbox-delivery does:
 *
 *   - A `Stop` hook = the session reached a safe idle prompt (the agent finished its
 *     turn and is waiting). This (plus Antigravity's `PostInvocation`) marks a worker
 *     AVAILABLE. `SubagentStop` does NOT — it only means a child subagent finished
 *     while the parent keeps working (Codex review).
 *   - ANY other hook (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`,
 *     `SubagentStop`, `SessionStart`, `PreCompact`, …) means the agent is actively
 *     working — mark it BUSY. `Notification` is classified by subtype (idle-prompt
 *     vs permission) rather than assumed busy.
 *
 * An agent is available iff its MOST RECENT boundary was a Stop AND that Stop is
 * recent enough to still trust (a very old Stop with no traffic since could mean a
 * dead/detached PTY — the dispatcher additionally requires a live PTY, but we also
 * age the idle mark out so a stale record never reads as "free forever").
 *
 * Pure + dependency-free so it is unit-testable in a `.cjs` harness. The tracker
 * holds ONLY in-memory boundary state; the dispatcher combines it with live-PTY,
 * archived, inbox-drain, control-state and worktree-clean checks before dispatching.
 */

/** Hook events that mark a safe idle boundary for the WORKER ITSELF. `Stop` is
 *  Claude's end-of-turn boundary. `PostInvocation` is Antigravity's usable per-turn
 *  idle boundary (its `Stop` fires only on process exit) — without it a live
 *  Antigravity worker could never become dispatch-eligible (Codex review).
 *
 *  `SubagentStop` is deliberately NOT here: it only means a CHILD subagent finished;
 *  the parent session keeps reasoning/working afterwards, so treating it as idle would
 *  let the dispatcher hand the parent a second card mid-task (Codex review). We
 *  classify it as activity (busy) below via the default branch. */
const IDLE_EVENTS = new Set<string>(['Stop', 'PostInvocation']);

/** Telemetry-only events that say nothing about busy/idle and must be ignored
 *  (they fire on a timer and would otherwise flip a genuinely idle agent to busy). */
const IGNORED_EVENTS = new Set<string>(['Status', 'CostSample']);

interface AgentState {
  /** 'idle' once a Stop boundary is seen; 'busy' on any working event. */
  phase: 'idle' | 'busy';
  /** When the CURRENT phase started (epoch ms). */
  since: number;
  /** Last time ANY tracked event arrived (epoch ms) — liveness of the signal. */
  lastEventAt: number;
}

export interface AvailabilityOptions {
  /** How long a worker must sit idle before it's eligible to be dispatched work.
   *  A small settle window avoids grabbing a worker that just Stopped but is about
   *  to be nudged for existing inbox mail. Default 3s. */
  minIdleMs?: number;
  /** How stale an idle mark may be before we no longer trust it (a belt-and-braces
   *  guard against a PTY that detached without a final event). This is intentionally
   *  LONG because a genuinely idle worker sits at its prompt emitting NO further
   *  hooks — aging it out too soon would make a healthy idle worker permanently
   *  undispatchable (it never re-emits a Stop unless prompted, and dispatch won't
   *  prompt an "unavailable" agent) (Codex review). Dispatch separately requires a
   *  LIVE PTY and `forget()` runs on teardown, so this only discards truly ancient
   *  records. Default 12h. */
  maxIdleAgeMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export class AvailabilityTracker {
  private readonly state = new Map<string, AgentState>();
  private readonly minIdleMs: number;
  private readonly maxIdleAgeMs: number;
  private readonly now: () => number;

  constructor(opts: AvailabilityOptions = {}) {
    this.minIdleMs = Math.max(0, opts.minIdleMs ?? 3_000);
    this.maxIdleAgeMs = Math.max(60_000, opts.maxIdleAgeMs ?? 12 * 60 * 60_000);
    this.now = opts.now ?? (() => Date.now());
  }

  /** Feed a raw hook event for an agent. Telemetry events are ignored.
   *
   *  `detail.message` / `detail.notificationType` disambiguate a `Notification`
   *  hook: an "idle" / "waiting for your input" notification means the agent has
   *  REACHED its prompt and is waiting — that is an idle boundary, NOT activity
   *  (Codex review). A permission-request notification is left as neither idle nor
   *  busy: it must not clear a prior idle mark, but it also isn't fresh work — we
   *  simply refresh liveness without changing phase. */
  record(
    agentId: string | undefined,
    event: string | undefined,
    detail?: { message?: string; notificationType?: string }
  ): void {
    if (!agentId || !event) return;
    if (IGNORED_EVENTS.has(event)) return;
    const now = this.now();

    // A Notification is ambiguous — classify by its subtype rather than assuming busy.
    if (event === 'Notification') {
      const msg = (detail?.message ?? '').toLowerCase();
      const isIdlePrompt = detail?.notificationType === 'idle' || msg.includes('waiting for your input');
      if (isIdlePrompt) {
        this.setPhase(agentId, 'idle', now);
      } else {
        // Permission/other notification: don't flip phase (an agent paused for
        // approval isn't doing dispatchable work, but it also isn't freshly idle) —
        // just refresh liveness so a genuine prior idle mark doesn't age out.
        const prev = this.state.get(agentId);
        if (prev) prev.lastEventAt = now;
      }
      return;
    }

    const isIdle = IDLE_EVENTS.has(event);
    // Unknown events ⇒ treat as activity (busy), fail-safe.
    this.setPhase(agentId, isIdle ? 'idle' : 'busy', now);
  }

  private setPhase(agentId: string, phase: AgentState['phase'], now: number): void {
    const prev = this.state.get(agentId);
    if (!prev || prev.phase !== phase) {
      this.state.set(agentId, { phase, since: now, lastEventAt: now });
    } else {
      prev.lastEventAt = now;
    }
  }

  /** Forget an agent (called on teardown/archive so a dead id can't read idle). */
  forget(agentId: string): void {
    this.state.delete(agentId);
  }

  /** Clear everything (home change / reset). */
  clear(): void {
    this.state.clear();
  }

  /**
   * Is this agent at a trusted safe idle boundary right now? True iff its most
   * recent boundary was a Stop, it has been idle at least `minIdleMs`, and the idle
   * mark is not older than `maxIdleAgeMs` (a stale mark is not trusted). The
   * dispatcher ANDs this with live-PTY + not-archived + inbox-drained + clean-tree.
   */
  isAvailable(agentId: string): boolean {
    const s = this.state.get(agentId);
    if (!s || s.phase !== 'idle') return false;
    const now = this.now();
    const idleFor = now - s.since;
    if (idleFor < this.minIdleMs) return false;
    if (now - s.lastEventAt > this.maxIdleAgeMs) return false;
    return true;
  }

  /** Diagnostics: a snapshot for observe-mode audit / debugging. */
  snapshot(agentId: string): { phase: 'idle' | 'busy'; idleForMs: number; ageMs: number } | null {
    const s = this.state.get(agentId);
    if (!s) return null;
    const now = this.now();
    return { phase: s.phase, idleForMs: now - s.since, ageMs: now - s.lastEventAt };
  }
}
