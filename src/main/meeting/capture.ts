/**
 * Native capture control for the meeting recorder.
 *
 * Spawns the Swift `MeetingCapture` sidecar (tools/meeting/MeetingCapture) and
 * parses its line-delimited JSON event stream. The sidecar owns ScreenCaptureKit
 * (window-targeted capture + separate mic/system audio tracks); this module is
 * the Node-side lifecycle: enumerate windows, start/stop a recording, surface
 * frame-health so the caller can fall back to audio-only when a minimized window
 * stops producing frames.
 *
 * Degrades to a clear "unavailable" when the sidecar binary isn't present (e.g.
 * on Windows/Linux, or before it's been built), mirroring the app's other
 * detect-and-degrade managers.
 *
 * Runs in the Electron main process.
 */
import { existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { ensureKilled } from '../procKill';

/** A capturable window as reported by the sidecar. */
export interface CaptureWindow {
  windowId: number;
  title: string;
  app: string;
  bundleId: string;
  width: number;
  height: number;
  onScreen: boolean;
  active: boolean;
}

/** Bundle-id prefixes for known meeting apps — used to auto-suggest which window
 *  to record. NOT used to auto-start (the user confirms first). */
export const MEETING_BUNDLE_IDS: Record<string, string> = {
  'com.microsoft.teams': 'Microsoft Teams',
  'com.microsoft.teams2': 'Microsoft Teams',
  'us.zoom.xos': 'Zoom',
  'com.google.Chrome': 'Chrome (Meet/browser call)',
  'com.google.meet': 'Google Meet',
  'com.hnc.Discord': 'Discord',
  'com.webex.meetingmanager': 'Webex',
  'com.cisco.webexmeetingsapp': 'Webex',
  'com.microsoft.SkypeForBusiness': 'Skype'
};

/** Title keywords that hint a window is an active call (helps rank candidates). */
const CALL_TITLE_HINTS = /\b(meeting|call|meet|zoom|teams|webex|huddle|conference|standup|\bhuddle\b)\b/i;

export interface CaptureResult {
  ok: boolean;
  screen?: string;
  system?: string;
  mic?: string;
  frames?: number;
  error?: string;
}

export interface CaptureConfig {
  /** Override the sidecar path (else resolved next to the app). */
  sidecarPath?: string;
}

export class CaptureManager extends EventEmitter {
  private proc: ChildProcess | null = null;
  private buf = '';
  private lastFrames = 0;
  private finalizeResolve: ((r: CaptureResult) => void) | null = null;

  constructor(private getSidecarPath: () => string) {
    super();
  }

  /** Absolute path to the Swift sidecar. */
  sidecar(): string {
    return this.getSidecarPath();
  }

  available(): boolean {
    const p = this.sidecar();
    return !!p && existsSync(p);
  }

  status(): { available: boolean; sidecar: string; recording: boolean; frames: number } {
    return {
      available: this.available(),
      sidecar: this.sidecar(),
      recording: this.proc !== null,
      frames: this.lastFrames
    };
  }

  /** Enumerate capturable windows via the sidecar. */
  listWindows(): Promise<{ ok: boolean; windows: CaptureWindow[]; error?: string }> {
    return new Promise((resolve) => {
      if (!this.available()) {
        resolve({ ok: false, windows: [], error: 'capture sidecar not built (macOS only)' });
        return;
      }
      const proc = spawn(this.sidecar(), ['list-windows'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      proc.stdout?.on('data', (d) => (out += d.toString()));
      proc.stderr?.on('data', (d) => (err += d.toString()));
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* gone */
        }
        ensureKilled(proc.pid);
        resolve({ ok: false, windows: [], error: 'list-windows timed out (Screen Recording permission?)' });
      }, 15_000);
      timer.unref?.();
      proc.on('close', () => {
        clearTimeout(timer);
        // The sidecar prints one JSON line; find the {event:"windows"} one.
        for (const line of out.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try {
            const obj = JSON.parse(t) as { event?: string; windows?: CaptureWindow[]; message?: string };
            if (obj.event === 'windows' && Array.isArray(obj.windows)) {
              resolve({ ok: true, windows: obj.windows });
              return;
            }
            if (obj.event === 'error') {
              resolve({ ok: false, windows: [], error: obj.message ?? 'sidecar error' });
              return;
            }
          } catch {
            /* not our JSON line */
          }
        }
        resolve({ ok: false, windows: [], error: err.trim() || 'no windows returned' });
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, windows: [], error: e.message });
      });
    });
  }

  /** Rank windows to suggest the most likely meeting window (best first). */
  suggestMeetingWindow(windows: CaptureWindow[]): CaptureWindow | null {
    const scored = windows
      .filter((w) => w.width > 200 && w.height > 200) // ignore chrome toolbars/tiny helpers
      .map((w) => {
        let score = 0;
        if (MEETING_BUNDLE_IDS[w.bundleId]) score += 50;
        if (CALL_TITLE_HINTS.test(w.title)) score += 30;
        if (w.onScreen) score += 10;
        if (w.active) score += 5;
        score += Math.min(10, (w.width * w.height) / 500_000); // bigger windows rank higher
        return { w, score };
      })
      .sort((a, b) => b.score - a.score);
    return scored.length && scored[0].score >= 30 ? scored[0].w : null;
  }

  /**
   * Start recording a window. Emits 'started', 'frames', 'stream_stopped',
   * 'error' events. Resolves when recording has begun (not when it ends —
   * call stop() for that).
   */
  start(opts: {
    windowId: number;
    outDir: string;
    mic: boolean;
    system: boolean;
  }): Promise<{ ok: boolean; error?: string }> {
    return new Promise((resolve) => {
      if (!this.available()) {
        resolve({ ok: false, error: 'capture sidecar not built (macOS only)' });
        return;
      }
      if (this.proc) {
        resolve({ ok: false, error: 'already recording' });
        return;
      }
      const args = ['record', '--window', String(opts.windowId), '--out', opts.outDir];
      if (opts.mic) args.push('--mic');
      if (opts.system) args.push('--system');

      const proc = spawn(this.sidecar(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;
      this.buf = '';
      this.lastFrames = 0;
      let started = false;

      proc.stdout?.on('data', (d) => {
        this.buf += d.toString();
        let idx: number;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          this.handleEvent(line, () => {
            if (!started) {
              started = true;
              resolve({ ok: true });
            }
          });
        }
      });
      proc.stderr?.on('data', (d) => this.emit('stderr', d.toString()));
      proc.on('close', (code) => {
        // If the sidecar exited before emitting 'finalized', synthesize a result.
        if (this.finalizeResolve) {
          this.finalizeResolve({ ok: false, error: `capture exited early (code ${code})` });
          this.finalizeResolve = null;
        }
        this.proc = null;
        this.emit('closed', code);
      });
      proc.on('error', (e) => {
        this.proc = null;
        if (!started) resolve({ ok: false, error: e.message });
        else this.emit('error', e);
      });

      // Safety: if 'started' never arrives, don't hang the caller forever.
      const timer = setTimeout(() => {
        if (!started) {
          started = true;
          resolve({ ok: false, error: 'capture did not start (permission or window closed?)' });
          this.hardStop();
        }
      }, 20_000);
      timer.unref?.();
    });
  }

  private handleEvent(line: string, onStarted: () => void): void {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const event = obj.event as string | undefined;
    switch (event) {
      case 'started':
        onStarted();
        this.emit('started', obj);
        break;
      case 'frames':
        this.lastFrames = Number(obj.count ?? 0);
        this.emit('frames', this.lastFrames);
        break;
      case 'stream_stopped':
        this.emit('stream_stopped', obj.message);
        break;
      case 'finalized':
        if (this.finalizeResolve) {
          this.finalizeResolve({
            ok: true,
            screen: (obj.screen as string) || undefined,
            system: (obj.system as string) || undefined,
            mic: (obj.mic as string) || undefined,
            frames: Number(obj.frames ?? 0)
          });
          this.finalizeResolve = null;
        }
        break;
      case 'error':
        this.emit('error', new Error((obj.message as string) ?? 'sidecar error'));
        break;
      default:
        break;
    }
  }

  /** Gracefully stop recording; resolves with the finalized file paths. */
  stop(): Promise<CaptureResult> {
    return new Promise((resolve) => {
      if (!this.proc) {
        resolve({ ok: false, error: 'not recording' });
        return;
      }
      this.finalizeResolve = resolve;
      // SIGINT/SIGTERM triggers a graceful finalize in the sidecar.
      try {
        this.proc.kill('SIGTERM');
      } catch {
        /* gone */
      }
      // Hard ceiling: if finalize doesn't arrive, force-kill and resolve.
      const timer = setTimeout(() => {
        if (this.finalizeResolve) {
          this.hardStop();
          this.finalizeResolve({ ok: false, error: 'finalize timed out' });
          this.finalizeResolve = null;
        }
      }, 30_000);
      timer.unref?.();
    });
  }

  private hardStop(): void {
    if (this.proc) {
      try {
        this.proc.kill('SIGKILL');
      } catch {
        /* gone */
      }
      ensureKilled(this.proc.pid);
      this.proc = null;
    }
  }

  /** Last-resort synchronous kill for a quit path that cannot await. Sends
   *  SIGTERM (asks the sidecar to finalize) and, only if it's still alive after a
   *  short bounded spin, escalates to SIGKILL. Prefer the async `stop()` — this
   *  exists so an emergency/last-ditch teardown never orphans the child. */
  killSync(graceMs = 4000): void {
    if (!this.proc) return;
    const proc = this.proc;
    try { proc.kill('SIGTERM'); } catch { /* gone */ }
    // Bounded busy-wait: give the sidecar's 250ms poll + finishWriting() a chance
    // to flush before we SIGKILL. This blocks the (already-quitting) main thread
    // briefly, which is acceptable on the emergency path.
    const deadline = Date.now() + Math.max(0, graceMs);
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    while (Date.now() < deadline) {
      if (proc.exitCode !== null || proc.signalCode !== null) break; // child gone
      if (proc.pid == null) break;
      try { execFileSync('/bin/sleep', ['0.1']); } catch { break; }
    }
    this.hardStop();
  }
}
