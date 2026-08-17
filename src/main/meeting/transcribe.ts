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
import { readFile, writeFile } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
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

/** Resolve a CLI against the login shell PATH + common install spots. Mirrors
 *  MemoryManager.bin() so behaviour is consistent across the app. */
function resolveBin(name: string, extraCandidates: string[] = []): string | null {
  try {
    const res = spawnSync(process.env.SHELL ?? '/bin/zsh', ['-ilc', `which ${name}`], {
      encoding: 'utf8',
      timeout: 3000
    });
    const p = res.stdout.trim().split('\n').pop();
    if (p && existsSync(p)) return p;
  } catch {
    /* fall through */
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
  private normaliseToWav(src: string, outDir: string): Promise<{ ok: boolean; wav?: string; error?: string }> {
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
      proc.stderr?.on('data', (d) => (err += d.toString()));
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* gone */
        }
        ensureKilled(proc.pid);
      }, FFMPEG_TIMEOUT_MS);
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
   */
  private runWhisper(wav: string, outDir: string): Promise<{ ok: boolean; segments?: Array<{ start: number; end: number; text: string }>; error?: string }> {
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
      proc.stderr?.on('data', (d) => (err += d.toString()));
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* gone */
        }
        ensureKilled(proc.pid);
      }, WHISPER_TIMEOUT_MS);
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
