/**
 * Meeting confidence (Phase J) — a HIGHER bar than the detector's suggest-only
 * `isMeetingWindow`, used to decide whether a detected window is trustworthy enough to
 * AUTO-ARM (raise a pre-focused Record prompt) rather than merely suggest.
 *
 * The detector's rule ("any on-screen Teams window ≥300×200, OR any title with 'call'")
 * is fine for a passive suggestion but too loose to auto-arm on: a generic Chrome
 * window, an idle Teams main window, or a chat window would all trip it (Codex plan
 * review). Auto-arm must FAIL CLOSED on ambiguity.
 *
 * We return a 0..100 confidence + a reason, and a boolean `armable` above a high
 * threshold. Pure + deterministic → unit-testable.
 */
import { MEETING_BUNDLE_IDS, type CaptureWindow } from './capture';

/** Strong signal a window is an ACTIVE call, not just the app being open. */
const ACTIVE_CALL_TITLE = /\b(meeting|call|huddle|conference|standup|is presenting|in a call|\d{1,2}:\d{2})\b/i;
/** Generic/ambiguous titles that must NOT auto-arm on their own. */
const CHATTY_TITLE = /\b(chat|activity|calendar|files|teams|home|inbox|feed)\b/i;
/** Dedicated call-app bundle ids (a call in these is unambiguous). */
const DEDICATED_CALL_APPS = new Set(['us.zoom.xos', 'com.webex.meetingmanager', 'com.cisco.webexmeetingsapp']);
/** Browser bundle ids — a call here needs a meeting host in the title to be trusted. */
const BROWSER_APPS = new Set(['com.google.Chrome', 'com.microsoft.edgemac', 'org.mozilla.firefox', 'com.apple.Safari']);

export interface Confidence { score: number; armable: boolean; reason: string }

/** Threshold at/above which a window is trustworthy enough to auto-arm. */
export const ARM_THRESHOLD = 70;

export function meetingConfidence(w: CaptureWindow): Confidence {
  // Off-screen / tiny / minimized → never auto-arm.
  if (!w.onScreen) return { score: 0, armable: false, reason: 'off-screen' };
  if (w.width < 640 || w.height < 400) return { score: 10, armable: false, reason: 'window too small for a call' };

  const title = w.title || '';
  const knownApp = !!MEETING_BUNDLE_IDS[w.bundleId];
  const activeTitle = ACTIVE_CALL_TITLE.test(title);
  const chatty = CHATTY_TITLE.test(title) && !activeTitle;

  let score = 0;
  const reasons: string[] = [];

  if (DEDICATED_CALL_APPS.has(w.bundleId)) {
    // Zoom/Webex on-screen at call size is almost always an actual meeting.
    score += 60; reasons.push('dedicated call app');
  } else if (BROWSER_APPS.has(w.bundleId)) {
    // A browser only counts with an explicit meeting title (Meet/Teams web).
    if (!activeTitle) return { score: 20, armable: false, reason: 'generic browser window (no call in title)' };
    score += 35; reasons.push('browser with call title');
  } else if (w.bundleId === 'com.microsoft.teams' || w.bundleId === 'com.microsoft.teams2') {
    // Teams: the MAIN window (chat/activity/calendar) is NOT a call. Require an active
    // call title (or a separate large call window without a chatty title).
    if (chatty) return { score: 25, armable: false, reason: 'Teams main window (not a call)' };
    score += 40; reasons.push('Teams window');
  } else if (knownApp) {
    score += 40; reasons.push('known meeting app');
  } else {
    // Unknown app: only a very explicit active-call title earns anything.
    if (!activeTitle) return { score: 15, armable: false, reason: 'unknown app, no call title' };
    score += 20; reasons.push('unknown app with call title');
  }

  if (activeTitle) { score += 30; reasons.push('active-call title'); }
  if (w.active) { score += 10; reasons.push('foreground'); }
  if (w.width >= 900 && w.height >= 600) { score += 10; reasons.push('call-sized'); }
  if (chatty) { score -= 25; reasons.push('chatty title (penalized)'); }

  score = Math.max(0, Math.min(100, score));
  return { score, armable: score >= ARM_THRESHOLD, reason: reasons.join(', ') || 'no signals' };
}

/** Given all windows, is there exactly ONE armable candidate? Ambiguity (0 or >1)
 *  fails closed — we don't guess which of two calls to record. Returns the sole
 *  armable window or null. */
export function soleArmableWindow(windows: CaptureWindow[]): CaptureWindow | null {
  const armable = windows.filter((w) => meetingConfidence(w).armable);
  return armable.length === 1 ? armable[0] : null;
}

/** Which conferencing provider(s) a given window's app can plausibly host. Used to
 *  CORRELATE a calendar event (which knows its provider) to the on-screen window, so a
 *  Google-Meet calendar event never auto-records an unrelated Zoom/Teams window
 *  (Codex review P1-6). Teams/Zoom/Webex apps map to their provider; a browser can host
 *  Meet/Teams/Zoom/Webex web calls so it matches any. Unknown provider matches nothing. */
/** All conferencing providers a BROWSER window title unambiguously names. Returns 0, 1, or
 *  many. A single-element result is the only trustworthy correlation signal for a browser. */
export function browserTitleProviders(title: string | undefined): Array<'teams' | 'meet' | 'zoom' | 'webex'> {
  const t = (title || '').toLowerCase();
  const out: Array<'teams' | 'meet' | 'zoom' | 'webex'> = [];
  if (/\bmeet\b|meet\.google/.test(t)) out.push('meet');
  if (/\bteams\b/.test(t)) out.push('teams');
  if (/\bzoom\b/.test(t)) out.push('zoom');
  if (/\bwebex\b/.test(t)) out.push('webex');
  return out;
}

export function windowProviderCompatible(
  w: CaptureWindow,
  provider: 'teams' | 'meet' | 'zoom' | 'webex' | 'unknown'
): boolean {
  if (provider === 'unknown') return false; // never correlate on an unknown provider
  const b = w.bundleId;
  if (BROWSER_APPS.has(b)) {
    // A browser window can host any web call. Classify the title ONCE and require EXACTLY
    // ONE provider marker — a title like "Meet agenda - Zoom Meeting" is ambiguous and must
    // NOT correlate to either (Codex review round-2 #6). Only an unambiguous single-provider
    // browser title matching the event's provider is trusted.
    const markers = browserTitleProviders(w.title);
    return markers.length === 1 && markers[0] === provider;
  }
  if (provider === 'zoom') return b === 'us.zoom.xos';
  if (provider === 'webex') return b === 'com.webex.meetingmanager' || b === 'com.cisco.webexmeetingsapp';
  if (provider === 'teams') return b === 'com.microsoft.teams' || b === 'com.microsoft.teams2';
  if (provider === 'meet') return b === 'com.google.meet';
  return false;
}
