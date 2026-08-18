/**
 * Local transcription for the meeting recorder — fully on-device.
 *
 * Wraps the user's local `whisper` CLI (openai-whisper, resolved on PATH like
 * `memory.ts` resolves `mempalace`). Nothing leaves the machine: meeting audio
 * is transcribed locally and only the resulting text is kept. Degrades to a
 * clear error when no local whisper is installed — the caller surfaces that in
 * the UI rather than silently falling back to a cloud service.
 *
 * Audio is normalised to 16 kHz mono WAV with ffmpeg first (whisper's native
 * input rate), which also lets us transcribe each channel (mic vs system audio)
 * independently so "me vs them" attribution is deterministic before any
 * diarization is added.
 *
 * Runs in the Electron main process. No `electron` import so it stays unit-
 * testable as a plain Node module.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdtemp, rm, readdir } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { ensureKilled } from '../procKill';

/** A single timestamped utterance from the transcript. */
export interface TranscriptSegment {
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
  text: string;
  /** Which audio channel this came from: 'me' (mic) or 'them' (system audio),
   *  or 'mixed' when a single combined track was transcribed. */
  channel: 'me' | 'them' | 'mixed';
  /** Speaker label. 'Joseph (Me)' for the mic channel; 'Speaker N' / a real
   *  name once diarization/roster naming lands. */
  speaker: string;
}

export interface TranscriptResult {
  ok: boolean;
  segments: TranscriptSegment[];
  /** Flattened, speaker-prefixed markdown transcript (the durable artifact). */
  markdown: string;
  error?: string;
  /** Per-channel success. A channel that was requested but failed to transcribe
   *  is `false` here so the caller can REFUSE to purge that channel's audio
   *  (never delete a track we never turned into text). Only channels that were
   *  actually requested appear. */
  tracks: { me?: boolean; them?: boolean; mixed?: boolean };
  /** True only when every REQUESTED track transcribed successfully. */
  allTracksOk: boolean;
}

/** Whisper model to use. 'base.en'/'small.en' are fast + decent for meetings;
 *  the user can raise to 'medium'/'large-v3' for accuracy at a speed cost. */
export type WhisperModel = 'tiny.en' | 'base.en' | 'small.en' | 'medium.en' | 'large-v3';

export interface TranscribeConfig {
  model: WhisperModel;
  /** Explicit whisper binary path override (else resolved on PATH). */
  whisperBin?: string;
  /** Explicit ffmpeg path override (else resolved on PATH). */
  ffmpegBin?: string;
}

/** Hard ceiling per whisper run. Meetings can be long; first run may download a
 *  model. Generous, but bounded so a wedged process is swept. */
const WHISPER_TIMEOUT_MS = 60 * 60_000; // 1h
const FFMPEG_TIMEOUT_MS = 10 * 60_000;

/** Short-clip ceilings for Free Flow push-to-talk dictation. A dictation is a
 *  few seconds of speech, not a meeting — cap it far tighter so a wedged
 *  whisper/ffmpeg on a dictation is swept in seconds, not an hour. The first
 *  clip after install may still download the model, so the whisper cap is
 *  generous-but-bounded rather than tiny. */
const CLIP_WHISPER_TIMEOUT_MS = 5 * 60_000; // 5m (first run may fetch the model)
const CLIP_FFMPEG_TIMEOUT_MS = 60_000;      // 1m
/** Max bytes we'll accept for a single dictation clip (well under Groq's 25 MB
 *  cloud ceiling — a push-to-talk clip is tiny). Fail-closed above this. */
const MAX_CLIP_BYTES = 8 * 1024 * 1024; // 8 MB
/** Cap accumulated child stderr so a chatty/looping tool can't balloon memory. */
const MAX_STDERR_BYTES = 64 * 1024;
/** Prefix for our per-clip temp dirs — used both to create and to sweep them. */
const CLIP_TMP_PREFIX = 'md-freeflow-';

/** Map an inbound clip MIME to a safe file extension. The renderer-supplied
 *  filename is IGNORED for path construction (never trust it); we derive the
 *  extension from an allowlist so a hostile `filename` can't do path tricks or
 *  smuggle an odd container. ffmpeg demuxes by content anyway, so the extension
 *  is a hint, not authority. Unknown types fall back to a neutral container. */
const MIME_EXT: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'mp4',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/flac': 'flac'
};
/** Exported for unit tests: derive a safe file extension from a clip MIME. */
export function extForMime(mime: string | undefined): string {
  const base = (mime ?? '').split(';')[0].trim().toLowerCase();
  return MIME_EXT[base] ?? 'bin';
}

/**
 * A tiny process-wide semaphore serialising local whisper runs across the WHOLE
 * app (the meeting recorder AND Free Flow dictation share it). Two large Python/
 * whisper processes at once would thrash CPU/RAM, so we cap concurrency at 1.
 *
 *  - `acquire()` — await a slot (meetings queue behind a busy slot; a long meeting
 *    is worth waiting for).
 *  - `tryAcquire()` — take a slot ONLY if free, else return false immediately, so
 *    interactive dictation fails fast with "local transcription busy" instead of
 *    stalling behind an hour-long meeting.
 */
export class WhisperSemaphore {
  private busy = false;
  private waiters: Array<() => void> = [];
  async acquire(): Promise<void> {
    if (!this.busy) { this.busy = true; return; }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  tryAcquire(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }
  release(): void {
    const next = this.waiters.shift();
    if (next) { next(); return; } // hand the slot straight to the next waiter
    this.busy = false;
  }
}
/** The single shared whisper slot for the whole main process. */
const whisperSlot = new WhisperSemaphore();

/** Resolve a CLI against the login shell PATH + common install spots. Mirrors
 *  MemoryManager.bin() so behaviour is consistent across the app. Cross-platform:
 *  on Windows it uses `where` + `.exe`/`.cmd`/`.bat` candidates (a POSIX login
 *  shell + bare Unix paths never find `whisper.exe`). */
function resolveBin(name: string, extraCandidates: string[] = []): string | null {
  const isWin = process.platform === 'win32';
  // On Windows we only accept a directly-spawnable `.exe`. We deliberately do NOT
  // accept `.cmd`/`.bat` shims: `spawn(bin, args)` (used by normaliseToWav /
  // runWhisperLocked) can't execute a batch file without a shell, so accepting one
  // would report "available" and then fail at transcription time (fail-open). Both
  // whisper (openai-whisper) and ffmpeg ship real `.exe`s, so this is safe.
  const winSpawnable = (p: string): boolean => existsSync(p) && p.toLowerCase().endsWith('.exe');
  try {
    if (isWin) {
      // `where` prints one match per line; take the first spawnable `.exe`.
      const res = spawnSync('where', [name], { encoding: 'utf8', timeout: 3000 });
      const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find((p) => p && winSpawnable(p));
      if (first) return first;
    } else {
      const res = spawnSync(process.env.SHELL ?? '/bin/zsh', ['-ilc', `which ${name}`], {
        encoding: 'utf8',
        timeout: 3000
      });
      const p = res.stdout.trim().split('\n').pop();
      if (p && existsSync(p)) return p;
    }
  } catch {
    /* fall through */
  }
  if (isWin) {
    const pf = process.env['ProgramFiles'] ?? 'C:/Program Files';
    const local = process.env['LOCALAPPDATA'] ?? '';
    // Only `.exe` — see winSpawnable above (batch shims aren't spawnable here).
    const roots = [
      `${local}/Programs/${name}/${name}`,
      `${pf}/${name}/${name}`,
      `C:/${name}/${name}`
    ];
    for (const r of roots) { const c = `${r}.exe`; if (winSpawnable(c)) return c; }
    return null;
  }
  const home = process.env.HOME ?? '';
  const candidates = [
    `${home}/.local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
    ...extraCandidates
  ];
  for (const c of candidates) if (c && existsSync(c)) return c;
  return null;
}

export class Transcriber {
  private whisperCache: string | null | undefined;
  private ffmpegCache: string | null | undefined;

  constructor(private getConfig: () => TranscribeConfig) {}

  whisperBin(): string | null {
    const override = this.getConfig().whisperBin;
    if (override && existsSync(override)) return override;
    if (this.whisperCache === undefined) this.whisperCache = resolveBin('whisper');
    return this.whisperCache;
  }

  ffmpegBin(): string | null {
    const override = this.getConfig().ffmpegBin;
    if (override && existsSync(override)) return override;
    if (this.ffmpegCache === undefined) this.ffmpegCache = resolveBin('ffmpeg');
    return this.ffmpegCache;
  }

  /** Force re-resolution after the user installs whisper/ffmpeg. */
  resetCache(): void {
    this.whisperCache = undefined;
    this.ffmpegCache = undefined;
  }

  available(): boolean {
    return this.whisperBin() !== null && this.ffmpegBin() !== null;
  }

  status(): { available: boolean; whisper: string | null; ffmpeg: string | null; model: WhisperModel } {
    return {
      available: this.available(),
      whisper: this.whisperBin(),
      ffmpeg: this.ffmpegBin(),
      model: this.getConfig().model
    };
  }

  /**
   * Normalise an arbitrary audio/video file to 16 kHz mono WAV via ffmpeg.
   * Returns the path to the normalised WAV (written next to the source).
   */
  private normaliseToWav(src: string, outDir: string, timeoutMs = FFMPEG_TIMEOUT_MS): Promise<{ ok: boolean; wav?: string; error?: string }> {
    return new Promise((resolve) => {
      const ff = this.ffmpegBin();
      if (!ff) {
        resolve({ ok: false, error: 'ffmpeg not found' });
        return;
      }
      const wav = join(outDir, basename(src).replace(/\.[^.]+$/, '') + '.16k.wav');
      // -vn drop video; -ac 1 mono; -ar 16000 whisper's rate; -y overwrite.
      const proc = spawn(ff, ['-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', wav], {
        stdio: ['ignore', 'ignore', 'pipe']
      });
      let err = '';
      proc.stderr?.on('data', (d) => { if (err.length < MAX_STDERR_BYTES) err += d.toString(); });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* gone */
        }
        ensureKilled(proc.pid);
      }, timeoutMs);
      timer.unref?.();
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && existsSync(wav)) resolve({ ok: true, wav });
        else resolve({ ok: false, error: `ffmpeg exit ${code}: ${err.slice(-300)}` });
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, error: e.message });
      });
    });
  }

  /**
   * Run whisper on a single WAV, returning parsed JSON segments. Whisper writes
   * `<name>.json` into outDir with `--output_format json`.
   *
   * Acquires the process-wide whisper slot for the duration (meetings queue
   * behind a busy slot). The `transcribeClip` path already holds the slot, so it
   * calls `runWhisperLocked` directly to avoid re-acquiring (which would deadlock
   * on the single-slot semaphore).
   */
  private async runWhisper(wav: string, outDir: string, timeoutMs = WHISPER_TIMEOUT_MS): Promise<{ ok: boolean; segments?: Array<{ start: number; end: number; text: string }>; error?: string }> {
    await whisperSlot.acquire();
    try {
      return await this.runWhisperLocked(wav, outDir, timeoutMs);
    } finally {
      whisperSlot.release();
    }
  }

  /** The actual whisper invocation. Caller MUST already hold the whisper slot. */
  private runWhisperLocked(wav: string, outDir: string, timeoutMs: number): Promise<{ ok: boolean; segments?: Array<{ start: number; end: number; text: string }>; error?: string }> {
    return new Promise((resolve) => {
      const bin = this.whisperBin();
      if (!bin) {
        resolve({ ok: false, error: 'whisper not found' });
        return;
      }
      const model = this.getConfig().model;
      const args = [
        wav,
        '--model', model,
        '--output_dir', outDir,
        '--output_format', 'json',
        '--language', 'en',
        '--fp16', 'False', // CPU-safe; Metal path still used where available
        '--verbose', 'False'
      ];
      const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      proc.stderr?.on('data', (d) => { if (err.length < MAX_STDERR_BYTES) err += d.toString(); });
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* gone */
        }
        ensureKilled(proc.pid);
      }, timeoutMs);
      timer.unref?.();
      proc.on('close', async (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          resolve({ ok: false, error: `whisper exit ${code}: ${err.slice(-400)}` });
          return;
        }
        const jsonPath = join(outDir, basename(wav).replace(/\.[^.]+$/, '') + '.json');
        try {
          const raw = await readFile(jsonPath, 'utf8');
          const parsed = JSON.parse(raw) as { segments?: Array<{ start: number; end: number; text: string }> };
          resolve({ ok: true, segments: parsed.segments ?? [] });
        } catch (e) {
          resolve({ ok: false, error: `failed to read whisper json: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, error: e.message });
      });
    });
  }

  /**
   * Transcribe one or two audio tracks into a unified, speaker-attributed
   * transcript. Pass separate mic + system tracks for deterministic "me vs
   * them" attribution, or a single mixed track.
   */
  async transcribe(input: {
    outDir: string;
    micTrack?: string; // the user's microphone → labelled with `meLabel`
    systemTrack?: string; // far-end / system audio → 'them'
    mixedTrack?: string; // a single combined track when channels weren't split
    /** Label for the mic channel. Defaults to 'Me'. Set to the user's name. */
    meLabel?: string;
  }): Promise<TranscriptResult> {
    if (!this.available()) {
      return {
        ok: false,
        segments: [],
        markdown: '',
        error: 'local transcription unavailable (need whisper + ffmpeg on PATH)',
        tracks: {},
        allTracksOk: false
      };
    }

    const all: TranscriptSegment[] = [];
    const meLabel = (input.meLabel && input.meLabel.trim()) || 'Me';

    const doTrack = async (src: string, channel: TranscriptSegment['channel'], speaker: string): Promise<string | null> => {
      const norm = await this.normaliseToWav(src, input.outDir);
      if (!norm.ok || !norm.wav) return norm.error ?? 'normalise failed';
      const w = await this.runWhisper(norm.wav, input.outDir);
      if (!w.ok || !w.segments) return w.error ?? 'whisper failed';
      for (const s of w.segments) {
        const text = (s.text ?? '').trim();
        if (text) all.push({ start: s.start, end: s.end, text, channel, speaker });
      }
      return null;
    };

    const errors: string[] = [];
    const tracks: TranscriptResult['tracks'] = {};
    if (input.micTrack) {
      const e = await doTrack(input.micTrack, 'me', meLabel);
      tracks.me = !e;
      if (e) errors.push(`mic: ${e}`);
    }
    if (input.systemTrack) {
      const e = await doTrack(input.systemTrack, 'them', 'Speaker 1');
      tracks.them = !e;
      if (e) errors.push(`system: ${e}`);
    }
    if (input.mixedTrack && !input.micTrack && !input.systemTrack) {
      const e = await doTrack(input.mixedTrack, 'mixed', 'Speaker');
      tracks.mixed = !e;
      if (e) errors.push(`mixed: ${e}`);
    }

    const requested = Object.keys(tracks).length;
    const succeeded = Object.values(tracks).filter(Boolean).length;
    const allTracksOk = requested > 0 && succeeded === requested;

    if (all.length === 0) {
      return { ok: false, segments: [], markdown: '', error: errors.join('; ') || 'no speech detected', tracks, allTracksOk: false };
    }

    // Interleave both channels in chronological order so the transcript reads
    // like the conversation actually happened.
    all.sort((a, b) => a.start - b.start);
    const markdown = this.toMarkdown(all);
    // `ok` = we produced *some* transcript; `allTracksOk` = every requested
    // channel succeeded. The caller uses allTracksOk to decide whether purging
    // is safe — a failed channel's audio must NOT be deleted.
    return { ok: true, segments: all, markdown, error: errors.length ? errors.join('; ') : undefined, tracks, allTracksOk };
  }

  /**
   * Transcribe ONE short in-memory audio clip (Free Flow push-to-talk dictation)
   * fully on-device, returning flattened plain text. Reuses the same ffmpeg
   * normalise + whisper pipeline as meetings, but:
   *   - fails FAST when the shared whisper slot is busy ("local transcription
   *     busy") rather than queueing behind a long meeting;
   *   - owns its own private mkdtemp dir and removes it in `finally` (WAV + JSON
   *     + the raw clip all live there and are swept together);
   *   - IGNORES the renderer-supplied filename for path construction — the
   *     extension is derived from an allowlisted MIME map;
   *   - uses tight clip timeouts and a size cap.
   *
   * Never throws — returns `{ ok:false, error }` for the caller to surface.
   */
  async transcribeClip(bytes: Uint8Array, mimeType: string | undefined): Promise<{ ok: boolean; text?: string; error?: string; busy?: boolean }> {
    if (!this.available()) {
      return { ok: false, error: 'local transcription unavailable (need whisper + ffmpeg on PATH)' };
    }
    if (!bytes || bytes.byteLength === 0) return { ok: false, error: 'no audio' };
    if (bytes.byteLength > MAX_CLIP_BYTES) {
      return { ok: false, error: `clip too large (${Math.round(bytes.byteLength / 1024)} KB > ${MAX_CLIP_BYTES / 1024 / 1024} MB)` };
    }
    // Fail fast if a meeting (or another dictation) already holds the whisper
    // slot — interactive dictation should not stall for minutes behind a meeting.
    if (!whisperSlot.tryAcquire()) {
      return { ok: false, busy: true, error: 'local transcription busy — try again in a moment' };
    }
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), CLIP_TMP_PREFIX));
      const ext = extForMime(mimeType);
      const clipPath = join(dir, `clip.${ext}`);
      await writeFile(clipPath, bytes, { mode: 0o600 });
      const norm = await this.normaliseToWav(clipPath, dir, CLIP_FFMPEG_TIMEOUT_MS);
      if (!norm.ok || !norm.wav) return { ok: false, error: norm.error ?? 'audio normalise failed' };
      // We already hold the slot — call the locked runner so we don't re-acquire.
      const w = await this.runWhisperLocked(norm.wav, dir, CLIP_WHISPER_TIMEOUT_MS);
      if (!w.ok || !w.segments) return { ok: false, error: w.error ?? 'whisper failed' };
      const text = w.segments.map((s) => (s.text ?? '').trim()).filter(Boolean).join(' ').trim();
      if (!text) return { ok: false, error: 'no speech detected' };
      return { ok: true, text };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      whisperSlot.release();
      if (dir) { try { await rm(dir, { recursive: true, force: true }); } catch { /* best-effort sweep */ } }
    }
  }

  /**
   * Crash-recovery: remove any Free Flow clip temp dirs left behind by a previous
   * run that died mid-transcription (normally `finally` removes them). Best-effort;
   * called once at startup. Only touches dirs matching our own prefix.
   */
  static async sweepStaleClipDirs(): Promise<void> {
    try {
      const base = tmpdir();
      const entries = await readdir(base, { withFileTypes: true });
      await Promise.all(
        entries
          .filter((e) => e.isDirectory() && e.name.startsWith(CLIP_TMP_PREFIX))
          .map((e) => rm(join(base, e.name), { recursive: true, force: true }).catch(() => {}))
      );
    } catch { /* best-effort */ }
  }

  /** Render segments to a speaker-prefixed, timestamped markdown transcript. */
  private toMarkdown(segments: TranscriptSegment[]): string {
    const lines: string[] = [];
    let lastSpeaker = '';
    for (const s of segments) {
      const ts = fmtTs(s.start);
      if (s.speaker !== lastSpeaker) {
        lines.push('');
        lines.push(`**${s.speaker}** _(${ts})_`);
        lastSpeaker = s.speaker;
      }
      lines.push(s.text);
    }
    return lines.join('\n').trim() + '\n';
  }

  /** Write the transcript markdown to disk and return its path. */
  async writeTranscript(outDir: string, markdown: string): Promise<string> {
    const p = join(outDir, 'transcript.md');
    await writeFile(p, markdown, 'utf8');
    return p;
  }
}

/** mm:ss (or h:mm:ss) from seconds. */
function fmtTs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

// Silence unused-import lint in builds that tree-shake dirname; it's used by
// callers passing dirname(src) as outDir and kept for API symmetry.
void dirname;
