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
import { existsSync, statSync, statfsSync } from 'node:fs';
import { CaptureManager } from './capture';
import { Transcriber, type WhisperModel } from './transcribe';
import { MeetingStore, sha256File } from './store';
import { renderDossier, fileDossier, purgeAv } from './filing';
import { MeetingDetector } from './detect';
import { mlog, initMeetingLog, meetingLogPath } from './mlog';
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
  actionItems?: Array<{ text: string; owner?: string; due?: string; verdict?: string; evidence?: string }>;
  decisions?: string[];
  risks?: string[];
  followUps?: string[];
  notes?: string;
  attendees?: string[];
  /** True when at least one analysis angle produced usable output. When the
   *  summarizer is present but returns ok:false, the pipeline retains A/V. */
  ok: boolean;
} | null>;

export interface MeetingManagerDeps {
  getHome: () => string | null;
  getSettings: () => MeetingSettings;
  /** Absolute path to the compiled Swift capture sidecar. */
  getSidecarPath: () => string;
  /** Optional LLM summarizer (agent pipeline lands here in a later slice). */
  summarize?: Summarizer;
  /** Optional multi-angle memory filer (MemPalace mine + hive tasks). Returns
   *  extra SinkReceipts to append to the manifest. Best-effort. */
  fileMemory?: (input: {
    manifest: MeetingManifest;
    meetingDir: string;
    actionItems?: Array<{ text: string; owner?: string; due?: string; verdict?: string }>;
  }) => Promise<import('./types').SinkReceipt[]>;
  /** Optional profile resolver, wired by the main process. Given the recorded
   *  window, returns the resolved project + the roster note-takers that should gather
   *  in the boardroom. Snapshotted onto the manifest at record start so filing + the
   *  office viz agree, and mid-run config edits don't change a running job. Best-effort
   *  (a throw/absent resolver just means no project/note-takers — legacy behaviour). */
  resolveProfile?: (window: { app?: string; title?: string; meetingTitle?: string }) =>
    import('./types').ProcessingProfile | null;
}

export class MeetingManager extends EventEmitter {
  readonly capture: CaptureManager;
  readonly transcriber: Transcriber;
  readonly store: MeetingStore;
  readonly detector: MeetingDetector;
  /** The meeting currently recording (only one at a time in slice 1). */
  private activeId: string | null = null;
  /** Synchronous single-flight START lock. `activeId` is only set AFTER the async
   *  capture.start() resolves, so two concurrent starts (e.g. a manual click racing an
   *  auto-arm accept) would both pass the activeId check and each persist a manifest
   *  before the sidecar rejects the loser. This flag is taken synchronously at the top of
   *  startRecording so the second caller is refused immediately (Codex review P2-17). */
  private startInFlight = false;

  constructor(private deps: MeetingManagerDeps) {
    super();
    // Wire the runtime log first so everything below (and the pipeline) records to
    // <harnessHome>/meetings/runtime.log for the user to hand back after an E2E.
    initMeetingLog(deps.getHome);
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
    this.capture.on('stream_stopped', (msg: string) => {
      mlog.warn('capture stream stopped (window minimized?)', { id: this.activeId, msg });
      this.emit('stream_stopped', { id: this.activeId, msg });
    });
    // The CaptureManager is an EventEmitter that may emit 'error' (e.g. sidecar
    // reports a mid-recording failure). An EventEmitter with no 'error' listener
    // throws and crashes the process — so we always absorb it here and re-emit
    // it as a namespaced meeting event instead.
    this.capture.on('error', (e: Error) => {
      mlog.error('capture error event', { id: this.activeId, error: e?.message ?? String(e) });
      this.emit('capture-error', { id: this.activeId, error: e?.message ?? String(e) });
    });
    // Surface the sidecar's own stderr into the runtime log (helps diagnose
    // permission / codec failures during an E2E).
    this.capture.on('stderr', (s: string) => { const t = String(s).trim(); if (t) mlog.warn('sidecar stderr', { msg: t.slice(0, 300) }); });
    mlog.info('MeetingManager ready', {
      captureAvailable: this.capture.available(),
      sidecar: this.capture.sidecar(),
      logPath: meetingLogPath() ?? '(no home yet)'
    });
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

  /** Whether a capture is in progress right now. */
  isRecording(): boolean {
    return this.activeId !== null;
  }

  /** Re-evaluate whether the auto-detect poll loop should run (call after a
   *  settings change). Starts it when enabled, stops it when the feature is off.
   *  If the feature was just disabled while a recording is in progress, finalize
   *  that recording (stop + process) rather than orphaning the native sidecar. */
  syncDetector(): void {
    const enabled = this.deps.getSettings().enabled;
    if (enabled) {
      this.detector.start();
    } else {
      this.detector.stop();
      // Disabling mid-recording must not leave the ScreenCaptureKit sidecar
      // running headless. Stop it gracefully so the capture is finalized and the
      // downstream pipeline still transcribes/files what was captured.
      if (this.activeId) void this.stopRecording().catch(() => undefined);
    }
  }

  /** App-quit cleanup: stop any in-progress capture so we never leave the native
   *  sidecar running or a meeting stuck in CAPTURING. Best-effort + bounded so it
   *  can't hang the quit path. The downstream pipeline (transcribe/file) is left
   *  to run opportunistically; capture itself is always torn down. */
  async shutdown(): Promise<void> {
    this.detector.stop();
    if (!this.activeId) return;
    const id = this.activeId;
    try {
      // Give the finalize a short budget; if it exceeds it, hard-stop capture.
      await Promise.race([
        this.stopRecording(),
        new Promise((resolve) => setTimeout(resolve, 8000))
      ]);
    } catch {
      /* best-effort */
    } finally {
      // Whatever happened, make sure the native process is not left alive.
      await this.capture.stop().catch(() => undefined);
      if (this.activeId === id) this.activeId = null;
    }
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
    /** How the recording was initiated (audit + auto-stop policy). Default 'manual'. */
    origin?: 'manual' | 'detector' | 'calendar';
  }): Promise<{ ok: boolean; meetingId?: string; error?: string }> {
    mlog.info('startRecording requested', { windowId: opts.windowId, app: opts.app, title: opts.title, mic: opts.mic, system: opts.system });
    if (!this.active()) { mlog.warn('start refused: recorder disabled'); return { ok: false, error: 'meeting recorder disabled' }; }
    if (this.activeId) { mlog.warn('start refused: already recording', { activeId: this.activeId }); return { ok: false, error: 'a meeting is already recording' }; }
    if (this.startInFlight) { mlog.warn('start refused: another start already in progress'); return { ok: false, error: 'a meeting start is already in progress' }; }
    if (!this.capture.available()) { mlog.error('start refused: capture sidecar unavailable', { sidecar: this.capture.sidecar() }); return { ok: false, error: 'capture sidecar unavailable (macOS only / not built)' }; }

    // Hold the synchronous start lock for the whole method (released in the finally).
    this.startInFlight = true;
    try {
    const id = randomUUID();
    const dir = this.store.ensureDir(id);
    if (!dir) return { ok: false, error: 'no harnessHome' };

    // Free-space preflight: screen+audio capture can be large (hundreds of MB per
    // hour). Refuse to start if the volume is critically low, so we never fill the
    // disk mid-meeting and corrupt the capture (and the rest of the OS).
    const freeErr = freeSpaceError(dir);
    if (freeErr) { mlog.error('start refused: low disk', { dir, err: freeErr }); return { ok: false, error: freeErr }; }

    const settings = this.deps.getSettings();
    // Snapshot the processing profile NOW (project + note-takers) so filing + the
    // office viz agree and a mid-meeting config edit can't change a running job.
    let profile: import('./types').ProcessingProfile | undefined;
    try {
      profile = this.deps.resolveProfile?.({ app: opts.app, title: opts.title, meetingTitle: opts.title }) ?? undefined;
    } catch (e) {
      mlog.warn('resolveProfile threw; recording without a project/note-takers', { err: e instanceof Error ? e.message : String(e) });
    }
    const manifest: MeetingManifest = {
      id,
      title: opts.title || 'Meeting',
      state: 'CAPTURING',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      window: { windowId: opts.windowId, title: opts.title, app: opts.app, bundleId: opts.bundleId },
      startOrigin: opts.origin ?? 'manual',
      captured: { screen: true, system: opts.system, mic: opts.mic },
      files: [],
      requiredSinks: settings.requiredSinks,
      receipts: [],
      profile
    };
    if (profile) {
      mlog.info('processing profile', { id, projectId: profile.projectId ?? null, method: profile.projectMethod, noteTakers: (profile.noteTakerIds ?? []).length });
    }
    this.store.journal({ at: Date.now(), meetingId: id, from: 'INIT', to: 'CAPTURING' });
    // Fail-closed: if we can't durably persist the manifest (full disk, rename
    // error), do NOT start recording — a meeting with no durable state can't be
    // processed or reliably stopped. Better to refuse than to capture blind.
    const wrote = this.store.write(manifest);
    if (!wrote.ok) {
      return { ok: false, error: `could not persist meeting state: ${wrote.error}` };
    }

    mlog.info('spawning capture sidecar', { id, dir });
    const started = await this.capture.start({ windowId: opts.windowId, outDir: dir, mic: opts.mic, system: opts.system });
    if (!started.ok) {
      mlog.error('capture failed to start', { id, error: started.error });
      manifest.error = started.error;
      this.store.transition(manifest, 'FAILED', started.error);
      return { ok: false, error: started.error };
    }
    this.activeId = id;
    mlog.info('recording started', { id });
    // Carry the resolved note-takers so the office viz gathers the RELEVANT agents
    // (the project's PM + members) instead of the whole floor. Empty/undefined ⇒ the
    // renderer falls back to gathering available agents (legacy behaviour).
    this.emit('recording-started', { id, noteTakerIds: profile?.noteTakerIds ?? [], projectId: profile?.projectId ?? null });
    return { ok: true, meetingId: id };
    } finally {
      this.startInFlight = false;
    }
  }

  /**
   * Stop recording and run the full downstream pipeline asynchronously. Resolves
   * as soon as capture is finalized; downstream (transcribe→file→purge) runs in
   * the background and emits progress events.
   */
  async stopRecording(): Promise<{ ok: boolean; meetingId?: string; error?: string }> {
    const id = this.activeId;
    if (!id) { mlog.warn('stop requested but not recording'); return { ok: false, error: 'not recording' }; }
    mlog.info('stopRecording requested', { id });
    const manifest = this.store.read(id);
    if (!manifest) {
      mlog.error('stop: manifest missing; stopping capture anyway', { id });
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
      mlog.error('capture finalize failed', { id, error: fin.error });
      manifest.error = fin.error;
      this.store.transition(manifest, 'FAILED', fin.error);
      this.emit('failed', { id, error: fin.error });
      return { ok: false, meetingId: id, error: fin.error };
    }

    manifest.frames = fin.frames ?? 0;
    manifest.endedAt = Date.now();
    manifest.durationMs = manifest.endedAt - manifest.createdAt;
    // Record captured files in the manifest with checksums.
    manifest.files = this.captureFilesToManifest(fin);
    mlog.info('capture finalized', {
      id, frames: manifest.frames, durationMs: manifest.durationMs,
      files: manifest.files.map((f) => `${f.kind}:${f.bytes}b`).join(',')
    });
    // Verify at least one A/V file exists + non-empty.
    const anyMedia = manifest.files.some((f) => f.bytes > 0 && (f.kind === 'video' || f.kind === 'mic-audio' || f.kind === 'system-audio'));
    if (!anyMedia) {
      mlog.error('no media captured', { id, hint: 'permission denied or window closed instantly?' });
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
    mlog.info('pipeline start', { id });
    try {
      // 1) Transcribe (local, on-device).
      this.store.transition(manifest, 'TRANSCRIBING');
      this.emit('progress', { id, state: 'TRANSCRIBING' });
      mlog.info('transcribing', { id });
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
        mlog.error('transcription failed', { id, error: t.error });
        manifest.error = `transcription failed: ${t.error}`;
        this.store.transition(manifest, 'FAILED', manifest.error);
        this.emit('failed', { id, error: manifest.error });
        return;
      }
      mlog.info('transcript ready', { id, allTracksOk: t.allTracksOk, chars: t.markdown?.length ?? 0 });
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

      // 2) Analyze (multi-agent summarizer). CRITICAL for data-safety: if a
      //    summarizer is configured but analysis FAILS (threw, or produced no
      //    usable output), we must NOT proceed to file an empty dossier and purge
      //    the A/V — that would irreversibly destroy the only record of a meeting
      //    we never actually analysed. In that case we retain A/V and FAIL.
      this.store.transition(manifest, 'ANALYZING');
      this.emit('progress', { id, state: 'ANALYZING' });
      mlog.info('analyzing', { id, summarizerWired: !!this.deps.summarize });
      let outputs: Awaited<ReturnType<Summarizer>> = null;
      if (this.deps.summarize) {
        try {
          outputs = await this.deps.summarize(t.markdown);
        } catch (e) {
          mlog.error('summarizer threw', { id, error: e instanceof Error ? e.message : String(e) });
          this.emit('warning', { id, msg: `summarizer error: ${e instanceof Error ? e.message : String(e)}` });
          outputs = null;
        }
        const analysisOk = !!outputs && outputs.ok === true;
        manifest.analysisOk = analysisOk;
        mlog.info('analysis result', { id, analysisOk, actionItems: outputs?.actionItems?.length ?? 0, decisions: outputs?.decisions?.length ?? 0 });
        if (!analysisOk) {
          // Retain everything. Mark the media non-purgeable so even a later
          // manual/eligible purge can't delete it, and FAIL so the user can retry.
          for (const f of manifest.files) {
            if (f.kind === 'video' || f.kind === 'system-audio' || f.kind === 'mic-audio' || f.kind === 'wav') {
              f.purgeable = false;
            }
          }
          manifest.error = 'analysis failed or produced no output; A/V retained for retry';
          mlog.error('analysis failed; A/V retained', { id });
          this.store.write(manifest);
          this.store.transition(manifest, 'FAILED', manifest.error);
          this.emit('failed', { id, error: manifest.error });
          return;
        }
      } else {
        // No summarizer wired: a transcript-only dossier is an intentional,
        // complete result — analysis is "ok" (nothing to fail).
        manifest.analysisOk = true;
      }
      // Persist the outputs so the renderer can display them from the manifest
      // (verdict + evidence included so the UI can show "already covered").
      if (outputs) {
        manifest.outputs = {
          summary: outputs.summary,
          actionItems: outputs.actionItems,
          decisions: outputs.decisions,
          risks: outputs.risks,
          followUps: outputs.followUps,
          notes: outputs.notes,
          attendees: outputs.attendees
        };
      }
      this.store.write(manifest);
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

      // 3b) Multi-angle memory filing (MemPalace mine + hive task ledger). Runs
      //     after the dossier + transcript are on disk so mining sees them.
      if (this.deps.fileMemory) {
        try {
          const memReceipts = await this.deps.fileMemory({
            manifest,
            meetingDir: dir,
            actionItems: outputs?.actionItems
          });
          if (memReceipts.length) {
            manifest.receipts.push(...memReceipts);
            this.store.write(manifest);
          }
        } catch (e) {
          this.emit('warning', { id, msg: `memory filing error: ${e instanceof Error ? e.message : String(e)}` });
        }
      }

      mlog.info('filed dossier', { id, receipts: manifest.receipts.map((r) => `${r.sink}:${r.ok ? 'ok' : 'fail'}`).join(',') });

      // 4) Verify every REQUIRED sink returned an ok receipt.
      if (!this.requiredSinksSatisfied(manifest)) {
        mlog.error('required sink(s) failed; A/V retained', { id });
        manifest.error = 'one or more required sinks failed to file; A/V retained';
        this.store.transition(manifest, 'FAILED', manifest.error);
        this.emit('failed', { id, error: manifest.error });
        return;
      }
      this.store.transition(manifest, 'FILED_VERIFIED');
      this.emit('progress', { id, state: 'FILED_VERIFIED' });
      mlog.info('filed + verified', { id, purgeAfter: settings.purgeAvAfterFiling });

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
      mlog.error('pipeline threw', { id, error: err });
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
      mlog.info('purged A/V', { id, deleted: res.deleted.length });
      this.emit('progress', { id, state: 'PURGED', deleted: res.deleted.length });
    } else {
      mlog.error('purge incomplete; A/V retained', { id, error: res.error });
      manifest.error = `purge incomplete: ${res.error}`;
      this.store.transition(manifest, 'FAILED', manifest.error);
      this.emit('failed', { id, error: manifest.error });
    }
  }

  /**
   * User-initiated "delete raw A/V now" from the UI. Accepts a meeting in either
   * FILED_VERIFIED (grace window not yet started / disabled) or PURGE_ELIGIBLE,
   * verifies the required sinks + analysis, moves it to PURGE_ELIGIBLE if needed,
   * and runs the fail-closed purge. Returns a REAL result (never a blind ok).
   */
  async requestPurge(id: string): Promise<{ ok: boolean; error?: string; deleted?: number }> {
    const manifest = this.store.read(id);
    if (!manifest) return { ok: false, error: 'meeting not found' };
    if (manifest.state === 'PURGED') return { ok: true, deleted: 0 };
    if (manifest.state !== 'FILED_VERIFIED' && manifest.state !== 'PURGE_ELIGIBLE') {
      return { ok: false, error: `cannot purge from state ${manifest.state}` };
    }
    if (manifest.analysisOk === false) return { ok: false, error: 'analysis failed; A/V retained for retry' };
    if (!this.requiredSinksSatisfied(manifest)) return { ok: false, error: 'required sinks not satisfied; A/V retained' };
    // Move to PURGE_ELIGIBLE (with an immediate eligibility) so doPurge's guard passes.
    if (manifest.state === 'FILED_VERIFIED') {
      manifest.purgeEligibleAt = Date.now();
      this.store.transition(manifest, 'PURGE_ELIGIBLE');
    }
    await this.doPurge(id);
    const after = this.store.read(id);
    if (after?.state === 'PURGED') return { ok: true };
    return { ok: false, error: after?.error || 'purge did not complete' };
  }

  /**
   * Startup crash-recovery. A meeting left mid-flight when the app died (state
   * CAPTURING / FINALIZING / TRANSCRIBING / ANALYZING / FILING) can't be resumed
   * safely, but its captured A/V on disk is valuable. Mark such meetings FAILED
   * (which NEVER auto-purges) and pin their media non-purgeable so the user can
   * retry processing or recover the recording manually. Idempotent.
   */
  reconcileOnStartup(): void {
    const stuck = new Set(['CAPTURING', 'FINALIZING', 'CAPTURE_VERIFIED', 'TRANSCRIBING', 'TRANSCRIPT_VERIFIED', 'ANALYZING', 'OUTPUTS_STAGED', 'FILING']);
    for (const m of this.store.list()) {
      if (!stuck.has(m.state)) continue;
      for (const f of m.files) {
        if (f.kind === 'video' || f.kind === 'system-audio' || f.kind === 'mic-audio' || f.kind === 'wav') f.purgeable = false;
      }
      m.error = `recovered after an unexpected shutdown while ${m.state}; A/V retained`;
      this.store.transition(m, 'FAILED', m.error);
      this.emit('failed', { id: m.id, error: m.error });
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

/** Minimum free space required to START a recording. Capture is roughly a few
 *  hundred MB/hour; 2 GB is a conservative floor that also protects the OS. */
const MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

/** Return a human error if the volume holding `dir` is critically low on space,
 *  or null if there's enough (or we can't tell — statfs unsupported ⇒ allow). */
function freeSpaceError(dir: string): string | null {
  try {
    const st = statfsSync(dir);
    const free = st.bavail * st.bsize; // bytes available to an unprivileged user
    if (free < MIN_FREE_BYTES) {
      const gb = (free / (1024 * 1024 * 1024)).toFixed(1);
      return `not enough free disk space to record (${gb} GB free; need ≥ 2 GB). Free up space and try again.`;
    }
    return null;
  } catch {
    return null; // can't determine (older platform) — don't block recording
  }
}

/** Local (not UTC) calendar date as YYYY-MM-DD. */
function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export * from './types';
