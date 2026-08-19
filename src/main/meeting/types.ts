/**
 * Shared types for the meeting recorder. Kept dependency-free so both the
 * main-process manager and (a mirrored subset in) the renderer can use them.
 */

/**
 * The durable lifecycle of a meeting. Advances forward only; each transition is
 * journaled so a crash can recover. Deletion of A/V is gated behind
 * FILED_VERIFIED — never a timer alone (Codex's fail-closed requirement).
 */
export type MeetingState =
  | 'CAPTURING' //   recording in progress
  | 'FINALIZING' //  stopping capture, flushing writers
  | 'CAPTURE_VERIFIED' // A/V files exist + non-empty + checksummed
  | 'TRANSCRIBING' // whisper running
  | 'TRANSCRIPT_VERIFIED' // transcript.md exists + non-empty + checksummed
  | 'ANALYZING' //   agents producing structured proposals
  | 'OUTPUTS_STAGED' // summary/actions/decisions validated on disk
  | 'FILING' //      writing to Obsidian / todos / MemPalace
  | 'FILED_VERIFIED' // every required sink returned a verified receipt
  | 'PURGE_ELIGIBLE' // A/V may now be deleted
  | 'PURGING'
  | 'PURGED' //      A/V gone, transcript retained
  | 'FAILED' //      terminal error; A/V is NEVER auto-purged from here
  | 'CANCELLED'; //  user stopped before completion; A/V retained for user

/** A file the manifest owns, with a checksum for read-back verification. */
export interface ManifestFile {
  path: string;
  bytes: number;
  sha256: string;
  /** Whether the purge routine is allowed to delete this file. Transcript and
   *  curated notes are retained (false); raw A/V + derived media are true. */
  purgeable: boolean;
  kind: 'video' | 'system-audio' | 'mic-audio' | 'wav' | 'transcript' | 'note' | 'proposal' | 'other';
}

/** A receipt proving an output was durably written to a sink and read back. */
export interface SinkReceipt {
  sink: 'obsidian' | 'todos' | 'mempalace' | 'hive' | 'local-dossier';
  ok: boolean;
  /** e.g. the note path, the task ids upserted, the palace wing. */
  ref: string;
  /** Checksum of what was written, when applicable (for read-back proof). */
  sha256?: string;
  at: number;
  error?: string;
}

/** Which sinks MUST return an ok receipt before A/V may be purged. Snapshotted
 *  per-meeting so changing config later can't retroactively make an old meeting
 *  purgeable without its required sinks. */
export interface RequiredSinks {
  obsidian: boolean;
  todos: boolean;
  mempalace: boolean;
  localDossier: boolean;
}

/** The processing profile: which agents/models handle this meeting. Snapshotted
 *  at record/analysis start so mid-run config edits don't change a running job, and
 *  so meeting task-filing + the office visualization know the project + note-takers. */
export interface ProcessingProfile {
  /** Agent ids (from the hive roster) assigned to process the transcript. */
  agentIds: string[];
  /** Fallback: if no agents assigned, the manager does a built-in single-model
   *  summarization pass using the configured provider/model. */
  fallbackProvider?: string;
  fallbackModel?: string;
  /** Resolved stable project id for this meeting (see resolve.ts). Drives action-item
   *  routing + which agents gather in the boardroom. Null/absent ⇒ unresolved intake. */
  projectId?: string | null;
  /** How the projectId was resolved (audit): explicit vs fuzzy vs none. */
  projectMethod?: 'preferred' | 'alias' | 'none';
  /** Roster agent ids chosen to "attend"/take notes on the floor — the project's
   *  manager + its members (relevance by project). Distinct from `agentIds` (analysis
   *  models) and from transcript attendees (real people who spoke). */
  noteTakerIds?: string[];
}

export interface MeetingManifest {
  id: string; // stable meeting id (used as the todo/action namespace)
  title: string;
  state: MeetingState;
  createdAt: number;
  updatedAt: number;
  /** Window we recorded (for the user's reference + re-detection). */
  window?: { windowId: number; title: string; app: string; bundleId: string };
  /** How this recording was started (audit). 'manual' = user clicked Record; 'detector'
   *  = auto-armed off a detected live window; 'calendar' = auto-armed off a live calendar
   *  event. Auto-started recordings get an absolute max-duration safety ceiling. */
  startOrigin?: 'manual' | 'detector' | 'calendar';
  /** Whether we captured each stream. */
  captured: { screen: boolean; system: boolean; mic: boolean };
  files: ManifestFile[];
  requiredSinks: RequiredSinks;
  receipts: SinkReceipt[];
  profile?: ProcessingProfile;
  /** Frame health at stop: 0 frames ⇒ audio-only (minimized window). */
  frames?: number;
  /** Wall-clock recording duration (ms), stamped at stop. */
  durationMs?: number;
  /** When the recording ended (stop pressed / auto-stopped). */
  endedAt?: number;
  /** The analysis outputs (persisted so the renderer can display them without
   *  re-reading the dossier). Populated at OUTPUTS_STAGED. */
  outputs?: {
    summary?: string;
    actionItems?: Array<{ text: string; owner?: string; due?: string; verdict?: string; evidence?: string }>;
    decisions?: string[];
    risks?: string[];
    followUps?: string[];
    notes?: string;
    attendees?: string[];
  };
  /** Whether analysis actually produced usable outputs (≥1 successful angle).
   *  When analysis is expected but this is false, the A/V is NEVER purged. */
  analysisOk?: boolean;
  /** Human-readable last error when state === FAILED. */
  error?: string;
  /** Retention grace: A/V becomes purge-eligible only after FILED_VERIFIED;
   *  this optional timestamp records when the grace window ends. */
  purgeEligibleAt?: number;
}

/** An append-only journal entry (crash recovery). */
export interface JournalEntry {
  at: number;
  meetingId: string;
  from: MeetingState | 'INIT';
  to: MeetingState;
  note?: string;
}

/** Public-facing settings for the meeting recorder (mirrored into HarnessConfig). */
export interface MeetingSettings {
  enabled: boolean;
  /** Delete A/V after FILED_VERIFIED (keep transcript). Default true. */
  purgeAvAfterFiling: boolean;
  /** Grace period (ms) to keep A/V after it becomes purge-eligible. Default 0. */
  purgeGraceMs: number;
  /** Which sinks are required before purge is allowed. */
  requiredSinks: RequiredSinks;
  /** Whisper model. */
  whisperModel: string;
  /** Label for the user's own (mic) channel in transcripts, e.g. 'Joseph (Me)'.
   *  Defaults to 'Me' when unset. */
  meLabel?: string;
  /** Obsidian vault path for filing notes (main-process direct write). */
  obsidianVaultPath?: string;
  /** Sub-folder in the vault for meeting notes. Default 'Meetings'. */
  obsidianFolder: string;
  /** Default agents to assign to processing. */
  processingAgentIds: string[];
  /** Auto start/end detection: watch for a meeting-app window appearing and
   *  suggest recording (always confirm-first, never silent). Default false. */
  autoDetect?: boolean;
}
