/**
 * DispatchController (#23) — autonomous work dispatch for IDLE worker agents.
 *
 * When enabled, this controller lets a free worker pull an eligible, project-scoped
 * `todo` card instead of waiting for God to hand-assign every task. It is the most
 * security-sensitive piece of the org model, so it is built fail-closed and ships
 * OFF by default. Codex plan review shaped every guard here.
 *
 * THREE MODES (global `dispatchMode`, first gate):
 *   - 'off'      : `tick()` returns immediately. No ledger read, no write. Inert.
 *   - 'observe'  : compute the matches we WOULD make + emit a content-free audit.
 *                  ZERO ledger mutations (no claim/send/renew/reap). This is how the
 *                  human watches what auto-dispatch would do before trusting it.
 *   - 'on'       : claim → deliver a bounded work contract → roll back on failure;
 *                  renew live leases; reap dead ones.
 *
 * SAFETY ENVELOPE (all AND-ed; a card/worker failing any is skipped):
 *   • Foreign-write tripwire latched ⇒ STAND DOWN entirely (never act on a ledger
 *     snapshot we didn't author — the human must reconcile first).
 *   • Per-project second gate: `Project.dispatchPolicy` must be 'pull-when-idle' or
 *     'auto'. 'assigned-only' (and unknown/unset) never pulls.
 *   • Card eligibility: status 'todo', no live lease, no assignee, has a projectId,
 *     GOD-AUTHORED ONLY (source.kind === 'god' — meeting/webhook/github/human cards
 *     must go through God triage first, never straight to a worker), and every
 *     `dependsOn` is ACCEPTED-done (via the injected acceptance predicate, not a bare
 *     status check). Missing/self/cyclic deps block the card with a reason.
 *   • Worker eligibility: a live PTY, not archived, orgRole 'worker' (never god /
 *     manager / orchestrator / assistant), at a trusted safe idle boundary (hook
 *     tracker, NOT registry.status), inbox drained, not paused/halted/awaiting
 *     approval, no lease/assignment already, and — for code projects — a CLEAN
 *     worktree with no unmerged prior work (so we never mix task diffs).
 *   • Project scope: card.projectId ∈ worker.projects, or worker.canWorkAnyProject.
 *   • One card per worker per tick; one worker per card per tick (deterministic
 *     priority-desc, then createdAt, then id ordering).
 *
 * Delivery is NON-ATOMIC (claim then send). On a synchronous send failure we call
 * `releaseClaim` (exact-claim rollback only). A crash between claim and send is
 * recovered by lease expiry + the reaper. We NEVER overwrite the card's `source`
 * (that would destroy provenance) — the claim itself records the dispatch.
 */

import type { AvailabilityTracker } from './availability';

export type DispatchMode = 'off' | 'observe' | 'on';

/** Minimal card shape the controller reasons over (from the strict ledger read). */
export interface DispatchTask {
  id: string;
  title: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  assignee?: string;
  projectId?: string;
  dependsOn?: string[];
  priority?: number;
  createdAt?: string;
  rev?: number;
  lease?: { agentId: string; at: number; until: number } | null;
  source?: { kind?: string } | undefined;
}

/** Minimal agent shape for worker eligibility. */
export interface DispatchAgent {
  id: string;
  provider?: string;
  orgRole?: string;
  isGod?: boolean;
  isAssistant?: boolean;
  archived?: boolean;
  projects?: string[];
  canWorkAnyProject?: boolean;
}

/** Per-project dispatch config (from readConfig().projects). */
export interface DispatchProjectConfig {
  id: string;
  dispatchPolicy?: 'assigned-only' | 'pull-when-idle' | 'auto';
  repoRoot?: string;
}

/** A content-free audit row (observe + on). No titles/bodies — ids + reasons only. */
export interface DispatchAuditEvent {
  at: number;
  mode: DispatchMode;
  kind: 'match' | 'dispatched' | 'rejected' | 'rollback' | 'reap' | 'renew' | 'stand-down';
  taskId?: string;
  workerId?: string;
  projectId?: string;
  taskRev?: number;
  reason?: string;
}

export interface DispatchDeps {
  /** Current global mode (read fresh each tick). */
  mode: () => DispatchMode;
  /** Strict ledger read (may throw on corrupt/dup-id — caught + stands down). */
  readTasks: () => DispatchTask[];
  /** Live project configs. */
  readProjects: () => DispatchProjectConfig[];
  /** Registry agents keyed by id. */
  readAgents: () => Record<string, DispatchAgent>;
  /** Ids of agents with a LIVE PTY right now. */
  liveIds: () => Set<string>;
  /** True when the foreign-write tripwire is latched (stand down). */
  foreignLedgerWrite: () => boolean;
  /** Is this agent at a trusted safe idle boundary (hook-derived)? */
  isAvailable: (agentId: string) => boolean;
  /** Count of undelivered inbox messages for an agent (must be 0 to pull). */
  inboxBacklog: (agentId: string) => number;
  /** Is the agent paused/halted/awaiting-approval per operator control? (skip if so) */
  isControlBlocked: (agentId: string) => boolean;
  /** Can autonomous dispatch DURABLY deliver work to this agent's provider? False for
   *  proxy-terminal providers (qwen/crush) whose mail bounces to god when the renderer
   *  is unavailable — claiming for them risks a false-success delivery (Codex review).
   *  Optional: absent ⇒ assume deliverable (keeps the pure test harness simple). */
  canDeliverTo?: (agentId: string) => boolean;
  /** For a code project card: does this worker have a CLEAN worktree with no unmerged
   *  prior work? `null` ⇒ not a code project / no repo (clean by default). Returns
   *  false when the tree is dirty or holds an un-merged branch (skip the worker). */
  worktreeReadyFor?: (agentId: string, proj: DispatchProjectConfig) => boolean | null;
  /** Is a dependency card ACCEPTED-done? (isAcceptedDone with the gated flag — injected
   *  so the controller never imports hive/reviewGate). */
  isDepSatisfied: (depId: string, tasks: DispatchTask[]) => boolean;

  /** Transactional claim (rev-checked). 'on' mode only. */
  claimTask: (taskId: string, agentId: string, opts: { expectRev: number; leaseMs?: number }) =>
    { ok: true; task: DispatchTask } | { ok: false; reason: string; currentRev?: number };
  /** Exact-claim rollback. 'on' mode only. */
  releaseClaim: (taskId: string, agentId: string, opts: { expectRev: number }) =>
    { ok: true } | { ok: false; reason: string };
  /** Deliver a bounded work contract to the worker's inbox. Returns a message id, or
   *  null when delivery is not possible (unknown inbox / non-durable provider). */
  deliver: (workerId: string, task: DispatchTask) => string | null;
  /** Renew a live lessee's lease (near-expiry keepalive). 'on' mode only. */
  renewLease: (taskId: string, agentId: string) => { ok: boolean };
  /** Reap dead/expired leases. 'on' mode only. Returns reset ids. */
  reapExpiredLeases: () => string[];

  /** Content-free audit sink (best-effort). */
  audit: (e: DispatchAuditEvent) => void;
  /** Log line (best-effort). */
  log?: (line: string) => void;
}

/** How near expiry (ms) a lease must be before we renew it — avoids rewriting the
 *  whole ledger on every tick for a lease that isn't close to expiring. */
const RENEW_WHEN_WITHIN_MS = 5 * 60_000;
/** Default lease length for a dispatched claim. */
const DISPATCH_LEASE_MS = 15 * 60_000;

export class DispatchController {
  private readonly deps: DispatchDeps;
  /** De-dupe observe-audit spam: taskId:workerId already logged this idle window. */
  private readonly observedMatches = new Set<string>();

  constructor(deps: DispatchDeps) {
    this.deps = deps;
  }

  private log(line: string): void {
    try { this.deps.log?.(`[dispatch] ${line}`); } catch { /* best-effort */ }
  }
  private audit(e: DispatchAuditEvent): void {
    try { this.deps.audit(e); } catch { /* audit must never break a tick */ }
  }

  /**
   * One reconciliation tick. Safe to call on a timer; a re-entrancy guard lives in
   * the caller (index.ts). Never throws (a strict-read throw ⇒ stand down).
   */
  tick(): void {
    const mode = this.normalizeMode(this.deps.mode());
    if (mode === 'off') return;

    // Tripwire: a foreign write means the human must reconcile before we touch the
    // ledger. Stand down entirely (no read-modify-write, no reap, no renew).
    if (this.deps.foreignLedgerWrite()) {
      this.audit({ at: Date.now(), mode, kind: 'stand-down', reason: 'foreign-write' });
      return;
    }

    let tasks: DispatchTask[];
    let projects: DispatchProjectConfig[];
    let agents: Record<string, DispatchAgent>;
    try {
      tasks = this.deps.readTasks();
      projects = this.deps.readProjects();
      agents = this.deps.readAgents();
    } catch (e) {
      // A corrupt/dup-id ledger threw — stand down; the human reconciles.
      this.audit({ at: Date.now(), mode, kind: 'stand-down', reason: 'ledger-error' });
      this.log(`stand down: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    // The STRICT read itself is what detects + latches a NEWLY foreign-written
    // ledger, so the pre-read check can be false while THIS read trips it. Re-check
    // after reading — in EVERY mode, so observe never emits matches from an
    // untrusted snapshot (Codex review).
    if (this.deps.foreignLedgerWrite()) {
      this.audit({ at: Date.now(), mode, kind: 'stand-down', reason: 'foreign-write' });
      return;
    }

    // Lease maintenance — 'on' only. REAP FIRST (reclaim dead/expired leases), THEN
    // renew the survivors. Doing it the other way round lets an ALREADY-EXPIRED lease
    // (negative time-to-expiry, which passes the near-expiry test) get renewed before
    // the reaper sees it, stranding the card 'doing' forever (Codex review).
    if (mode === 'on') {
      this.reap(mode);
      // Re-read after reaping so renewal + dispatch see the freed cards.
      try { tasks = this.deps.readTasks(); } catch { return; }
      if (this.deps.foreignLedgerWrite()) return;
      this.renewLiveLeases(tasks, agents);
    }

    this.dispatchPass(mode, tasks, projects, agents);
  }

  private normalizeMode(m: unknown): DispatchMode {
    return m === 'observe' || m === 'on' ? m : 'off';
  }

  // ── Dispatch pass ────────────────────────────────────────────────────────────

  private dispatchPass(
    mode: DispatchMode,
    tasks: DispatchTask[],
    projects: DispatchProjectConfig[],
    agents: Record<string, DispatchAgent>
  ): void {
    const projById = new Map(projects.map((p) => [p.id, p]));
    const now = Date.now();

    // Eligible cards, sorted deterministically (priority desc, createdAt asc, id asc).
    const eligibleCards = tasks
      .filter((t) => this.cardEligible(t, projById, tasks, now))
      .sort((a, b) =>
        (b.priority ?? 0) - (a.priority ?? 0) ||
        String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
        a.id.localeCompare(b.id));

    if (eligibleCards.length === 0) { this.observedMatches.clear(); return; }

    // Agents that ALREADY own an active card (a 'doing' card assigned to them, or a
    // live lease held by them). These are excluded even if they hit a Stop boundary
    // (e.g. mid-task idle, or a non-code card) — a worker never holds two concurrent
    // assignments (Codex review: the one-active-assignment guard must consult tasks,
    // not just agent state).
    const busyWithCard = new Set<string>();
    for (const t of tasks) {
      if (t.status === 'doing') {
        if (t.assignee) busyWithCard.add(t.assignee);
        if (t.lease && t.lease.until > now) busyWithCard.add(t.lease.agentId);
      }
    }

    // Free workers, least-flexible first (a specialised single-project worker before
    // a canWorkAnyProject floater) so a floater doesn't consume work only a
    // specialist could take.
    const freeWorkers = Object.values(agents)
      .filter((a) => !busyWithCard.has(a.id) && this.workerEligible(a))
      .sort((a, b) => this.flexibility(a) - this.flexibility(b) || a.id.localeCompare(b.id));

    if (freeWorkers.length === 0) return;

    const usedWorkers = new Set<string>();
    const seenThisTick = new Set<string>();

    for (const card of eligibleCards) {
      const proj = card.projectId ? projById.get(card.projectId) : undefined;
      if (!proj) continue;
      const worker = freeWorkers.find((w) =>
        !usedWorkers.has(w.id) &&
        this.workerCanTakeProject(w, proj) &&
        this.worktreeOk(w, proj));
      if (!worker) continue;

      usedWorkers.add(worker.id);
      const key = `${card.id}:${worker.id}`;
      seenThisTick.add(key);

      if (mode === 'observe') {
        // Content-free, de-duped audit — NO ledger mutation.
        if (!this.observedMatches.has(key)) {
          this.observedMatches.add(key);
          this.audit({ at: now, mode, kind: 'match', taskId: card.id, workerId: worker.id, projectId: proj.id, taskRev: card.rev ?? 0 });
          this.log(`observe: would dispatch ${card.id} → ${worker.id} (project ${proj.id})`);
        }
        continue;
      }

      // mode === 'on': CAS-claim → deliver → rollback on failure.
      this.claimAndDeliver(card, worker, proj, mode);
    }

    // Drop stale observe de-dupe entries no longer matched this tick.
    for (const k of [...this.observedMatches]) if (!seenThisTick.has(k)) this.observedMatches.delete(k);
  }

  private claimAndDeliver(card: DispatchTask, worker: DispatchAgent, proj: DispatchProjectConfig, mode: DispatchMode): void {
    const now = Date.now();
    const claim = this.deps.claimTask(card.id, worker.id, { expectRev: card.rev ?? 0, leaseMs: DISPATCH_LEASE_MS });
    if (!claim.ok) {
      // A stale rev / not-claimable just means another tick or a human got there
      // first — skip quietly (not an error).
      this.audit({ at: now, mode, kind: 'rejected', taskId: card.id, workerId: worker.id, projectId: proj.id, reason: claim.reason });
      return;
    }
    const claimedRev = claim.task.rev ?? ((card.rev ?? 0) + 1);
    const msgId = this.deps.deliver(worker.id, claim.task);
    if (!msgId) {
      // Delivery failed synchronously — roll back the EXACT claim (only if it's still
      // our pristine claim; releaseClaim refuses if it drifted).
      const rb = this.deps.releaseClaim(card.id, worker.id, { expectRev: claimedRev });
      this.audit({ at: now, mode, kind: 'rollback', taskId: card.id, workerId: worker.id, projectId: proj.id, taskRev: claimedRev, reason: rb.ok ? 'delivery-failed' : `delivery-failed;rollback-${rb.ok ? 'ok' : (rb as { reason: string }).reason}` });
      this.log(`dispatch: delivery to ${worker.id} failed for ${card.id}; rolled back (${rb.ok ? 'ok' : (rb as { reason: string }).reason})`);
      return;
    }
    this.audit({ at: now, mode, kind: 'dispatched', taskId: card.id, workerId: worker.id, projectId: proj.id, taskRev: claimedRev });
    this.log(`dispatch: ${card.id} → ${worker.id} (project ${proj.id}, rev ${claimedRev})`);
  }

  // ── Lease maintenance ────────────────────────────────────────────────────────

  /** Renew leases for LIVE lessees whose lease is near expiry — so a healthy,
   *  long-running worker isn't reaped mid-task. Only touches near-expiry leases to
   *  avoid rewriting the ledger every tick. */
  private renewLiveLeases(tasks: DispatchTask[], agents: Record<string, DispatchAgent>): void {
    const now = Date.now();
    const live = this.deps.liveIds();
    for (const t of tasks) {
      if (t.status !== 'doing' || !t.lease) continue;
      const lessee = agents[t.lease.agentId];
      if (!lessee || lessee.archived) continue;      // dead lessee → leave for the reaper
      if (!live.has(t.lease.agentId)) continue;       // no live PTY → leave for the reaper
      const ttl = t.lease.until - now;
      if (ttl <= 0) continue;                          // ALREADY expired → reaper's job, never renew
      if (ttl > RENEW_WHEN_WITHIN_MS) continue;        // not near expiry yet
      const r = this.deps.renewLease(t.id, t.lease.agentId);
      if (r.ok) this.audit({ at: now, mode: 'on', kind: 'renew', taskId: t.id, workerId: t.lease.agentId });
    }
  }

  private reap(mode: DispatchMode): void {
    const reset = this.deps.reapExpiredLeases();
    for (const id of reset) this.audit({ at: Date.now(), mode, kind: 'reap', taskId: id });
    if (reset.length) this.log(`reaped ${reset.length} dead/expired lease(s): ${reset.join(', ')}`);
  }

  // ── Eligibility predicates ───────────────────────────────────────────────────

  /** A card is dispatchable iff todo, unassigned, unleased, God-authored, project
   *  opted-in, and all deps accepted. */
  private cardEligible(
    t: DispatchTask,
    projById: Map<string, DispatchProjectConfig>,
    tasks: DispatchTask[],
    now: number
  ): boolean {
    if (t.status !== 'todo') return false;
    if (t.assignee) return false;
    if (t.lease && t.lease.until > now) return false;      // a live lease → not free
    if (!t.projectId) return false;
    const proj = projById.get(t.projectId);
    if (!proj) return false;
    if (!this.projectPulls(proj)) return false;
    // GOD-AUTHORED ONLY (human decision): meeting/webhook/github/human cards must be
    // triaged by God before a worker executes them.
    if ((t.source?.kind ?? '') !== 'god') return false;
    // All dependencies must be accepted-done. Missing / self / cyclic → not eligible.
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
    for (const dep of deps) {
      if (!dep || dep === t.id) return false;              // self-dep → block
      if (!this.deps.isDepSatisfied(dep, tasks)) return false;
    }
    return true;
  }

  private projectPulls(p: DispatchProjectConfig): boolean {
    return p.dispatchPolicy === 'pull-when-idle' || p.dispatchPolicy === 'auto';
  }

  /** A worker is free to pull iff it's a live, idle, non-archived plain worker with a
   *  drained inbox, no control block, and no lease/assignment already. */
  private workerEligible(a: DispatchAgent): boolean {
    if (!a || a.archived || a.isAssistant || a.isGod) return false;
    // Only plain workers pull autonomously — managers/orchestrators review + triage.
    if (a.orgRole && a.orgRole !== 'worker') return false;
    if (!this.deps.liveIds().has(a.id)) return false;       // must have a live PTY
    if (!this.deps.isAvailable(a.id)) return false;          // trusted safe idle boundary
    if (this.deps.isControlBlocked(a.id)) return false;      // paused/halted/awaiting approval
    if (this.deps.inboxBacklog(a.id) > 0) return false;      // undelivered mail first
    if (this.deps.canDeliverTo && !this.deps.canDeliverTo(a.id)) return false; // non-durable provider
    return true;
  }

  private workerCanTakeProject(a: DispatchAgent, proj: DispatchProjectConfig): boolean {
    if (a.canWorkAnyProject) return true;
    return Array.isArray(a.projects) && a.projects.includes(proj.id);
  }

  private worktreeOk(a: DispatchAgent, proj: DispatchProjectConfig): boolean {
    if (!this.deps.worktreeReadyFor) return true;
    const r = this.deps.worktreeReadyFor(a.id, proj);
    // null ⇒ not a code project / no repo ⇒ fine. false ⇒ dirty/unmerged ⇒ skip.
    return r === null || r === true;
  }

  /** Lower = less flexible (should be matched first). A single-project worker is
   *  less flexible than a floater. */
  private flexibility(a: DispatchAgent): number {
    if (a.canWorkAnyProject) return 1_000;
    return Array.isArray(a.projects) ? a.projects.length : 0;
  }
}
