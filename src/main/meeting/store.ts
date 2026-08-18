/**
 * Durable meeting state — per-meeting manifest + append-only transition journal.
 *
 * Mirrors the durability discipline in roster.ts: atomic temp+rename writes so a
 * crash never leaves a half-written manifest, and an append-only journal so the
 * exact state at crash time is recoverable. The journal is the source of truth
 * for "what were we doing"; the manifest is the current snapshot.
 *
 * Layout under <harnessHome>/meetings/<meetingId>/:
 *   manifest.json        current snapshot (atomic)
 *   journal.jsonl        append-only transitions
 *   screen.mov / system.m4a / mic.m4a   raw A/V (purgeable)
 *   *.16k.wav            normalised audio (purgeable)
 *   transcript.md        retained
 *   proposals/*.json     agent outputs (purgeable after filing)
 *   dossier.md           the curated meeting note (retained)
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  appendFileSync,
  readdirSync,
  statSync
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { MeetingManifest, JournalEntry, MeetingState } from './types';

export function meetingsRoot(home: string): string {
  return join(home, 'meetings');
}

/** A meeting id is a randomUUID(). Anything else is rejected so an id can never
 *  contain path separators / `..` that would escape <home>/meetings. This is the
 *  single choke-point every path-building function below goes through. */
export function isValidMeetingId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export function meetingDir(home: string, id: string): string {
  if (!isValidMeetingId(id)) throw new Error(`invalid meeting id: ${id}`);
  return join(meetingsRoot(home), id);
}

/** sha256 of a file, or null if unreadable. */
export function sha256File(path: string): string | null {
  try {
    const buf = readFileSync(path);
    return createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export class MeetingStore {
  constructor(private getHome: () => string | null) {}

  private home(): string | null {
    try {
      return this.getHome();
    } catch {
      return null;
    }
  }

  /** Ensure the meeting directory exists; returns its path or null. */
  ensureDir(id: string): string | null {
    const home = this.home();
    if (!home || !isValidMeetingId(id)) return null;
    try {
      const dir = meetingDir(home, id);
      mkdirSync(join(dir, 'proposals'), { recursive: true });
      return dir;
    } catch {
      return null;
    }
  }

  manifestPath(id: string): string | null {
    const home = this.home();
    if (!home || !isValidMeetingId(id)) return null;
    try { return join(meetingDir(home, id), 'manifest.json'); } catch { return null; }
  }

  journalPath(id: string): string | null {
    const home = this.home();
    if (!home || !isValidMeetingId(id)) return null;
    try { return join(meetingDir(home, id), 'journal.jsonl'); } catch { return null; }
  }

  read(id: string): MeetingManifest | null {
    const p = this.manifestPath(id);
    if (!p || !existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as MeetingManifest;
    } catch {
      return null;
    }
  }

  /** Atomic write (temp + rename). Never leaves a truncated manifest. */
  write(manifest: MeetingManifest): { ok: boolean; error?: string } {
    const dir = this.ensureDir(manifest.id);
    const p = this.manifestPath(manifest.id);
    if (!dir || !p) return { ok: false, error: 'no harnessHome' };
    try {
      manifest.updatedAt = Date.now();
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
      renameSync(tmp, p);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Append a transition to the journal (best-effort; never throws). */
  journal(entry: JournalEntry): void {
    const p = this.journalPath(entry.meetingId);
    if (!p) return;
    try {
      this.ensureDir(entry.meetingId);
      appendFileSync(p, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      /* best-effort */
    }
  }

  /** Transition state: journal it, then persist the manifest. */
  transition(manifest: MeetingManifest, to: MeetingState, note?: string): { ok: boolean; error?: string } {
    const from = manifest.state;
    this.journal({ at: Date.now(), meetingId: manifest.id, from, to, note });
    manifest.state = to;
    return this.write(manifest);
  }

  /** List all meetings (newest first), reading each manifest. */
  list(): MeetingManifest[] {
    const home = this.home();
    if (!home) return [];
    const root = meetingsRoot(home);
    if (!existsSync(root)) return [];
    let ids: string[];
    try {
      ids = readdirSync(root);
    } catch {
      return [];
    }
    const out: MeetingManifest[] = [];
    for (const id of ids) {
      try {
        if (!statSync(join(root, id)).isDirectory()) continue;
      } catch {
        continue;
      }
      const m = this.read(id);
      if (m) out.push(m);
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }
}
