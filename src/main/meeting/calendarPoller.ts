/**
 * CalendarPoller (Phase J) — polls connected calendar accounts on a rolling window,
 * caches normalized occurrences in memory, and emits:
 *   - 'upcoming'  (UpcomingEventDTO[])  whenever the cache refreshes (for the panel)
 *   - 'armable'   (NormalizedEvent)     when an online-meeting event becomes live
 *
 * Design (Codex plan review):
 *   - Rolling window poll with jitter; exact one-shot timers for near-term arm points
 *     so we don't miss a start between polls.
 *   - Refresh on demand (wake/unlock/clock-change/account-change) via refreshNow().
 *   - Event DETAILS (join URLs) stay in memory only; the emitted 'upcoming' list is the
 *     REDACTED DTO. 'armable' carries the full event for main-side correlation only.
 *   - Never throws to callers; a failing account is simply skipped this cycle.
 */
import { EventEmitter } from 'node:events';
import {
  fetchUpcoming, redactEvent, isArmableNow,
  type NormalizedEvent, type UpcomingEventDTO
} from './calendar';
import type { OAuthProviderId } from '../../shared/integrations';

const WINDOW_AHEAD_MS = 12 * 60 * 60_000;  // look 12h ahead
const POLL_INTERVAL_MS = 5 * 60_000;       // base cadence
const POLL_JITTER_MS = 30_000;             // ± jitter to avoid thundering herd
/** Don't re-arm the same occurrence more than once. */
const ARM_DEDUP_MS = 30 * 60_000;

export interface CalendarPollerDeps {
  /** Accounts to poll: id + provider. */
  accounts: () => Array<{ accountId: string; provider: OAuthProviderId }>;
  /** Get a fresh access token for an account (TokenManager.getAccessToken). */
  getToken: (accountId: string) => Promise<string | null>;
  /** Force a token refresh (used once on a 401 before giving up for the cycle). */
  forceToken?: (accountId: string) => Promise<string | null>;
  /** Lead time (ms) before start to consider an event armable. */
  leadMs: () => number;
  /** Whether calendar reading is enabled at all. */
  enabled: () => boolean;
  /** Whether calendar-driven auto-arm is on (gates 'armable' emission). */
  autoArmFromCalendar: () => boolean;
  now?: () => number;
}

export class CalendarPoller extends EventEmitter {
  private readonly deps: CalendarPollerDeps;
  private readonly now: () => number;
  private cache: NormalizedEvent[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private armTimers: NodeJS.Timeout[] = [];
  private armedRecently = new Map<string, number>(); // occurrenceKey -> armedAt
  private running = false;
  private inFlight = false;
  /** Bumped on every stop(); a refresh started before the bump must NOT commit its cache
   *  or schedule arm timers after a teardown (Codex review P2-16). */
  private runGen = 0;

  constructor(deps: CalendarPollerDeps) {
    super();
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.refreshNow();
    this.scheduleNextPoll();
  }

  stop(): void {
    this.running = false;
    this.runGen++; // invalidate any in-flight refresh so it can't repopulate after stop
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    this.clearArmTimers();
    this.cache = [];
  }

  /** Current cache as a redacted DTO list, sorted by start. Available even when
   *  auto-arm is off — the panel wants to show what's coming up. */
  upcoming(): UpcomingEventDTO[] {
    return this.cache
      .filter((e) => !e.cancelled)
      .slice()
      .sort((a, b) => a.startsAt - b.startsAt)
      .map(redactEvent);
  }

  private scheduleNextPoll(): void {
    if (!this.running) return;
    const jitter = (Math.random() * 2 - 1) * POLL_JITTER_MS;
    const delay = Math.max(30_000, POLL_INTERVAL_MS + jitter);
    this.pollTimer = setTimeout(() => { void this.refreshNow(); this.scheduleNextPoll(); }, delay);
    this.pollTimer.unref?.();
  }

  /** Force a refresh right now (also used on wake/unlock/account-change). */
  async refreshNow(): Promise<void> {
    if (!this.running || this.inFlight) return;
    if (!this.deps.enabled()) { this.cache = []; this.emitUpcoming(); this.clearArmTimers(); return; }
    const gen = this.runGen;
    this.inFlight = true;
    try {
      const start = this.now();
      const end = start + WINDOW_AHEAD_MS;
      const all: NormalizedEvent[] = [];
      for (const { accountId, provider } of this.deps.accounts()) {
        const token = await this.deps.getToken(accountId).catch(() => null);
        // Bail out of the whole cycle if we were stopped/disabled mid-fetch — do NOT
        // commit a cache or arm timers after a teardown (Codex review P2-16).
        if (gen !== this.runGen || !this.running || !this.deps.enabled()) return;
        if (!token) continue;
        let res = await fetchUpcoming(provider, accountId, token, start, end);
        // On a 401 the access token was revoked before its nominal expiry — force ONE
        // refresh and retry, rather than silently returning no events until the skew
        // window elapses (Codex review P2-18).
        if (res.unauthorized && this.deps.forceToken) {
          const fresh = await this.deps.forceToken(accountId).catch(() => null);
          if (gen !== this.runGen || !this.running || !this.deps.enabled()) return;
          if (fresh) res = await fetchUpcoming(provider, accountId, fresh, start, end);
        }
        if (gen !== this.runGen || !this.running || !this.deps.enabled()) return;
        all.push(...res.events);
      }
      if (gen !== this.runGen || !this.running || !this.deps.enabled()) return;
      this.cache = all;
      this.emitUpcoming();
      this.scheduleArmTimers();
      this.evaluateArmable(); // catch anything already live right now
    } finally {
      this.inFlight = false;
    }
  }

  private emitUpcoming(): void {
    try { this.emit('upcoming', this.upcoming()); } catch { /* best-effort */ }
  }

  private clearArmTimers(): void {
    for (const t of this.armTimers) clearTimeout(t);
    this.armTimers = [];
  }

  /** Set exact one-shot timers at each event's arm point (start - lead) so we fire
   *  precisely even if it falls between polls. */
  private scheduleArmTimers(): void {
    this.clearArmTimers();
    if (!this.deps.autoArmFromCalendar()) return;
    const now = this.now();
    const lead = Math.max(0, this.deps.leadMs());
    for (const e of this.cache) {
      const armAt = e.startsAt - lead;
      const delay = armAt - now;
      // Only near-term (within the poll window) and future arm points get a timer;
      // already-live ones are handled by evaluateArmable().
      if (delay > 0 && delay < POLL_INTERVAL_MS * 2) {
        const t = setTimeout(() => this.evaluateArmable(), delay + 500);
        t.unref?.();
        this.armTimers.push(t);
      }
    }
  }

  private occKey(e: NormalizedEvent): string {
    return `${e.accountId}:${e.id}:${e.startsAt}`;
  }

  /** Emit 'armable' for any event that is live-now and hasn't been armed recently. */
  private evaluateArmable(): void {
    if (!this.deps.autoArmFromCalendar()) return;
    const now = this.now();
    const lead = Math.max(0, this.deps.leadMs());
    // GC old dedup entries.
    for (const [k, t] of this.armedRecently) if (now - t > ARM_DEDUP_MS) this.armedRecently.delete(k);
    for (const e of this.cache) {
      if (!isArmableNow(e, now, lead)) continue;
      const key = this.occKey(e);
      if (this.armedRecently.has(key)) continue;
      this.armedRecently.set(key, now);
      try { this.emit('armable', e); } catch { /* best-effort */ }
    }
  }
}
