/**
 * AutoArmController (Phase J) — turns a detected live meeting/call (from the window
 * detector OR a live calendar event) into a PRE-FOCUSED "Record now" prompt, never a
 * silent recording.
 *
 * Two arm sources:
 *   - detector 'suggest-start' → gated through meetingConfidence (high bar; fail-closed).
 *   - calendar 'armable' event → correlated to an on-screen meeting-app window.
 *
 * On a valid arm it:
 *   1. Fires an OS notification (visible even when the app is hidden) with a Record /
 *      Dismiss action, AND
 *   2. Emits 'arm' to the renderer so the in-app banner shows a countdown, AND
 *   3. If autoArmCountdownAccept is on, starts a cancellable countdown; when it elapses
 *      (and the candidate is STILL valid) it calls startRecording directly.
 *
 * SAFETY ENVELOPE (Codex plan review) — before ANY auto-start it re-validates:
 *   - recorder enabled + auto-arm on + consent recorded,
 *   - the exact candidate window is still on screen,
 *   - capture sidecar available + Screen-Recording + Microphone TCC granted,
 *   - no capture already active/finalizing,
 *   - single-flight start lock.
 * A failed gate downgrades to "prompt only" (never silently proceeds).
 */
import { EventEmitter } from 'node:events';
import type { CaptureWindow } from './capture';
import { meetingConfidence, windowProviderCompatible, ARM_THRESHOLD } from './meetingConfidence';
import { scrubUrls, type NormalizedEvent, type MeetingProvider } from './calendar';

export type ArmSource = 'detector' | 'calendar';

/** Redacted arm payload sent to the renderer (NO join URL). */
export interface ArmPrompt {
  source: ArmSource;
  windowId: number;
  title: string;
  app: string;
  /** Which conferencing product, if known (calendar source). Used to re-correlate the
   *  window at accept time so we never record the wrong meeting. */
  meetingProvider?: MeetingProvider;
  /** Whether a countdown auto-accept is running, and when it fires. */
  countdownMs?: number;
  deadline?: number; // epoch ms the countdown fires (if any)
  /** Confidence 0..100 (detector source). */
  confidence?: number;
}

export interface AutoArmDeps {
  /** Live config snapshot. */
  cfg: () => {
    enabled: boolean;
    autoArm: boolean;
    autoArmCountdownAccept: boolean;
    autoArmCountdownMs: number;
    consented: boolean;
  };
  /** Is a capture already active/finalizing? */
  isRecording: () => boolean;
  /** Capture sidecar available? */
  captureAvailable: () => boolean;
  /** Screen-Recording + Microphone permission both granted? */
  permissionsOk: () => boolean;
  /** Current on-screen windows (for candidate re-validation). */
  listWindows: () => Promise<CaptureWindow[]>;
  /** Start a recording for a window. Returns ok. `origin` is audited. */
  startRecording: (args: { windowId: number; title: string; app: string; origin: 'detector' | 'calendar' }) => Promise<boolean>;
  /** Fire an OS notification with Record/Dismiss. Returns TRUE only if a VISIBLE surface
   *  was actually shown (e.g. an OS notification was posted). A countdown auto-accept is
   *  only started when a visible surface is confirmed — otherwise we stay prompt-only and
   *  never silently record (Codex review P1-3). */
  notify: (prompt: ArmPrompt, onRecord: () => void, onDismiss: () => void) => boolean;
  now?: () => number;
}

export class AutoArmController extends EventEmitter {
  private readonly deps: AutoArmDeps;
  private readonly now: () => number;
  private countdownTimer: NodeJS.Timeout | null = null;
  private pending: ArmPrompt | null = null;
  private starting = false; // single-flight start lock
  /** Monotonic token for the CURRENT armed prompt. acceptNow() captures it before any
   *  await; if cancel()/reset()/a newer arm bumps it, the in-flight accept aborts rather
   *  than starting a recording for a prompt that was since dismissed (Codex review P1-5). */
  private armGen = 0;
  /** Occurrence keys we've already armed, so a re-fire doesn't nag. Cleared on cancel/start. */
  private armedKeys = new Set<string>();

  constructor(deps: AutoArmDeps) {
    super();
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  /** Common gate: may we auto-arm at all right now? Fail-closed. When `holdingStartLock`
   *  is true the caller (acceptNow) already owns the single-flight start lock, so its own
   *  `starting` flag must NOT be treated as a competing start. */
  private canArm(holdingStartLock = false): { ok: boolean; reason?: string } {
    const c = this.deps.cfg();
    if (!c.enabled) return { ok: false, reason: 'recorder disabled' };
    if (!c.autoArm) return { ok: false, reason: 'auto-arm off' };
    if (!c.consented) return { ok: false, reason: 'automation not consented' };
    if (this.deps.isRecording()) return { ok: false, reason: 'already recording' };
    if (!holdingStartLock && this.starting) return { ok: false, reason: 'start in progress' };
    if (!this.deps.captureAvailable()) return { ok: false, reason: 'capture unavailable' };
    return { ok: true };
  }

  /** Handle a detector suggest-start: gate through confidence, then arm. */
  async onDetectorSuggest(p: { windowId: number; title: string; app: string; bundleId: string }): Promise<void> {
    const gate = this.canArm();
    if (!gate.ok) return; // the passive suggestion path still runs elsewhere
    const windows = await this.deps.listWindows().catch(() => [] as CaptureWindow[]);
    const w = windows.find((x) => x.windowId === p.windowId);
    if (!w) return;
    const conf = meetingConfidence(w);
    if (!conf.armable) return; // below the auto-arm bar → suggestion only
    // Ambiguity guard: if MORE than one window is armable, don't guess.
    const armableCount = windows.filter((x) => meetingConfidence(x).armable).length;
    if (armableCount !== 1) return;
    const key = `detector:${w.windowId}`;
    if (this.armedKeys.has(key)) return;
    this.armedKeys.add(key);
    this.raise({ source: 'detector', windowId: w.windowId, title: w.title, app: w.app, confidence: conf.score });
  }

  /** Handle a calendar 'armable' event: correlate to an on-screen meeting-app window. */
  async onCalendarArmable(ev: NormalizedEvent): Promise<void> {
    const gate = this.canArm();
    if (!gate.ok) return;
    const key = `calendar:${ev.accountId}:${ev.id}:${ev.startsAt}`;
    if (this.armedKeys.has(key)) return;
    const windows = await this.deps.listWindows().catch(() => [] as CaptureWindow[]);
    // CORRELATE the event to the RIGHT window (Codex review P1-6): among the armable
    // windows, require EXACTLY ONE that is provider-compatible with this event (a Meet
    // event must map to a Meet/Chrome-Meet window, never a stray Zoom/Teams window). If
    // zero or more than one match, fail closed — don't guess which call to record.
    const armable = windows.filter((w) => meetingConfidence(w).armable);
    const matches = armable.filter((w) => windowProviderCompatible(w, ev.meetingProvider));
    const w = matches.length === 1 ? matches[0] : undefined;
    if (!w) return; // no unambiguous provider-matched window yet — the detector arms later
    this.armedKeys.add(key);
    // Title is scrubbed centrally in raise() (Codex review round-2 #12).
    this.raise({
      source: 'calendar', windowId: w.windowId, title: ev.title || w.title, app: w.app,
      meetingProvider: ev.meetingProvider
    });
  }

  /** Raise the prompt: OS notification + renderer banner + (optional) countdown. */
  private raise(prompt: ArmPrompt): void {
    const c = this.deps.cfg();
    // Cancel any prior pending arm (new candidate supersedes) and bump the generation so
    // any in-flight accept for the previous prompt aborts.
    this.clearCountdown();
    this.armGen++;
    const gen = this.armGen;
    // CENTRAL scrub: EVERY prompt title (detector OR calendar) is untrusted window/event
    // text that could embed a join-link secret; scrub here so no source can leak it to the
    // renderer / OS notification / meeting log (Codex review round-2 #12).
    prompt.title = scrubUrls(prompt.title) || prompt.app || 'Meeting';
    this.pending = prompt;

    // Gen-BOUND actions: a retained OS notification for an OLD prompt must not accept/cancel
    // a NEWER one. Each callback checks it's still the current generation (Codex round-2 #5).
    const record = (): void => { if (gen === this.armGen) void this.acceptNow('user'); };
    const dismiss = (): void => { if (gen === this.armGen) this.cancel('dismissed'); };

    // Decide the countdown BEFORE presenting either surface, so a delivered notification can
    // actually disclose the countdown (Codex round-2 #3). The countdown is only *committed*
    // (timer started) once a visible surface is confirmed by notify().
    const runCountdown = c.autoArmCountdownAccept;
    if (runCountdown) {
      const ms = Math.max(3000, c.autoArmCountdownMs || 5000);
      prompt.countdownMs = ms;
      prompt.deadline = this.now() + ms;
    }
    // In-app banner first (with countdown metadata already populated).
    try { this.emit('arm', prompt); } catch { /* best-effort */ }
    // OS notification. notify() returns TRUE only if a VISIBLE surface was actually shown.
    let shown = false;
    try { shown = this.deps.notify(prompt, record, dismiss) === true; } catch { shown = false; }

    // Only ARM the auto-accept timer when a visible surface is confirmed — otherwise strip
    // the countdown metadata back off and stay prompt-only (never a silent recording).
    if (runCountdown && shown) {
      this.countdownTimer = setTimeout(() => { if (gen === this.armGen) void this.acceptNow('countdown'); }, prompt.countdownMs!);
      this.countdownTimer.unref?.();
    } else if (runCountdown && !shown) {
      prompt.countdownMs = undefined;
      prompt.deadline = undefined;
      try { this.emit('arm', prompt); } catch { /* best-effort */ } // re-emit corrected (no countdown)
    }
  }

  /** The user (or another window) explicitly cancelled/dismissed the pending arm. */
  cancel(reason: 'dismissed' | 'superseded' | 'gate' = 'dismissed'): void {
    this.clearCountdown();
    this.armGen++; // invalidate any in-flight acceptNow for the prompt being cancelled
    const p = this.pending;
    this.pending = null;
    if (p) { try { this.emit('disarm', { windowId: p.windowId, reason }); } catch { /* best-effort */ } }
  }

  private clearCountdown(): void {
    if (this.countdownTimer) { clearTimeout(this.countdownTimer); this.countdownTimer = null; }
  }

  /** Accept the pending arm and start recording, after a FULL re-validation of the
   *  safety envelope. `by` is audited (user click vs countdown auto-accept). */
  async acceptNow(by: 'user' | 'countdown'): Promise<{ ok: boolean; reason?: string }> {
    const p = this.pending;
    if (!p) return { ok: false, reason: 'nothing armed' };
    if (this.starting) return { ok: false, reason: 'already starting' };
    // CLAIM the prompt: capture its generation and take the single-flight lock BEFORE any
    // await, so a dismiss/reset/supersede during the (up to 15s) window lookup invalidates
    // this accept instead of starting a stale recording (Codex review P1-5).
    const gen = this.armGen;
    this.starting = true;
    this.clearCountdown();
    try {
      // Re-validate the whole envelope at the moment of start (we already hold the start
      // lock, so canArm must not count our own `starting` flag against us).
      const gate = this.canArm(true);
      if (!gate.ok) { this.cancel('gate'); return { ok: false, reason: gate.reason }; }
      if (!this.deps.permissionsOk()) {
        // Never auto-start into a black/failed recording — downgrade to prompt-only.
        this.cancel('gate');
        try { this.emit('needs-permission', { windowId: p.windowId }); } catch { /* best-effort */ }
        return { ok: false, reason: 'screen/mic permission not granted' };
      }
      // Enumerate windows, then re-check the prompt is STILL the current one (not cancelled
      // / superseded during the await) before committing to a recording.
      const windows = await this.deps.listWindows().catch(() => [] as CaptureWindow[]);
      if (gen !== this.armGen || this.pending !== p) return { ok: false, reason: 'arm superseded' };
      const still = windows.find((w) => w.windowId === p.windowId && w.onScreen);
      if (!still) { this.cancel('gate'); return { ok: false, reason: 'candidate window gone' }; }
      // The window must STILL be an armable meeting (confidence can drop, e.g. a call
      // ended and the app fell back to a chat window on the same id).
      const conf = meetingConfidence(still);
      if (!conf.armable) { this.cancel('gate'); return { ok: false, reason: 'window no longer a meeting' }; }
      // For a calendar-origin arm, the window must STILL be provider-compatible with the
      // event, so we never record an unrelated call that happens to share the id (P1-6).
      if (p.source === 'calendar' && p.meetingProvider && !windowProviderCompatible(still, p.meetingProvider)) {
        this.cancel('gate'); return { ok: false, reason: 'window no longer matches the meeting' };
      }

      const origin = p.source === 'calendar' ? 'calendar' as const : 'detector' as const;
      const ok = await this.deps.startRecording({ windowId: p.windowId, title: p.title, app: p.app, origin });
      this.pending = null;
      try { this.emit('armed-started', { windowId: p.windowId, by, source: p.source, ok }); } catch { /* best-effort */ }
      return { ok };
    } finally {
      this.starting = false;
    }
  }

  /** Reset transient arm state (e.g. on recorder stop / settings change). */
  reset(): void {
    this.clearCountdown();
    this.armGen++; // invalidate any in-flight acceptNow
    this.pending = null;
    this.armedKeys.clear();
  }

  /** Expose whether something is currently armed (for status IPC). */
  armedPrompt(): ArmPrompt | null { return this.pending; }
}

export { ARM_THRESHOLD };
