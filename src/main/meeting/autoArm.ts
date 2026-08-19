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
import { meetingConfidence, ARM_THRESHOLD } from './meetingConfidence';
import type { NormalizedEvent } from './calendar';

export type ArmSource = 'detector' | 'calendar';

/** Redacted arm payload sent to the renderer (NO join URL). */
export interface ArmPrompt {
  source: ArmSource;
  windowId: number;
  title: string;
  app: string;
  /** Which conferencing product, if known (calendar source). */
  meetingProvider?: string;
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
  /** Fire an OS notification with Record/Dismiss; returns nothing. */
  notify: (prompt: ArmPrompt, onRecord: () => void, onDismiss: () => void) => void;
  now?: () => number;
}

export class AutoArmController extends EventEmitter {
  private readonly deps: AutoArmDeps;
  private readonly now: () => number;
  private countdownTimer: NodeJS.Timeout | null = null;
  private pending: ArmPrompt | null = null;
  private starting = false; // single-flight start lock
  /** Occurrence keys we've already armed, so a re-fire doesn't nag. Cleared on cancel/start. */
  private armedKeys = new Set<string>();

  constructor(deps: AutoArmDeps) {
    super();
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  /** Common gate: may we auto-arm at all right now? Fail-closed. */
  private canArm(): { ok: boolean; reason?: string } {
    const c = this.deps.cfg();
    if (!c.enabled) return { ok: false, reason: 'recorder disabled' };
    if (!c.autoArm) return { ok: false, reason: 'auto-arm off' };
    if (!c.consented) return { ok: false, reason: 'automation not consented' };
    if (this.deps.isRecording()) return { ok: false, reason: 'already recording' };
    if (this.starting) return { ok: false, reason: 'start in progress' };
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
    // Correlate: the sole armable window on screen is the meeting; if none/ambiguous,
    // still arm on the calendar signal but target the best meeting-app window.
    const armable = windows.filter((w) => meetingConfidence(w).armable);
    const w = armable.length === 1 ? armable[0] : undefined;
    if (!w) return; // no clear window yet — the detector will arm when the call window appears
    this.armedKeys.add(key);
    this.raise({
      source: 'calendar', windowId: w.windowId, title: ev.title || w.title, app: w.app,
      meetingProvider: ev.meetingProvider
    });
  }

  /** Raise the prompt: OS notification + renderer banner + (optional) countdown. */
  private raise(prompt: ArmPrompt): void {
    const c = this.deps.cfg();
    // Cancel any prior pending arm (new candidate supersedes).
    this.clearCountdown();
    this.pending = prompt;

    const record = (): void => { void this.acceptNow('user'); };
    const dismiss = (): void => { this.cancel('dismissed'); };

    if (c.autoArmCountdownAccept) {
      const ms = Math.max(3000, c.autoArmCountdownMs || 5000);
      prompt.countdownMs = ms;
      prompt.deadline = this.now() + ms;
      this.countdownTimer = setTimeout(() => { void this.acceptNow('countdown'); }, ms);
      this.countdownTimer.unref?.();
    }
    try { this.deps.notify(prompt, record, dismiss); } catch { /* best-effort */ }
    try { this.emit('arm', prompt); } catch { /* best-effort */ }
  }

  /** The user (or another window) explicitly cancelled/dismissed the pending arm. */
  cancel(reason: 'dismissed' | 'superseded' | 'gate' = 'dismissed'): void {
    this.clearCountdown();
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
    this.clearCountdown();

    // Re-validate the whole envelope at the moment of start.
    const gate = this.canArm();
    if (!gate.ok) { this.cancel('gate'); return { ok: false, reason: gate.reason }; }
    if (!this.deps.permissionsOk()) {
      // Never auto-start into a black/failed recording — downgrade to prompt-only.
      this.cancel('gate');
      try { this.emit('needs-permission', { windowId: p.windowId }); } catch { /* best-effort */ }
      return { ok: false, reason: 'screen/mic permission not granted' };
    }
    // The exact candidate window must still be on screen.
    const windows = await this.deps.listWindows().catch(() => [] as CaptureWindow[]);
    const still = windows.find((w) => w.windowId === p.windowId && w.onScreen);
    if (!still) { this.cancel('gate'); return { ok: false, reason: 'candidate window gone' }; }

    this.starting = true;
    try {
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
    this.pending = null;
    this.armedKeys.clear();
  }

  /** Expose whether something is currently armed (for status IPC). */
  armedPrompt(): ArmPrompt | null { return this.pending; }
}

export { ARM_THRESHOLD };
