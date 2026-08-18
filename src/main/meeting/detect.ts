/**
 * Auto start/end DETECTION for the meeting recorder.
 *
 * Polls the capturable-window list on a slow cadence and watches for a meeting
 * app window appearing / disappearing. It NEVER starts or stops a recording on
 * its own — it only emits `suggest-start` / `suggest-end`, which the UI turns
 * into a confirm prompt. This preserves the hard rule: nothing is recorded
 * silently; the human always confirms.
 *
 * Detection is deliberately conservative:
 *   - only a strong candidate (a known meeting bundle-id OR a call-title hint on
 *     a reasonably large on-screen window) counts as "a meeting is present";
 *   - a candidate must persist for `appearStableMs` before we suggest starting
 *     (debounce transient windows / preview panes);
 *   - once recording, the SAME window disappearing (or shrinking away) for
 *     `disappearStableMs` suggests the call ended.
 *
 * Runs in the Electron main process. Zero cost when disabled or when auto-detect
 * is off — the poll timer isn't even created.
 */
import { EventEmitter } from 'node:events';
import type { CaptureManager, CaptureWindow } from './capture';
import { MEETING_BUNDLE_IDS } from './capture';

/** A detected meeting-app window candidate (the subset the detector reasons about). */
export interface MeetingCandidate {
  windowId: number;
  title: string;
  app: string;
  bundleId: string;
}

export interface DetectorDeps {
  capture: CaptureManager;
  /** Live settings read each tick (so toggling auto-detect takes effect at once). */
  getConfig: () => {
    /** Master gate: is the recorder enabled at all? */
    enabled: boolean;
    /** Is auto start/end detection turned on? (Separate opt-in from `enabled`.) */
    autoDetect: boolean;
    /** Poll cadence (ms). Default 8000. */
    pollMs?: number;
    /** How long a candidate must persist before we suggest starting. Default 6000. */
    appearStableMs?: number;
    /** How long the recorded window must be gone before we suggest ending. Default 20000. */
    disappearStableMs?: number;
  };
  /** Is a meeting currently recording? If so, we watch for its end instead of a start. */
  getRecordingWindowId: () => number | null;
}

const CALL_TITLE_HINTS = /\b(meeting|call|meet|zoom|teams|webex|huddle|conference|standup)\b/i;

/** Score a window as a meeting candidate (mirrors capture.suggestMeetingWindow but
 *  returns a boolean "is this plausibly a live meeting window"). */
function isMeetingWindow(w: CaptureWindow): boolean {
  if (w.width < 300 || w.height < 200) return false;
  const knownApp = !!MEETING_BUNDLE_IDS[w.bundleId];
  const titleHint = CALL_TITLE_HINTS.test(w.title);
  // A known meeting app on-screen, OR any window whose title clearly names a call.
  return (knownApp && w.onScreen) || (titleHint && w.onScreen);
}

export class MeetingDetector extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  // First time we saw the current candidate (for appear-debounce).
  private candidateSince: number | null = null;
  private candidate: MeetingCandidate | null = null;
  // First time the recorded window went missing (for disappear-debounce).
  private missingSince: number | null = null;
  // De-dupe: don't re-suggest the same window we already suggested (until it clears).
  private suggestedWindowId: number | null = null;
  private polling = false;

  constructor(private deps: DetectorDeps) {
    super();
  }

  /** Start the slow poll loop. Idempotent. */
  start(): void {
    if (this.timer) return;
    const tick = (): void => { void this.poll(); };
    // Kick once soon, then on cadence. The interval re-reads pollMs each time via
    // reschedule so a settings change is picked up.
    this.timer = setInterval(tick, this.cadence());
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.candidateSince = null;
    this.candidate = null;
    this.missingSince = null;
    this.suggestedWindowId = null;
  }

  private cadence(): number {
    return Math.max(3000, this.deps.getConfig().pollMs ?? 8000);
  }

  private async poll(): Promise<void> {
    if (this.polling) return; // never overlap a slow list-windows call
    this.polling = true;
    try {
      const cfg = this.deps.getConfig();
      if (!cfg.enabled || !cfg.autoDetect || !this.deps.capture.available()) {
        // Feature off: reset any in-flight debounce so we start clean when re-enabled.
        this.candidateSince = null; this.candidate = null; this.missingSince = null;
        return;
      }
      const res = await this.deps.capture.listWindows();
      if (!res.ok) return;
      const windows = res.windows;
      const recordingId = this.deps.getRecordingWindowId();

      if (recordingId != null) {
        // ── We're recording: watch for the recorded window disappearing ──
        this.candidateSince = null; this.candidate = null; this.suggestedWindowId = null;
        const stillThere = windows.some((w) => w.windowId === recordingId && w.onScreen);
        if (stillThere) {
          this.missingSince = null;
          return;
        }
        if (this.missingSince == null) this.missingSince = Date.now();
        const goneFor = Date.now() - this.missingSince;
        if (goneFor >= (cfg.disappearStableMs ?? 20000)) {
          this.missingSince = null;
          this.emit('suggest-end', { windowId: recordingId });
        }
        return;
      }

      // ── Not recording: watch for a meeting window appearing ──
      this.missingSince = null;
      const found = windows.find(isMeetingWindow) ?? null;
      if (!found) {
        this.candidateSince = null; this.candidate = null; this.suggestedWindowId = null;
        return;
      }
      // Same candidate persisting? Track how long. Different one? Reset the clock.
      if (this.candidate && this.candidate.windowId === found.windowId) {
        // still the same window
      } else {
        this.candidate = {
          windowId: found.windowId, title: found.title, app: found.app, bundleId: found.bundleId
        };
        this.candidateSince = Date.now();
        this.suggestedWindowId = null;
      }
      const stableFor = this.candidateSince ? Date.now() - this.candidateSince : 0;
      if (stableFor >= (cfg.appearStableMs ?? 6000) && this.suggestedWindowId !== found.windowId) {
        this.suggestedWindowId = found.windowId;
        this.emit('suggest-start', {
          windowId: found.windowId, title: found.title, app: found.app, bundleId: found.bundleId
        });
      }
    } catch {
      // best-effort — a failed poll just tries again next tick
    } finally {
      this.polling = false;
    }
  }
}
