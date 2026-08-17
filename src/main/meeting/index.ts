/**
 * MeetingManager — orchestrates the meeting recorder end to end.
 *
 * Pipeline (each step journaled + verified before the next):
 *   record (CaptureManager) → CAPTURE_VERIFIED
 *   transcribe (Transcriber) → TRANSCRIPT_VERIFIED
 *   analyze (built-in summarizer for slice 1; agents later) → OUTPUTS_STAGED
 *   file (main-process direct write + read-back) → FILED_VERIFIED
 *   purge A/V (fail-closed) → PURGED
 *
 * Follows the app's manager conventions: constructed with getters for home +
 * settings, exposes status(), degrades to noop when disabled or when native
 * capture / local whisper isn't available. The manager is the SOLE side-effect
 * writer for filing + deletion.
 *
 * Runs in the Electron main process.
 */
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { CaptureManager } from './capture';
import { Transcriber, type WhisperModel } from './transcribe';
import { MeetingStore, sha256File } from './store';
import { renderDossier, fileDossier, purgeAv } from './filing';
import { MeetingDetector } from './detect';
import type {
  MeetingManifest,
  MeetingSettings,
  ManifestFile,
  RequiredSinks
} from './types';

/** A summarizer function the caller wires in (reuses the app's provider/LLM
 *  infra). Given the transcript markdown, returns structured outputs. For slice
 *  1 the manager works even if this is undefined (files a transcript-only note). */
export type Summarizer = (transcript: string) => Promise<{
  summary?: string;
  actionItems?: Array<{ text: string; owner?: string }>;
  decisions?: string[];
  risks?: string[];
  followUps?: string[];
  notes?: string;
  attendees?: string[];
} | null>;

export interface MeetingManagerDeps {
  getHome: () => string | null;
  getSettings: () => MeetingSettings;
  /** Absolute path to the compiled Swift capture sidecar. */
  getSidecarPath: () => string;
  /** Optional LLM summarizer (agent pipeline lands here in a later slice). */
  summarize?: Summarizer;
}

export class MeetingManager extends EventEmitter {
  readonly capture: CaptureManager;
  readonly transcriber: Transcriber;
  readonly store: MeetingStore;
  readonly detector: MeetingDetector;
  /** The meeting currently recording (only one at a time in slice 1). */
  private activeId: string | null = null;

  constructor(private deps: MeetingManagerDeps) {
    super();
    this.capture = new CaptureManager(deps.getSidecarPath);
    this.transcriber = new Transcriber(() => ({
      model: (this.deps.getSettings().whisperModel as WhisperModel) || 'base.en'
    }));
    this.store = new MeetingStore(deps.getHome);
    // Auto start/end detection — suggests only (UI confirms), never silent-records.
    this.detector = new MeetingDetector({
      capture: this.capture,
      getConfig: () => {
        const s = this.deps.getSettings();
        return { enabled: s.enabled, autoDetect: s.autoDetect === true };
      },
      getRecordingWindowId: () => this.recordingWindowId()
    });
    this.detector.on('suggest-start', (p: unknown) => this.emit('suggest-start', p));
    this.detector.on('suggest-end', (p: unknown) => this.emit('suggest-end', p));
    // Only run the poll loop while the feature is on; the detector self-gates each
    // tick too, but starting lazily avoids a needless timer when disabled.
    if (this.deps.getSettings().enabled) this.detector.start();
    // Bubble frame-health so the UI can show "audio-only (window minimized)".
    this.capture.on('frames', (n: number) => this.emit('frames', { id: this.activeId, frames: n }));
    this.capture.on('stream_stopped', (msg: string) => this.emit('stream_stopped', { id: this.activeId, msg }));
    // The CaptureManager is an EventEmitter that may emit 'error' (e.g. sidecar
    // reports a mid-recording failure). An EventEmitter with no 'error' listener
    // throws and crashes the process — so we always absorb it here and re-emit
    // it as a namespaced meeting event instead.
    this.capture.on('error', (e: Error) => this.emit('capture-error', { id: this.activeId, error: e?.message ?? String(e) }));
  }

  active(): boolean {
    return this.deps.getSettings().enabled;
  }

  /** The windowId of the meeting currently recording, or null. Used by the
   *  detector to watch for that window disappearing (call ended). */
  recordingWindowId(): number | null {
    if (!this.activeId) return null;
    const m = this.store.read(this.activeId);
    return m?.window?.windowId ?? null;
  }

  /** Re-evaluate whether the auto-detect poll loop should run (call after a
   *  settings change). Starts it when enabled, stops it when the feature is off. */
  syncDetector(): void {
    if (this.deps.getSettings().enabled) this.detector.start();
    else this.detector.stop();
  }

  status(): {
    enabled: boolean;
    captureAvailable: boolean;
    transcribeAvailable: boolean;
    recording: string | null;
    sidecar: string;
  } {
    return {
      enabled: this.active(),
      captureAvailable: this.capture.available(),
      transcribeAvailable: this.transcriber.available(),
      recording: this.activeId,
      sidecar: this.capture.sidecar()
    };
  }

  /** Enumerate windows + suggest the likely meeting window. */
  async listWindows(): Promise<{ ok: boolean; windows: unknown[]; suggestedId?: number; error?: string }> {
    const res = await this.capture.listWindows();
    if (!res.ok) return { ok: false, windows: [], error: res.error };
    const suggested = this.capture.suggestMeetingWindow(res.windows);
    return { ok: true, windows: res.windows, suggestedId: suggested?.windowId };
  }

  /**
   * Start recording a chosen window. The user has already confirmed (the UI
   * shows a confirm prompt before this is called — no silent auto-record).
   */
  async startRecording(opts: {
    windowId: number;
    title: string;
    app: string;
    bundleId: string;
    mic: boolean;
    system: boolean;
  }): Promise<{ ok: boolean; meetingId?: string; error?: string }> {
    if (!this.active()) return { ok: false, error: 'meeting recorder disabled' };
    if (this.activeId) return { ok: false, error: 'a meeting is already recording' };
    if (!this.capture.available()) return { ok: false, error: 'capture sidecar unavailable (macOS only / not built)' };

    const id = randomUUID();
    const dir = this.store.ensureDir(id);
    if (!dir) return { ok: false, error: 'no harnessHome' };

    const settings = this.deps.getSettings();
    const manifest: MeetingManifest = {
      id,
      title: opts.title || 'Meeting',
      state: 'CAPTURING',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      window: { windowId: opts.windowId, title: opts.title, app: opts.app, bundleId: opts.bundleId },
      captured: { screen: true, system: opts.system, mic: opts.mic },
      files: [],
      requiredSinks: settings.requiredSinks,
      receipts: []
    };
    this.store.journal({ at: Date.now(), meetingId: id, from: 'INIT', to: 'CAPTURING' });
    // Fail-closed: if we can't durably persist the manifest (full disk, rename
    // error), do NOT start recording — a meeting with no durable state can't be
    // processed or reliably stopped. Better to refuse than to capture blind.
    const wrote = this.store.write(manifest);
    if (!wrote.ok) {
      return { ok: false, error: `could not persist meeting state: ${wrote.error}` };
    }

    const started = await this.capture.start({ windowId: opts.windowId, outDir: dir, mic: opts.mic, system: opts.system });
    if (!started.ok) {
      manifest.error = started.error;
      this.store.transition(manifest, 'FAILED', started.error);
      return { ok: false, error: started.error };
    }
    this.activeId = id;
    this.emit('recording-started', { id });
    return { ok: true, meetingId: id };
  }

  /**
   * Stop recording and run the full downstream pipeline asynchronously. Resolves
   * as soon as capture is finalized; downstream (transcribe→file→purge) runs in
   * the background and emits progress events.
   */
  async stopRecording(): Promise<{ ok: boolean; meetingId?: string; error?: string }> {
    const id = this.activeId;
    if (!id) return { ok: false, error: 'not recording' };
    const manifest = this.store.read(id);
    if (!manifest) {
      // The manifest is gone but the native recorder is still capturing — we
      // MUST stop it, or it runs until the process exits and later stop() calls
      // report "not recording". Stop capture, then report the lost state.
      await this.capture.stop().catch(() => undefined);
      this.activeId = null;
      this.emit('failed', { id, error: 'manifest missing; capture stopped' });
      return { ok: false, meetingId: id, error: 'manifest missing (capture stopped)' };
    }

    this.store.transition(manifest, 'FINALIZING');
    const fin = await this.capture.stop();
    this.activeId = null;

    if (!fin.ok) {
      manifest.error = fin.error;
      this.store.transition(manifest, 'FAILED', fin.error);
      this.emit('failed', { id, error: fin.error });
      return { ok: false, meetingId: id, error: fin.error };
    }

    manifest.frames = fin.frames ?? 0;
    // Record captured files in the manifest with checksums.
    manifest.files = this.captureFilesToManifest(fin);
    // Verify at least one A/V file exists + non-empty.
    const anyMedia = manifest.files.some((f) => f.bytes > 0 && (f.kind === 'video' || f.kind === 'mic-audio' || f.kind === 'system-audio'));
    if (!anyMedia) {
      manifest.error = 'no media captured (permission denied or window closed instantly?)';
      this.store.transition(manifest, 'FAILED', manifest.error);
      this.emit('failed', { id, error: manifest.error });
      return { ok: false, meetingId: id, error: manifest.error };
    }
    this.store.transition(manifest, 'CAPTURE_VERIFIED');
    this.emit('recording-stopped', { id, frames: manifest.frames });

    // Kick the downstream pipeline without blocking the caller.
    void this.runPipeline(id);
    return { ok: true, meetingId: id };
  }

  /** Cancel a recording without processing (A/V retained for the user). */
  async cancelRecording(): Promise<{ ok: boolean; error?: string }> {
    const id = this.activeId;
    if (!id) return { ok: false, error: 'not recording' };
    const manifest = this.store.read(id);
    await this.capture.stop().catch(() => undefined);
    this.activeId = null;
    if (manifest) {
      // Best-effort: capture whatever partial files the sidecar left behind.
      const dir = this.store.ensureDir(id);
      if (dir) {
        manifest.files = this.captureFilesToManifest({
          screen: `${dir}/screen.mov`,
          system: `${dir}/system.m4a`,
          mic: `${dir}/mic.m4a`
        });
      }
      this.store.transition(manifest, 'CANCELLED');
    }
    this.emit('cancelled', { id });
    return { ok: true };
  }

  // ── downstream pipeline ──────────────────────────────────────────────────

  private async runPipeline(id: string): Promise<void> {
    const manifest = this.store.read(id);
    if (!manifest) return;
    try {
      // 1) Transcribe (local, on-device).
      this.store.transition(manifest, 'TRANSCRIBING');
      this.emit('progress', { id, state: 'TRANSCRIBING' });
      const dir = this.store.ensureDir(id)!;
      const micTrack = manifest.files.find((f) => f.kind === 'mic-audio')?.path;
      const systemTrack = manifest.files.find((f) => f.kind === 'system-audio')?.path;
      const videoTrack = manifest.files.find((f) => f.kind === 'video')?.path;
      const settings = this.deps.getSettings();
      const t = await this.transcriber.transcribe({
        outDir: dir,
        micTrack,
        systemTrack,
        // Fall back to the video's audio track if no separate audio was captured.
        mixedTrack: !micTrack && !systemTrack ? videoTrack : undefined,
        meLabel: settings.meLabel
      });
      if (!t.ok) {
        manifest.error = `transcription failed: ${t.error}`;
        this.store.transition(manifest, 'FAILED', manifest.error);
        this.emit('failed', { id, error: manifest.error });
        return;
      }
      // DATA-LOSS GUARD: if a requested channel FAILED to transcribe, protect
      // that channel's raw audio from purge (never delete audio we never turned
      // into text). Mark the corresponding media file non-purgeable so even a
      // later FILED_VERIFIED purge leaves it on disk for re-processing.
      if (!t.allTracksOk) {
        const protectKind = (kind: ManifestFile['kind']): void => {
          const f = manifest.files.find((x) => x.kind === kind);
          if (f) f.purgeable = false;
        };
        if (micTrack && t.tracks.me === false) protectKind('mic-audio');
        if (systemTrack && t.tracks.them === false) protectKind('system-audio');
        if (!micTrack && !systemTrack && t.tracks.mixed === false) protectKind('video');
        this.emit('warning', { id, msg: `partial transcription; protected failed channel(s) from purge: ${t.error}` });
      }
      const transcriptPath = await this.transcriber.writeTranscript(dir, t.markdown);
      const tSha = sha256File(transcriptPath);
      manifest.files.push({
        path: transcriptPath,
        bytes: statSafeBytes(transcriptPath),
        sha256: tSha ?? '',
        purgeable: false, // transcript is the retained backup
        kind: 'transcript'
      });
      // Any normalised WAVs whisper/ffmpeg produced are purgeable derived media.
      this.registerDerivedWavs(manifest, dir);
      this.store.transition(manifest, 'TRANSCRIPT_VERIFIED');
      this.emit('progress', { id, state: 'TRANSCRIPT_VERIFIED' });

      // 2) Analyze (built-in summarizer for slice 1; agent pipeline later).
      this.store.transition(manifest, 'ANALYZING');
      this.emit('progress', { id, state: 'ANALYZING' });
      let outputs: Awaited<ReturnType<Summarizer>> = null;
      if (this.deps.summarize) {
        try {
          outputs = await this.deps.summarize(t.markdown);
        } catch (e) {
          this.emit('warning', { id, msg: `summarizer error: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      this.store.transition(manifest, 'OUTPUTS_STAGED');
      this.emit('progress', { id, state: 'OUTPUTS_STAGED' });

      // 3) File (main-process direct write + read-back).
      this.store.transition(manifest, 'FILING');
      this.emit('progress', { id, state: 'FILING' });
      // Local calendar date (NOT UTC) — a meeting after midnight local time must
      // file under the user's date, not the previous UTC day.
      const date = localDate(manifest.createdAt);
      const filed = fileDossier({
        meetingDir: dir,
        // Rendered once per destination so each note's transcript [[link]]
        // resolves in THAT destination (local basename vs in-vault copy).
        renderNote: (transcriptLinkTarget: string) =>
          renderDossier({
            manifest,
            date,
            summary: outputs?.summary,
            actionItems: outputs?.actionItems,
            decisions: outputs?.decisions,
            risks: outputs?.risks,
            followUps: outputs?.followUps,
            notes: outputs?.notes,
            attendees: outputs?.attendees,
            transcriptRef: transcriptLinkTarget
          }),
        transcriptPath,
        obsidianVaultPath: settings.obsidianVaultPath,
        obsidianFolder: settings.obsidianFolder || 'Meetings',
        date,
        meetingId: id,
        title: manifest.title
      });
      manifest.receipts.push(...filed.receipts);
      manifest.files.push(...filed.noteFiles);
      this.store.write(manifest);

      // 4) Verify every REQUIRED sink returned an ok receipt.
      if (!this.requiredSinksSatisfied(manifest)) {
        manifest.error = 'one or more required sinks failed to file; A/V retained';
        this.store.transition(manifest, 'FAILED', manifest.error);
        this.emit('failed', { id, error: manifest.error });
        return;
      }
      this.store.transition(manifest, 'FILED_VERIFIED');
      this.emit('progress', { id, state: 'FILED_VERIFIED' });

      // 5) Purge A/V (fail-closed) if enabled.
      if (settings.purgeAvAfterFiling) {
        manifest.purgeEligibleAt = Date.now() + Math.max(0, settings.purgeGraceMs || 0);
        this.store.transition(manifest, 'PURGE_ELIGIBLE');
        if ((settings.purgeGraceMs || 0) > 0) {
          this.emit('progress', { id, state: 'PURGE_ELIGIBLE' });
          // A grace window is handled by a sweep (see sweepPurgeEligible); don't
          // delete immediately.
          return;
        }
        await this.doPurge(id);
      }
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      const m = this.store.read(id);
      if (m && m.state !== 'PURGED') {
        m.error = err;
        this.store.transition(m, 'FAILED', err);
      }
      this.emit('failed', { id, error: err });
    }
  }

  /** Execute the fail-closed purge for a meeting that is PURGE_ELIGIBLE. */
  async doPurge(id: string): Promise<void> {
    const manifest = this.store.read(id);
    if (!manifest) return;
    if (manifest.state !== 'PURGE_ELIGIBLE') return; // guard: only from the gate
    if (!this.requiredSinksSatisfied(manifest)) return; // never purge unfiled
    const dir = this.store.ensureDir(id)!;
    this.store.transition(manifest, 'PURGING');
    const res = purgeAv({ meetingDir: dir, files: manifest.files });
    if (res.ok) {
      // Drop purged files from the manifest's file list (they're gone).
      manifest.files = manifest.files.filter((f) => !f.purgeable);
      this.store.transition(manifest, 'PURGED');
      this.emit('progress', { id, state: 'PURGED', deleted: res.deleted.length });
    } else {
      manifest.error = `purge incomplete: ${res.error}`;
      this.store.transition(manifest, 'FAILED', manifest.error);
      this.emit('failed', { id, error: manifest.error });
    }
  }

  /** Sweep meetings whose purge grace window has elapsed. Call on an interval. */
  sweepPurgeEligible(): void {
    for (const m of this.store.list()) {
      if (m.state === 'PURGE_ELIGIBLE' && (m.purgeEligibleAt ?? 0) <= Date.now()) {
        void this.doPurge(m.id);
      }
    }
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private requiredSinksSatisfied(m: MeetingManifest): boolean {
    const req = m.requiredSinks;
    const okFor = (sink: keyof RequiredSinks, receiptSink: string): boolean => {
      if (!req[sink]) return true; // not required
      return m.receipts.some((r) => r.sink === receiptSink && r.ok);
    };
    return (
      okFor('obsidian', 'obsidian') &&
      okFor('todos', 'todos') &&
      okFor('mempalace', 'mempalace') &&
      okFor('localDossier', 'local-dossier')
    );
  }

  private captureFilesToManifest(fin: { screen?: string; system?: string; mic?: string }): ManifestFile[] {
    const files: ManifestFile[] = [];
    const add = (path: string | undefined, kind: ManifestFile['kind']): void => {
      if (!path || !existsSync(path)) return;
      const bytes = statSafeBytes(path);
      if (bytes <= 0) return;
      files.push({ path, bytes, sha256: sha256File(path) ?? '', purgeable: true, kind });
    };
    add(fin.screen, 'video');
    add(fin.system, 'system-audio');
    add(fin.mic, 'mic-audio');
    return files;
  }

  private registerDerivedWavs(manifest: MeetingManifest, dir: string): void {
    try {
      // ffmpeg writes <name>.16k.wav; whisper writes <name>.json (small, fine to
      // leave). Register the WAVs as purgeable derived media.
      const { readdirSync } = require('node:fs') as typeof import('node:fs');
      for (const name of readdirSync(dir)) {
        if (name.endsWith('.16k.wav')) {
          const path = `${dir}/${name}`;
          if (!manifest.files.some((f) => f.path === path)) {
            manifest.files.push({
              path,
              bytes: statSafeBytes(path),
              sha256: sha256File(path) ?? '',
              purgeable: true,
              kind: 'wav'
            });
          }
        }
      }
    } catch {
      /* best-effort */
    }
  }
}

function statSafeBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Local (not UTC) calendar date as YYYY-MM-DD. */
function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export * from './types';
