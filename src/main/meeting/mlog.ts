/**
 * Meeting Recorder runtime log (main process).
 *
 * Appends timestamped lines to <harnessHome>/meetings/runtime.log AND echoes to
 * the console, so an end-to-end test produces ONE durable file the user can hand
 * back for diagnosis. Best-effort: logging never throws and never blocks the
 * pipeline (a failed write is swallowed).
 *
 * Not secret-sensitive: we deliberately log lifecycle + file/size/state info, but
 * NEVER a transcript body, an integration token, or an email/note body — callers
 * pass short structured fields only.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

let getHome: (() => string | null) | null = null;

/** Wire the home getter once (from MeetingManager). */
export function initMeetingLog(homeGetter: () => string | null): void {
  getHome = homeGetter;
}

/** Absolute path of the runtime log, or null if we don't have a home yet. */
export function meetingLogPath(): string | null {
  try {
    const home = getHome?.() ?? null;
    if (!home) return null;
    return join(home, 'meetings', 'runtime.log');
  } catch {
    return null;
  }
}

function fmt(level: string, msg: string, fields?: Record<string, unknown>): string {
  const ts = new Date().toISOString();
  let line = `${ts} [meeting/${level}] ${msg}`;
  if (fields && Object.keys(fields).length) {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(fields)) {
      let val: string;
      try { val = typeof v === 'string' ? v : JSON.stringify(v); } catch { val = String(v); }
      // Keep individual field values short so a stray big value can't bloat the log.
      if (val && val.length > 400) val = val.slice(0, 400) + '…';
      parts.push(`${k}=${val}`);
    }
    line += ` | ${parts.join(' ')}`;
  }
  return line;
}

function write(level: string, msg: string, fields?: Record<string, unknown>): void {
  const line = fmt(level, msg, fields);
  // Console first (visible in `npm run dev`), file second (durable for the user).
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  try {
    const p = meetingLogPath();
    if (!p) return;
    mkdirSync(join(p, '..'), { recursive: true });
    appendFileSync(p, line + '\n', 'utf8');
  } catch {
    /* best-effort: never let logging break the pipeline */
  }
}

export const mlog = {
  info: (msg: string, fields?: Record<string, unknown>): void => write('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>): void => write('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>): void => write('error', msg, fields)
};
