import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import {
  autoModeFlagForProvider,
  defaultCommandForProvider,
  inferAgentProvider,
  providerPreset,
  type AgentProvider
} from '../shared/agentProvider';
import { defaultMcpDefaults } from '../shared/mcpCatalog';
import { expandTilde } from './fs';
import type { IntegrationRecord, ConnectedAccount } from '../shared/integrations';
import {
  DEFAULT_CONTEXT_TRIGGER,
  DEFAULT_ORG_TRIGGER,
  DEFAULT_TRIGGER_MODE,
  DEFAULT_WEBHOOK_SCHEMA,
  type ContextTriggerConfig,
  type OrgTriggerConfig,
  type WebhookTrigger
} from '../shared/triggers';

/** A recurring auto-dispatched mission fired on an interval by the scheduler. */
export interface ScheduledMission {
  id: string;
  label: string;
  intervalMs: number;
  to: string;
  body: string;
  enabled: boolean;
  /** When true, the scheduler asks the renderer to compact live terminals when
   *  this mission fires — but only agents whose context has filled past the bar
   *  in `contextTrigger.compact` (60% by default, 40% on ~1M-token windows), so
   *  small/idle sessions are left alone instead of compacting on every tick.
   *
   *  This gate used to be described here but was never actually implemented: every
   *  live agent was compacted on every tick. It is real now, and the bars live in
   *  `ContextTriggerConfig` where the operator can edit them, so do not restate
   *  the numbers anywhere else — they will drift. */
  autoCompact?: boolean;
  lastFiredAt?: number;
  /** Mission flavor. Absent ⇒ 'dispatch' (the classic interval-dispatch mission,
   *  e.g. the ops standup). 'heartbeat' (Lane A #1) is a context-aware beat: it
   *  observes live floor state, re-engages a quiet god, and ticks the circuit
   *  breaker — armed with an adaptive cadence, not a fixed setInterval. */
  kind?: 'dispatch' | 'heartbeat' | 'compact';
  /** Heartbeat only: a floor is "quiet" when no tracked signal (log.jsonl mtime,
   *  inbox/outbox mtimes, any PTY output) has moved in this many ms. Default
   *  ~5 min. NOT derived from registry.status (which never transitions in main). */
  quietThresholdMs?: number;
}

/** The built-in hourly ops standup: god reviews who's doing what + whether tasks
 *  are on track and agents are running, and every terminal's context is compacted.
 *  Shipped enabled by default; users can toggle it off in the Command Center. */
export const OPS_STANDUP_MISSION: ScheduledMission = {
  id: 'ops-standup',
  label: 'Hourly ops standup',
  intervalMs: 3_600_000,
  to: 'god',
  body:
    'Hourly ops standup. Review every agent: who is doing what, and confirm each ' +
    'is still running (not stalled or idle-stale). Check the task board — are ' +
    'in-flight tasks on track, and is anything blocked or unowned? Flag stale ' +
    'agents and at-risk tasks, and keep the board accurate. (As part of this ' +
    "standup each working agent is asked to summarise its current task and the " +
    'next step, then compact and resume from the same point — so terminal ' +
    'contexts stay bounded without losing work. The compaction is queued and ' +
    'runs when an agent is idle, so it never interrupts work mid-step.)',
  enabled: true
  // NO autoCompact. Compaction belongs to contextTrigger.compact and nothing else.
  // This flag used to live here as well, which meant a default install asked for
  // compaction on TWO cadences — hourly from this standup and 2-hourly from the
  // trigger — the exact "two controls that disagree" the maint-1 retirement below
  // was written to end. The standup's own prose still describes compaction, and
  // that stays true: the trigger does it, just not on this mission's clock.
};

/** The built-in heartbeat (Lane A #1). A context-aware beat that, each tick,
 *  observes live floor state and — only when the floor has gone quiet — drops a
 *  digest into god's inbox and (if god's PTY is genuinely idle) nudges it to
 *  re-engage anyone stalled. The same beat ticks the circuit breaker.
 *
 *  Shipped DISABLED by default (opt-in): unlike the standup, which only sends a
 *  hive message, the heartbeat types into god's PTY, so the user turns it on
 *  explicitly in the Command Center once they want active re-engagement.
 *  `intervalMs` is the normal-cadence base; the scheduler derives a tighter beat
 *  when an agent looks stuck and a slower one right after a re-engage. */
export const HEARTBEAT_MISSION: ScheduledMission = {
  id: 'heartbeat',
  label: 'Floor heartbeat',
  intervalMs: 120_000,
  to: 'god',
  body:
    'Floor heartbeat: the team has gone quiet. Review the digest in your inbox, ' +
    're-engage anyone stalled or blocked, and keep the board accurate — or rest ' +
    'if the work is genuinely done.',
  enabled: false,
  kind: 'heartbeat',
  quietThresholdMs: 300_000
};

/** The dedicated auto-compact MAINTENANCE schedule (maint-1). DECOUPLED from the
 *  ops standup so editing/replacing a standup can never silently disable
 *  compaction again (the bug this fixes). It fires ONLY the auto-compact signal —
 *  `kind:'compact'` makes syncMissions skip the hive.send dispatch (empty to/body).
 *  Shipped DISABLED (v0.3.4 founder decision): scheduled compaction is opt-in.
 *  Turn it on in Settings → General or the Schedules tab; the Schedules warning
 *  panel explains the risk of leaving it off for long-running agents. It is the
 *  SINGLE source of truth for compaction, and it's persistent: deleting it makes
 *  it reappear DISABLED.
 *  Existing installs keep whatever enabled state the user already has
 *  (compactMaintenanceSeeded guards re-seeding). */
export const COMPACT_MAINTENANCE_MISSION: ScheduledMission = {
  id: 'compact-maintenance',
  label: 'Auto-compact (maintenance)',
  // 2h, matching DEFAULT_CONTEXT_TRIGGER.compact.everyMs. The two cadences must
  // agree: this mission is the schedule half of the same behaviour the context
  // trigger now owns, and a 1h seed here would keep interrupting agents on the
  // old rhythm no matter what the trigger says.
  intervalMs: 7_200_000,
  to: '',
  body: '',
  enabled: false,
  autoCompact: true,
  kind: 'compact'
};

/** The 1h cadence `compact-maintenance` was seeded with before Triggers doubled
 *  it. `migrateTriggersV1` bumps only missions still sitting on this EXACT value,
 *  so an interval the user tuned by hand is left exactly where they put it. */
const LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS = 3_600_000;

/** Circuit-breaker thresholds (Lane A #6.6b). The breaker runs inside the
 *  heartbeat beat, so it only ticks when the heartbeat is enabled. Trip
 *  conditions are behavioral by default; `costCapUsd` is the only $-based one and
 *  is unset by default (a hardcoded dollar default would be arbitrary). Defaults
 *  are deliberately conservative and steer-first — `hardStop` is OFF unless the
 *  user opts in, so the breaker never auto-kills a healthy long-runner. */
export interface CircuitBreakerConfig {
  /** Master switch for breaker evaluation within the beat. Default true. */
  enabled?: boolean;
  /** Allow the top of the ladder (kill PTY + archive). Default false = the
   *  breaker may steer/constrain but never hard-stops until the user opts in. */
  hardStop?: boolean;
  /** Consecutive identical tool calls (same name+input) before tripping. */
  repeatedToolLimit?: number;
  /** Consecutive api_error / retry events before tripping. */
  errorStormLimit?: number;
  /** Output-token velocity (tokens/min, diffed across beats) before tripping. */
  tokenVelocityPerMin?: number;
  /** Consecutive 'unchanged_after_mutation' rounds (the mutation-stall arm) before
   *  tripping. A worker that keeps ATTEMPTING repo changes while the working-tree
   *  fingerprint never moves is a real spiral even when every command differs.
   *  Default 3 (deliberately higher than the 2-beat no-progress debounce because
   *  content fingerprinting + shell classification add uncertainty). */
  mutationStallLimit?: number;
}

/** Enterprise Knowledge Graph (multimodal context store + agent access tool).
 *  The user ingests their own documents/images/PDFs; agents query them on demand
 *  via the `kg` CLI. Opt-in like the heartbeat/Slack features — `enabled` gates
 *  everything (no env injected, no prompt line, no store touched when off). See
 *  docs/design/knowledge-graph.md. */
export interface KnowledgeGraphConfig {
  /** Master switch. Default false = zero behaviour change (the feature is dark). */
  enabled?: boolean;
  /** Override the store location. Unset = <userData>/knowledge. */
  rootPath?: string;
}

/** Meeting recorder settings (macOS ScreenCaptureKit + local whisper). Opt-in;
 *  everything is dark until `enabled`. The full type lives in
 *  src/main/meeting/types.ts (MeetingSettings) but config stores a plain shape so
 *  config.ts stays free of a meeting-module import. Deep-filled on read. */
export interface MeetingConfig {
  /** Master switch. Default false = the feature is dark (no capture, no UI wiring). */
  enabled?: boolean;
  /** Auto start/end detection — suggest recording when a meeting window appears
   *  (always confirm-first, never silent). Default false. */
  autoDetect?: boolean;
  /** Delete raw A/V after everything is durably filed (keep transcript). Default true. */
  purgeAvAfterFiling?: boolean;
  /** Grace period (ms) to keep A/V after it becomes purge-eligible. Default 0. */
  purgeGraceMs?: number;
  /** Which sinks MUST return an ok receipt before A/V may be purged. */
  requiredSinks?: { obsidian?: boolean; todos?: boolean; mempalace?: boolean; localDossier?: boolean };
  /** Whisper model id (local). Default 'base.en'. */
  whisperModel?: string;
  /** Obsidian vault path for filing curated meeting notes (main-process write). */
  obsidianVaultPath?: string;
  /** Sub-folder in the vault for meeting notes. Default 'Meetings'. */
  obsidianFolder?: string;
  /** Label for the user's own (mic) channel in transcripts. Default 'Me'. */
  meLabel?: string;
  /** Default agent ids assigned to process the transcript (multi-agent analysis). */
  processingAgentIds?: string[];
  /** Repo paths the cross-reference step searches before proposing TODOs. */
  crossRefRepoPaths?: string[];
  /** Per-angle model assignment for multi-agent analysis. Each analysis "angle"
   *  (summary, action-items, decisions, risks, follow-ups, knowledge) can run on
   *  its own backend/model — e.g. Claude on summary, GPT/Codex on action items,
   *  a local Ollama model on knowledge. Omit to use the default (all Claude CLI). */
  analysisAngles?: Array<{
    angle: 'summary' | 'action-items' | 'decisions' | 'risks' | 'follow-ups' | 'knowledge';
    /** 'claude-cli' uses the installed Claude Code (plan quota, no key). 'http'
     *  uses an API endpoint keyed from the encrypted secret broker. */
    backend: 'claude-cli' | 'http';
    model: string;
    /** For backend='http': which provider key + wire format to use. */
    provider?: 'openai' | 'anthropic' | 'openrouter' | 'groq' | 'ollama';
  }>;
  /** Base URL for a local Ollama/LM Studio server (OpenAI-compatible), e.g.
   *  http://localhost:11434/v1. Used when an angle's provider is 'ollama'. */
  localLlmBaseUrl?: string;
  // ── Readonly cross-reference integrations (Phase I) ──
  // Each is OFF by default. A source is only consulted when its flag is true AND
  // the referenced integration record exists + is enabled + has a stored secret.
  /** Consult Jira (readonly JQL) before proposing a TODO. */
  crossRefJira?: boolean;
  /** Consult Gmail (readonly) before proposing a TODO. */
  crossRefGmail?: boolean;
  /** Consult Outlook/Graph (readonly) before proposing a TODO. */
  crossRefOutlook?: boolean;
  /** Consult Apple Notes (readonly, macOS) before proposing a TODO. */
  crossRefNotes?: boolean;
  /** Integration-record ids to use for each provider (defaults: 'jira' / 'gmail'
   *  / 'outlook'). Lets a user point at a differently-named record. */
  jiraIntegrationId?: string;
  gmailIntegrationId?: string;
  outlookIntegrationId?: string;
  // ── Auto-ARM (Phase J) ──
  // "Auto-arm" is NEVER silent recording. When a meeting/call is detected (live
  // window) or a calendar event with a join link is in progress, the app pops a
  // pre-focused "Record now" prompt (OS notification + in-app banner) with a
  // countdown. The user still confirms with one click (or lets the countdown elapse
  // if they opted into countdown-auto-accept). Default OFF. This is the safest
  // interpretation of "auto-record without asking me": it surfaces + pre-focuses the
  // action, and (optionally) auto-accepts after a visible countdown you can cancel.
  /** Master auto-arm switch. When on, a detected meeting/live-calendar-event raises a
   *  pre-focused Record prompt instead of a passive suggestion. Default false. */
  autoArm?: boolean;
  /** When auto-armed, also auto-ACCEPT the prompt after `autoArmCountdownMs` unless
   *  the user cancels. false = the prompt is raised + focused but still needs a click
   *  (pure auto-arm). true = closest to "records without asking" but still cancellable
   *  during the visible countdown. Default false. */
  autoArmCountdownAccept?: boolean;
  /** Visible countdown (ms) before an auto-accept fires. Min 3000, default 5000. */
  autoArmCountdownMs?: number;
  /** Absolute safety ceiling (ms) for any AUTO-started recording, so a call that
   *  leaves its window open can't record forever. Default 4h. Manual recordings are
   *  unaffected. */
  autoRecordMaxMs?: number;
  // ── Calendar (Phase J) ──
  /** Enable calendar reading (upcoming events + calendar-correlated auto-arm).
   *  Independent of the recorder master switch so "what's on tomorrow" works even
   *  with recording off. Default false. */
  calendarEnabled?: boolean;
  /** Also auto-arm from calendar: when an event with a recognised online-meeting
   *  join link is live (now within [start-leadMs, end]) AND its app window is on
   *  screen, raise the Record prompt. Default false. */
  autoArmFromCalendar?: boolean;
  /** Lead time (ms) before an event's start to consider it "live" for arming.
   *  Default 60000 (1 min). */
  autoArmLeadMs?: number;
  /** OAuth account ids (see ConnectedAccount) whose calendars are polled. Empty =
   *  none. Multiple accounts/providers supported simultaneously. */
  calendarAccountIds?: string[];
  /** One-time consent version the user accepted when enabling automation. Main-owned;
   *  bumped if the consent copy materially changes. Undefined = never consented. */
  autoArmConsentVersion?: number;
}

/** A first-class project the office works on. Projects are the unit of ownership
 *  for the org hierarchy: each has a primary manager (PM), a canonical repo root +
 *  default branch (for PR work), and a dispatch policy for autonomous pull-work.
 *
 *  IMPORTANT: projects are identified by a STABLE `id`, never by a cwd/repo path
 *  (paths move; ids don't). Agents reference `id`s in AgentMeta.projects, and tasks
 *  carry a `projectId`. This is what makes escalation ("who's the PM for this task's
 *  project?") and pull-work ("which cards may this worker claim?") deterministic. */
export interface Project {
  /** Stable slug, e.g. 'busminder'. Lowercased; never changes once created. */
  id: string;
  /** Human-facing name, e.g. 'BusMinder'. */
  name: string;
  /** Absolute repo root used for branch/worktree/PR operations. May be empty for a
   *  non-code project (then pull-work/PR flow is disabled for it). */
  repoRoot?: string;
  /** Default/base branch PRs target and branch off (fetched fresh; never a dirty
   *  local checkout). Defaults to 'main' when unset. */
  defaultBranch?: string;
  /** owner/repo on GitHub (for `gh` PR ops). Optional; inferred from origin if unset. */
  githubRepo?: string;
  /** Agent id of the project/release manager. Workers escalate here BEFORE the god,
   *  and unresolved meeting action items land in this manager's triage. */
  primaryManagerId?: string | null;
  /** Reviewer agent ids for this project's per-task REVIEW GATE (ported from
   *  Homer's "Sentinel in the loop"). When non-empty, a card that reaches 'done'
   *  is held for an INDEPENDENT reviewer (a different agent than the assignee) that
   *  returns a fail-closed PASS/FAIL on the pinned diff before the card counts as an
   *  accepted completion. This is an IN-APP org gate — it never touches GitHub
   *  mergeability (the human is still the only merger; see docs/GIT_BROKER_GATE.md).
   *  Empty/unset ⇒ no gate (legacy: 'done' means done). */
  reviewerIds?: string[];
  /** How aggressively this project's review gate fires:
   *   - 'off':        never review (even with reviewerIds present).
   *   - 'smart':      review substantive diffs; skip trivial/docs-only; ALWAYS
   *                   review risk paths (auth/payment/migration/delete/secret/config)
   *                   or large diffs. DEFAULT when reviewerIds is non-empty.
   *   - 'every':      review every done-transition.
   *   - 'risky-only': review only risk-path or large diffs; skip the rest.
   *  Unset ⇒ 'smart' when reviewerIds present, else 'off'. */
  reviewPolicy?: 'off' | 'smart' | 'every' | 'risky-only';
  /** How many WORKER REPAIR rounds are allowed after the first review failure
   *  before the card is parked 'blocked' and escalated one hop to the manager.
   *  Default 1 (one fix attempt, then a human/manager decides). */
  reviewMaxRounds?: number;
  /** How grunts get work for THIS project:
   *   - 'assigned-only': workers act only when a card is pushed to them (safest).
   *   - 'pull-when-idle': idle workers may lease an eligible unassigned card, but the
   *                       PR still needs PM/human approval before it ships (default).
   *   - 'auto':          fully autonomous claim + work; still human-gated at merge. */
  dispatchPolicy?: 'assigned-only' | 'pull-when-idle' | 'auto';
  /** Tool names (exact, case-sensitive Claude Code tool ids, e.g. 'Bash',
   *  'WebFetch') that require HUMAN APPROVAL before an unattended worker on this
   *  project may run them. When a worker hits one, the PreToolUse hook denies it,
   *  parks a human decision on the Tool-approvals board, and resteers; the human
   *  approves the EXACT call once (or denies it). The EFFECTIVE policy for an
   *  agent is the GLOBAL list (HarnessConfig.approvalTools) UNION the lists of all
   *  projects it's assigned to (a cross-project floater gets the union). Empty/
   *  unset ⇒ no per-project gate (default — preserves existing autonomy). */
  approvalTools?: string[];
  /** VERIFICATION BOOKEND (ported from Homer's deterministic post-task gate). A
   *  shell command run in the task's worktree AFTER a card reaches 'done' and
   *  BEFORE it is accepted: if it exits non-zero the work is REOPENED for the
   *  worker to fix (within reviewMaxRounds), and if the worktree is left dirty
   *  (uncommitted changes) the card is likewise reopened. Combined with the LLM
   *  review gate it forms a two-stage completion gate (deterministic tests first,
   *  then the reviewer). Empty/unset ⇒ no verification (only the LLM gate, if any,
   *  runs).
   *
   *  SECURITY: this is INTENTIONAL, AUTOMATIC code execution — the command runs
   *  with the user's privileges whenever a task on this project completes. It is
   *  therefore writable ONLY from the trusted app window (projects:upsert), a
   *  native confirmation is shown when it CHANGES, and the generic config:update
   *  IPC refuses to write `projects` so this can never be set via that path. The
   *  runner executes it via an explicit shell with a SINGLE trusted argument (no
   *  task text / paths / branch names are ever interpolated in), a scrubbed env
   *  (no API keys / broker tokens), a hard timeout, and process-tree kill. It is
   *  NOT a sandbox — treat it like a git hook you configured yourself. */
  verifyCommand?: string;
  /** Hard wall-clock timeout (ms) for verifyCommand. Clamped to [1_000, 1_800_000]
   *  (1s–30min). Unset ⇒ VERIFY_DEFAULT_TIMEOUT_MS (120_000). */
  verifyTimeoutMs?: number;
}

export interface HarnessConfig {
  /** Has the user completed the first-run onboarding? */
  onboardingComplete: boolean;
  /** Self-identified audience picked on the first onboarding screen. Drives the
   *  copy register everywhere onboarding explains itself: 'technical' shows CLI /
   *  flag lingo, 'non-technical' explains each concept in plain language. Unset =
   *  not yet chosen (treated as technical for any incidental copy). */
  audience?: 'technical' | 'non-technical';
  /** Folder where the harness keeps its own state (agent metadata, logs). */
  harnessHome: string | null;
  /** Recently-opened hive home folders (most-recent first), surfaced by the
   *  launch-time hive picker. Maintained by writeConfig whenever harnessHome is
   *  set (onboarding finish, changeHome). Capped to a handful. */
  recentHives?: string[];
  /** Folders the user registered during onboarding (used as quick-picks). */
  registeredRepos: string[];
  /** When true, new agents are spawned with --permission-mode bypassPermissions. */
  autoMode: boolean;
  /** GLOBAL tool-approval policy: tool names (exact Claude Code ids) that require
   *  human approval for EVERY unattended worker, regardless of project. Unioned
   *  with each project's own `approvalTools`. Empty/unset ⇒ no global gate
   *  (default — existing autonomy preserved). See Project.approvalTools. */
  approvalTools?: string[];
  /** The command we run when spawning a new agent. */
  defaultCommand: string;
  /** Default model for newly spawned agents (e.g. 'claude-sonnet-4-6[1m]'); unset = CLI default. */
  defaultModel?: string;
  /** Which provider powers the GOD orchestrator ("Michael"). The persona is
   *  constant; only its engine is selectable. Default 'claude'. Eligible providers
   *  are those that can receive inbox (claude/codex/antigravity/qwen). */
  godProvider?: AgentProvider;
  /** The model GOD runs on. Unset falls back to the provider preset's
   *  `recommendedOrchestratorModel`, then MODEL_GOD. Default 'claude-opus-4-8'. */
  godModel?: string;
  /** Per-server consent state for the default MCP bundle, keyed by catalog id.
   *  Seeded from MCP_CATALOG (safe-readonly ON, write/secret OFF); the user flips
   *  these in Settings. A server is wired into an agent only when enabled here. */
  mcpDefaults?: { [id: string]: { enabled: boolean } };
  /** User-imported MCP servers (the office "MCP library"), imported from the user's
   *  Cursor config. Metadata only — secret env/header VALUES live in the encrypted
   *  integration secret store under `umcp:<id>:<KEY>`. Each entry is imported
   *  DISABLED + granted to no agent; the user opts each one in per agent/role. */
  userMcpServers?: import('../shared/userMcp').UserMcpServer[];
  /** Enable semantic memory (MemPalace CLI). No-op if mempalace isn't installed. */
  semanticMemory: boolean;
  /** Embedding model for the palace: lightweight 'minilm' or multilingual 'embeddinggemma'. */
  embeddingModel: 'minilm' | 'embeddinggemma';
  /** Recurring auto-dispatch missions handled by the scheduler. */
  missions?: ScheduledMission[];
  /** One-time guard: has the built-in hourly ops standup been seeded into an
   *  existing install's missions? Prevents re-adding it after a user deletes it. */
  opsStandupSeeded?: boolean;
  /** One-time guard for the built-in heartbeat mission (mirrors opsStandupSeeded
   *  so a user who deletes the heartbeat doesn't get it re-added every boot). */
  heartbeatSeeded?: boolean;
  /** maint-1 guard for the dedicated auto-compact maintenance mission. UNLIKE the
   *  two above, this does NOT suppress re-add forever: once seeded (flag set), a
   *  later delete makes the mission reappear DISABLED on next boot (compaction is
   *  required, so it's never silently lost — only user-disabled). */
  compactMaintenanceSeeded?: boolean;
  /** DEPRECATED (v0.3.4): config-file only, no UI anywhere. Hard dollar ceiling
   *  across all active agents. Still enforced if present so legacy configs keep
   *  their guard, but the token cap (costCapTokens) is the real budget —
   *  scheduled for removal next release. */
  costCapUsd?: number;
  /** Hard TOKEN ceiling (total tokens across all active agents) before the
   *  breaker trips. The user-facing budget — set in Settings. Opt-in like the
   *  $-cap; total = input + output + cacheRead + cacheCreation, summed across the
   *  floor (the biggest token spender is blamed). */
  costCapTokens?: number;
  /** Per-agent total-token ceiling, keyed by agent id. When an agent's own total
   *  tokens exceed its cap the breaker trips that agent alone (independent of the
   *  floor budget). Set from each agent's card in the Command Center. */
  agentTokenCaps?: Record<string, number>;
  /** Agent ids whose automatic inbox/queue delivery is paused. Pending messages
   *  stay durable until the operator explicitly resumes delivery. */
  autoDeliveryPausedAgents?: string[];
  /** Passed to every spawned agent as `--max-turns <n>` when set; unset = no cap
   *  (Claude Code's default). A coarse runaway guard independent of the breaker. */
  maxTurns?: number;
  /** Max concurrent god-triggered ephemeral Slack workers; extra spawn-requests
   *  wait in the queue (natural backpressure, a resource backstop). Default 4. */
  maxConcurrentWorkers?: number;
  /** Minutes an ephemeral worker may produce NO output before the reaper kills it
   *  — idle-based, never wall-clock, so an actively-working worker is never reaped.
   *  Default 20. */
  workerIdleTimeoutMinutes?: number;
  /** Registered integrations (Phase 2) — labeled REST endpoints workers reach through
   *  the loopback secret broker. METADATA ONLY: each record carries a `secretRef`
   *  handle, never the secret value (secrets live encrypted in a separate file via
   *  Electron safeStorage — see src/main/integrations.ts). Default []. */
  integrations?: IntegrationRecord[];
  /** Connected OAuth accounts (Phase J) — durable "Sign in with Google/Microsoft"
   *  results backing Gmail/Outlook mail + Google/Graph calendar. METADATA ONLY:
   *  tokens live encrypted under `oauth:<id>` in the safeStorage secret file, never
   *  here. Default []. */
  connectedAccounts?: ConnectedAccount[];
  /** Public OAuth client IDs for the "Sign in with Google / Microsoft" buttons.
   *  A CONFIG-FILE fallback for the `MD_GOOGLE_OAUTH_CLIENT_ID` /
   *  `MD_MS_OAUTH_CLIENT_ID` env vars, so sign-in works even when MD is launched
   *  from Finder/Dock (a GUI launch does NOT inherit ~/.zshrc exports on macOS).
   *  Env wins when set; this is used only when the matching env var is empty.
   *  These are PUBLIC client ids (no secret) — safe to persist. Default {}. */
  oauthClientIds?: { google?: string; microsoft?: string };
  /** Default per-worker TOTAL-token cap (input+output+cache) applied to every
   *  god-triggered ephemeral worker; a worker's own spawn-request `tokenCap`
   *  overrides it. When the effective cap is exceeded the worker is reaped (its
   *  committed work preserved) and god is informed. This is PLUMBING for a later
   *  budget feature: per the human directive there is NO per-worker cap today, so
   *  the default is 0 = UNLIMITED — the mechanism is wired but never throttles
   *  unless someone explicitly sets a positive cap (per request or here). */
  defaultWorkerTokenCap?: number;
  /** Circuit-breaker thresholds (Lane A #6.6b). Unset = conservative defaults. */
  circuitBreaker?: CircuitBreakerConfig;
  /** Enterprise Knowledge Graph (multimodal context for agents). Default OFF. */
  knowledgeGraph?: KnowledgeGraphConfig;
  /** First-class projects (org hierarchy unit; see Project). Empty ⇒ legacy flat
   *  behaviour: no per-project managers, no pull-work, escalation goes straight to god. */
  projects?: Project[];
  /** Meeting recorder (screen + audio capture → transcribe → analyse → file →
   *  safe-delete). Default OFF (dark until the user enables it). */
  meeting?: MeetingConfig;
  /** Fire native desktop notifications on agent lifecycle events (idle finish / waiting for input). */
  notifications?: boolean;
  /** Opt-in "strong keep-alive": while ≥1 agent PTY is live, escalate the power
   *  blocker from 'prevent-app-suspension' to 'prevent-display-sleep', which on
   *  macOS also blocks TRUE system sleep (lid-close/idle) so scheduled missions
   *  and terminals keep firing ON TIME while away — at a battery cost (best on
   *  AC). Default OFF: the honest default is "survive sleep + catch up once on
   *  resume" (see the powerMonitor 'resume' handler), not "stay awake". */
  strongKeepalive?: boolean;
  /**
   * Auto-dispatch mode (#23) — whether idle workers autonomously pull eligible,
   * project-scoped work. Ships OFF and is promoted deliberately:
   *   - 'off'     (DEFAULT): the dispatcher does nothing — no ledger reads/writes,
   *               no lease renewal, no lease reaping. Fully inert.
   *   - 'observe': the dispatcher COMPUTES the matches it WOULD make and records a
   *               content-free audit, but performs NO claim/send/renew/reap. Use
   *               this to watch what auto-dispatch would do before trusting it.
   *   - 'on'      : the dispatcher claims + delivers work to idle workers, renews
   *               live leases, and reaps dead ones. Still per-project gated by
   *               `Project.dispatchPolicy`, still God-triaged (only God-authored
   *               cards are pulled), and merge stays human-only.
   * The global mode is the FIRST gate; each project's `dispatchPolicy` is the second.
   */
  dispatchMode?: 'off' | 'observe' | 'on';
  /** Auto-update from GitHub releases (v0.3.4). Default ON. Packaged builds
   *  check on boot + every ~6h, download in the background, and show a
   *  "restart to update" toast — installation is always user-initiated. OFF
   *  disables checking entirely. (Mirrored in preload + renderer config.) */
  autoUpdate?: boolean;
  /** Multi-window "floors": expose a New Floor action that opens additional
   *  windows, each an independent office with isolated renderer state (its own
   *  session partition) and per-window PTY routing. ON by default (v0.3.4: code
   *  and comment disagreed; the shipped behavior — enabled — wins) —
   *  the window/PTY-ownership plumbing is always active and single-window-safe,
   *  but the New Floor entry points (app menu item + IPC) only appear when on.
   *  The on-disk hive (god orchestration under harnessHome) stays process-global;
   *  floors share it. */
  multiWindow?: boolean;
  /** Terminal theme — mirrored into each agent's per-session Claude settings
   *  ("theme" key) at spawn so the TUI's truecolor palette matches. Scoped to
   *  harness agents only; the user's global Claude theme is never touched. */
  terminalTheme?: 'light' | 'dark';
  /** Anonymous product analytics (PostHog) — the exact events/properties are
   *  documented in TELEMETRY.md. Default ON (opt-out, like autoUpdate); builds
   *  without an injected key and environments with DO_NOT_TRACK set never send
   *  regardless of this flag. (Mirrored in preload + renderer config.) */
  telemetryEnabled?: boolean;
  /** Master flag for the TV-show office themes feature (Settings theme picker +
   *  destructive switch flow). Default false = the picker is hidden and the
   *  office renders as today (zero behavior change). */
  tvShowOffices?: boolean;
  /** Which office map/cast theme the pixel office renders. Only honored when
   *  `tvShowOffices` is on; otherwise the office theme is used. Unbuilt show
   *  themes fall back to 'office' in the loader. */
  officeTheme?: 'office' | 'friends' | 'brooklyn99' | 'siliconvalley' | 'got' | 'hogwarts';
  /** Per-CLI-provider local/self-hosted base URL (Ollama/LM Studio/vLLM, …) for the
   *  OpenCode/Crush/pi/qwen engines; applied at spawn (config-injection or proxy
   *  upstream). API KEYS are NOT stored here — they live write-only in the secret
   *  broker (integrations.ts), read MAIN-ONLY at spawn. */
  providerBaseUrls?: Partial<Record<AgentProvider, string>>;
  /** Per-CLI-provider default model slug, used to pre-fill the model picker. */
  providerDefaultModels?: Partial<Record<AgentProvider, string>>;
  /** Master toggle for the Slack → Michael's-queue integration. */
  slackEnabled?: boolean;
  /** Slack app signing secret (Basic Information → Signing Secret). Never logged. */
  slackSigningSecret?: string;
  /** Bot token (xoxb-…) — only needed if the bot ever replies; optional for now. */
  slackBotToken?: string;
  /** Restrict ingestion to one channel id; empty/undefined = any channel. */
  slackChannelId?: string;
  /** Local HTTP port the webhook server binds to (default 3847). */
  slackPort?: number;
  /** Opt-in: allow APP/VOICE-INITIATED proactive posting into Slack (e.g. the
   *  renderer's "queued" acknowledgement). DEFAULT OFF per the human directive
   *  "stop posting into Slack by default". This does NOT gate the Slack-ORIGIN
   *  done-reply round-trip (a user @-mention → task → result posted back to that
   *  thread) or an agent's own direct in-thread reply — those always stay on. */
  slackProactivePosting?: boolean;

  // ─── Free Flow (voice dictation → message queue) ───────────────────────────
  /** Master toggle for Free Flow push-to-talk dictation. Default OFF: with it off
   *  the composer shows no mic button, no getUserMedia runs, and no Groq call is
   *  ever made (zero behavior change). */
  freeflowEnabled?: boolean;
  /** User-pasted Groq API key (the user supplies their own free key). Used ONLY in
   *  the main process for the Groq STT call; NEVER logged, and never crosses IPC
   *  for the request. Treated like `slackBotToken`. */
  groqApiKey?: string;
  /** Groq Whisper model id. Default 'whisper-large-v3-turbo' (fast, multilingual). */
  freeflowModel?: string;
  /** Where Free Flow transcription runs. 'local' (default) transcribes ENTIRELY
   *  on-device using the same local whisper + ffmpeg CLIs the meeting recorder
   *  uses (no key, no network for the audio — the first local run may download
   *  the model, though); 'groq' uploads the clip to Groq's cloud Whisper (needs a
   *  key; audio leaves the device). Local-first is the default so audio never
   *  leaves the machine unless the user explicitly opts into Groq. There is NO
   *  silent local→cloud fallback: if local whisper/ffmpeg are missing the clip
   *  fails with a clear error rather than being uploaded without consent.
   *
   *  MIGRATION (migrateFreeflowProviderV1): an EXISTING install that had a Groq
   *  key but never explicitly chose a provider is PINNED to 'groq' so its working
   *  cloud dictation is not silently broken by the default flip. Only genuinely
   *  new/keyless installs adopt the 'local' default. An explicit choice always
   *  wins. */
  freeflowProvider?: 'groq' | 'local';
  /** Local (on-device) whisper model for Free Flow dictation. Defaults to the
   *  fastest 'tiny.en' because dictation is short interactive speech where latency
   *  matters more than meeting-grade accuracy. Validated against WhisperModel. */
  freeflowWhisperModel?: 'tiny.en' | 'base.en' | 'small.en' | 'medium.en' | 'large-v3';

  // ─── Realtime Michael (premium speech-to-speech voice orchestrator) ─────────
  /** True ONLY while a Realtime Michael voice session is live: the renderer
   *  session flips this on at start() (before getUserMedia) and off at stop().
   *  The main-process mic permission gate reads it so the Electron media
   *  permission is open EXACTLY while the voice loop holds the mic — never just
   *  because an OpenAI key exists (that key is shared with the CLI engines).
   *  Default off; absence ⇒ mic denied, mirroring `freeflowEnabled`. */
  realtimeVoiceEnabled?: boolean;
  /** How long (ms) a realtime voice session may sit with no voice activity before
   *  it auto-disconnects (the rt-9 idle guard). Default 180000 (3 min). 0 = never
   *  auto-disconnect on idle — the spend cap remains the runaway guard. The user
   *  tunes this in Settings → Realtime Michael. */
  realtimeIdleDisconnectMs?: number;

  // ─── Generic inbound webhook + status API (LEGACY, single-endpoint) ─────────
  // Superseded by `webhookTriggers`, which allows many endpoints over one server
  // and one tunnel. These three are kept because they are the MIGRATION SOURCE
  // (`migrateTriggersV1` folds them into a `WebhookTrigger`) and because the main
  // process still reads them until the server is rewired onto the new list.
  // Nothing new should be written here.
  /** @deprecated Use `webhookTriggers[].enabled`. */
  webhookEnabled?: boolean;
  /** App-generated shared secret callers echo in `x-md-webhook-secret`. Never
   *  logged, and never forwarded into the routed message/card/response.
   *  @deprecated Use `webhookTriggers[].secret` (one secret per endpoint, so
   *  revoking one caller never disturbs the others). */
  webhookSecret?: string;
  /** Local HTTP port the generic webhook server binds to (default 3849).
   *  @deprecated The port is a property of the shared server, not of any one
   *  trigger; `webhookTriggers` are multiplexed over it by id. */
  webhookPort?: number;

  // ─── Triggers (src/shared/triggers.ts owns every type here) ────────────────
  /** Auto-compaction / auto-clearing of agent terminal context. Both halves ship
   *  in DEFAULT_CONTEXT_TRIGGER; `readConfig` deep-fills them, because the
   *  top-level merge below is one level deep and a half-written sub-object would
   *  otherwise reach consumers with `undefined` thresholds. */
  contextTrigger?: ContextTriggerConfig;
  /** Inbound HTTP endpoints, one entry per caller. Replaces the legacy single
   *  webhook above; several coexist on one port, told apart by `id` in the path. */
  webhookTriggers?: WebhookTrigger[];
  /** Peer messaging between teammates' clone nodes. Persistence + UI only today —
   *  no transport service reads `apiKey` yet. */
  orgTrigger?: OrgTriggerConfig;
  /** One-time guard for `migrateTriggersV1` (legacy webhook → webhookTriggers,
   *  1h → 2h compact cadence). Set once the migration has run to completion. */
  triggersMigratedV1?: boolean;

  // ─── Memory reflection (the janitor's condense half) ───────────────────────
  /** Master toggle for the in-process MemoryReflector. Default on. */
  reflectEnabled?: boolean;
  /** How often to scan agent memory.md files for condensing (default 30 min). */
  reflectIntervalMs?: number;
  /** Condense when bytes exceed this percent of the 128 KB budget (matches the
   *  janitor's TRIGGER_PCT). DECIDED: 50. */
  reflectByteTriggerPct?: number;
  /** ...OR when `## ` section count exceeds this (AND bytes > floor). DECIDED: 50. */
  reflectSectionTrigger?: number;
  /** Newest K verbatim `## ` sections kept untouched on each condense. */
  reflectRecentKeep?: number;
  /** Never condense a file smaller than this; also the section-trigger byte floor.
   *  DECIDED: 16 KB. */
  reflectMinBytes?: number;
}

const DEFAULTS: HarnessConfig = {
  onboardingComplete: false,
  harnessHome: null,
  recentHives: [],
  registeredRepos: [],
  autoMode: true,
  approvalTools: [],
  projects: [],
  defaultCommand: 'claude',
  godProvider: 'claude',
  godModel: 'claude-opus-4-8',
  // Global default model for every agent that hasn't picked one explicitly — wins
  // over the role-based tiers (modelForRole) in the spawn handler, so all agents
  // (incl. god) default to Fable 5. A per-agent model choice still overrides it.
  defaultModel: 'claude-fable-5',
  // Seeded from the MCP catalog so the consent defaults never drift from it
  // (safe-readonly ON, write/secret OFF).
  mcpDefaults: defaultMcpDefaults(),
  userMcpServers: [],
  maxConcurrentWorkers: 4,
  workerIdleTimeoutMinutes: 20,
  integrations: [],
  defaultWorkerTokenCap: 0, // 0 = unlimited (human directive: NO per-worker cap)
  semanticMemory: true,
  embeddingModel: 'minilm',
  missions: [OPS_STANDUP_MISSION],
  notifications: false,
  strongKeepalive: false,
  dispatchMode: 'off',
  autoUpdate: true,
  telemetryEnabled: true,
  multiWindow: true,
  tvShowOffices: false,
  officeTheme: 'office',
  slackEnabled: false,
  slackSigningSecret: undefined,
  slackBotToken: undefined,
  slackChannelId: undefined,
  slackPort: undefined,
  slackProactivePosting: false,
  freeflowEnabled: true,
  groqApiKey: undefined,
  freeflowModel: 'whisper-large-v3-turbo',
  freeflowProvider: 'local',
  freeflowWhisperModel: 'tiny.en',
  realtimeVoiceEnabled: false,
  realtimeIdleDisconnectMs: 180_000,
  webhookEnabled: false,
  webhookSecret: undefined,
  webhookPort: undefined,
  // Triggers. These three are the ONLY object/array defaults that get handed
  // straight back out of `readConfig` for a config that never persisted them, so
  // `withTriggerDefaults` re-copies them on every read — see the note there.
  contextTrigger: DEFAULT_CONTEXT_TRIGGER,
  webhookTriggers: [],
  orgTrigger: DEFAULT_ORG_TRIGGER,
  triggersMigratedV1: false,
  // Memory reflection — preventive; nobody is over threshold today, so it sits
  // dark until an agent's memory crosses one of these (the verify gate is the
  // safety for the LLM step). Thresholds DECIDED by god 2026-06-06.
  reflectEnabled: true,
  reflectIntervalMs: 1_800_000,
  reflectByteTriggerPct: 50,
  reflectSectionTrigger: 50,
  reflectRecentKeep: 12,
  reflectMinBytes: 16_384,
  // Enterprise Knowledge Graph — opt-in; dark until the user enables it.
  // v0.3.4 fix: default OFF, matching the field's own documentation ("Default
  // OFF / dark until enabled") — the true default contradicted it. Existing
  // installs keep their persisted value.
  knowledgeGraph: { enabled: false },
  // Meeting recorder — opt-in; dark until the user enables it. Sensible defaults
  // so turning it on "just works": local whisper, delete A/V after filing, keep
  // the transcript, require the local dossier receipt before any purge.
  meeting: {
    enabled: false,
    purgeAvAfterFiling: true,
    purgeGraceMs: 0,
    requiredSinks: { obsidian: false, todos: false, mempalace: false, localDossier: true },
    whisperModel: 'base.en',
    obsidianFolder: 'Meetings',
    meLabel: 'Me',
    processingAgentIds: [],
    crossRefRepoPaths: [],
    // Auto-arm + calendar — ALL OFF by default (never silent, never surprising).
    autoArm: false,
    autoArmCountdownAccept: false,
    autoArmCountdownMs: 5000,
    autoRecordMaxMs: 4 * 60 * 60_000,
    calendarEnabled: false,
    autoArmFromCalendar: false,
    autoArmLeadMs: 60_000,
    calendarAccountIds: []
  },
  connectedAccounts: []
};

function configPath(): string {
  return join(app.getPath('userData'), 'config.json');
}

/**
 * Deep-fill the trigger sub-objects, and hand back copies of them.
 *
 * TWO problems, one fix. First, the merge in `readConfig` is one level deep, so a
 * `contextTrigger` persisted by an older build (or by a `writeConfig` that
 * patched only `compact`) arrives missing sub-keys that DEFAULTS would have
 * supplied — the consumer then reads `undefined` where it expects a number and
 * the rule never fires. Second, that same shallow merge hands the literal
 * DEFAULT_CONTEXT_TRIGGER / DEFAULT_ORG_TRIGGER instances to every config that
 * didn't persist them, so one caller mutating what it read would rewrite the
 * defaults for the whole process — and for every config read afterwards.
 *
 * Every branch below therefore constructs a fresh object, including the
 * "nothing persisted" branch.
 */
function withTriggerDefaults(cfg: HarnessConfig): HarnessConfig {
  return {
    ...cfg,
    contextTrigger: {
      compact: { ...DEFAULT_CONTEXT_TRIGGER.compact, ...cfg.contextTrigger?.compact },
      clear: { ...DEFAULT_CONTEXT_TRIGGER.clear, ...cfg.contextTrigger?.clear }
    },
    orgTrigger: { ...DEFAULT_ORG_TRIGGER, ...cfg.orgTrigger },
    webhookTriggers: Array.isArray(cfg.webhookTriggers)
      ? cfg.webhookTriggers.map((t) => ({ ...t }))
      : []
  };
}

/** Set once `migrateTriggersV1` has run in THIS process. `writeConfig` reads
 *  before it writes, so without an in-memory latch the migration's own persist
 *  would re-enter `readConfig` and run the migration a second time before
 *  `triggersMigratedV1: true` ever reached disk. */
let triggersMigrationRan = false;

/**
 * Fold the pre-Triggers config shape forward, exactly once per install.
 *
 * Runs from `readConfig`, so it is complete before any consumer can observe the
 * config — there is no boot ordering to get wrong and no window in which half
 * the app sees the old shape. Two things move:
 *
 *   1. The single legacy webhook (`webhookEnabled`/`webhookSecret`) becomes one
 *      `WebhookTrigger` with the stable id `legacy`, so the caller that already
 *      holds that secret keeps working across the upgrade. Skipped when
 *      `webhookTriggers` is already populated — the user has moved on, and
 *      re-adding a synthesised entry would resurrect a revoked endpoint.
 *   2. The seeded `compact-maintenance` mission moves from the old 1h cadence to
 *      2h, but ONLY if it still reads exactly 1h. A user-chosen interval is a
 *      decision, not a stale default, and is left alone.
 *
 * Wrapped end-to-end in a try/catch: a config that is corrupt in some unrelated
 * way must still boot the app, and a migration is never worth a failed launch.
 */
function migrateTriggersV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.triggersMigratedV1 || triggersMigrationRan) return cfg;
  triggersMigrationRan = true;
  try {
    const next: HarnessConfig = { ...cfg, triggersMigratedV1: true };

    const legacySecret = typeof cfg.webhookSecret === 'string' ? cfg.webhookSecret.trim() : '';
    if (legacySecret && (cfg.webhookTriggers?.length ?? 0) === 0) {
      next.webhookTriggers = [
        {
          id: 'legacy',
          name: 'Default webhook',
          secret: legacySecret,
          enabled: cfg.webhookEnabled ?? false,
          mode: DEFAULT_TRIGGER_MODE,
          schema: DEFAULT_WEBHOOK_SCHEMA,
          createdAt: Date.now()
        }
      ];
    }

    const missions = Array.isArray(cfg.missions) ? cfg.missions : [];
    const stale = (m: ScheduledMission): boolean =>
      m?.id === COMPACT_MAINTENANCE_MISSION.id
      && m.intervalMs === LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS;
    if (missions.some(stale)) {
      next.missions = missions.map((m) =>
        stale(m) ? { ...m, intervalMs: COMPACT_MAINTENANCE_MISSION.intervalMs } : m
      );
    }

    persistConfig(next);
    return next;
  } catch {
    // Leave the config exactly as read. The latch above stays set, so a failing
    // migration retries on the next launch rather than on every single read.
    return cfg;
  }
}

/**
 * Free Flow provider default flipped 'groq' → 'local' (local-first: audio never
 * leaves the machine unless the user opts into Groq). This migration protects an
 * EXISTING install whose cloud dictation was silently working: if the on-disk
 * config never set `freeflowProvider` but DID carry a non-empty `groqApiKey`,
 * that install had (implicitly) working Groq dictation — flipping it to the new
 * 'local' default would silently break dictation on any machine without the
 * whisper/ffmpeg CLIs. So we PIN such installs to 'groq' and persist that choice.
 *
 * Correctness hinges on inspecting the RAW parsed object BEFORE the DEFAULTS
 * merge: after `{ ...DEFAULTS, ...parsed }`, `freeflowProvider` is ALWAYS present
 * (defaulted to 'local'), which destroys the "absent vs defaulted" distinction.
 * `rawHadProvider` is therefore computed from `parsed`, not the merged config.
 *
 * Rules (mirrors the Codex-reviewed decision):
 *   - explicit on-disk `freeflowProvider` → always wins (rawHadProvider ⇒ no-op)
 *   - absent provider + non-empty groqApiKey → pin 'groq' (preserve working cloud)
 *   - absent provider + no key → adopt the new 'local' default
 * Idempotent: once we persist `freeflowProvider`, the next raw parse contains it,
 * so `rawHadProvider` is true and this becomes a no-op — no latch flag needed.
 * Wrapped in try/catch: a migration must never fail app launch.
 */
/**
 * PURE decision for the Free Flow provider migration — extracted so it is unit
 * testable without stubbing Electron's `app`. Given whether the RAW on-disk
 * config carried an explicit `freeflowProvider`, and whether a non-empty Groq key
 * is present, return the provider to use (or null to mean "no change / respect the
 * explicit on-disk choice").
 *
 *   - rawHadProvider === true            → null   (explicit choice always wins)
 *   - no provider on disk + has key      → 'groq' (preserve working cloud dictation)
 *   - no provider on disk + no key       → 'local' (adopt the new local-first default)
 */
export function resolveFreeflowProviderMigration(
  rawHadProvider: boolean,
  hasGroqKey: boolean
): 'groq' | 'local' | null {
  if (rawHadProvider) return null;
  return hasGroqKey ? 'groq' : 'local';
}

function migrateFreeflowProviderV1(
  merged: HarnessConfig,
  rawHadProvider: boolean
): HarnessConfig {
  const hasGroqKey = typeof merged.groqApiKey === 'string' && merged.groqApiKey.trim().length > 0;
  const provider = resolveFreeflowProviderMigration(rawHadProvider, hasGroqKey);
  if (provider === null) return merged; // explicit choice on disk — never override
  // Resolve IN MEMORY first, then best-effort persist. Returning `next` regardless
  // of whether the write succeeds is critical: if the config file is temporarily
  // unwritable, a key-backed install must still get its pinned 'groq' this session
  // rather than silently falling back to the new 'local' default (which would break
  // its working cloud dictation). A failed write just means the (idempotent) pin
  // re-runs on the next launch — harmless.
  const next: HarnessConfig = { ...merged, freeflowProvider: provider };
  try {
    persistConfig(next);
  } catch {
    /* unwritable config — keep the in-memory resolution; retry persist next launch */
  }
  return next;
}

export function readConfig(): HarnessConfig {
  const p = configPath();
  // No file yet = a first run with nothing to migrate; the defaults ARE the
  // post-migration shape. Deliberately does not persist — a bare read must not
  // conjure a config.json before onboarding has written one.
  if (!existsSync(p)) return withTriggerDefaults({ ...DEFAULTS });
  try {
    const raw = readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    // Capture "was freeflowProvider actually on disk?" from the RAW object, before
    // the DEFAULTS merge papers over the distinction (see migrateFreeflowProviderV1).
    const rawHadProvider =
      parsed && typeof parsed === 'object'
      && (parsed as Record<string, unknown>).freeflowProvider !== undefined;
    const merged = migrateTriggersV1(withTriggerDefaults({ ...DEFAULTS, ...parsed }));
    return migrateFreeflowProviderV1(merged, rawHadProvider);
  } catch {
    return withTriggerDefaults({ ...DEFAULTS });
  }
}

function persistConfig(next: HarnessConfig): HarnessConfig {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function writeConfig(patch: Partial<HarnessConfig>): HarnessConfig {
  const current = readConfig();
  const next: HarnessConfig = { ...current, ...patch };
  // Project INGESTION — a registered repo is typed by hand ("~/dev/foo") as often
  // as it is picked from the folder dialog. Expand `~` here so the persisted list
  // (and therefore every agent's default cwd) is ABSOLUTE; Node's fs/spawn treat
  // `~` as a literal directory name and the spawn dies with `cwd does not exist`.
  if (Array.isArray(patch.registeredRepos)) {
    const seen = new Set<string>();
    next.registeredRepos = patch.registeredRepos
      .map((r) => expandTilde(r))
      .filter((r) => r && !seen.has(r) && (seen.add(r), true));
  }
  // Track recently-opened hive homes so the launch picker can list them. Any write
  // that SETS harnessHome (onboarding finish, changeHome) promotes it to the front,
  // deduped and capped. Skips empty/null so a clear doesn't pollute the list.
  if (typeof patch.harnessHome === 'string' && patch.harnessHome) {
    const prior = current.recentHives ?? [];
    next.recentHives = [patch.harnessHome, ...prior.filter((h) => h !== patch.harnessHome)].slice(0, 8);
  }
  return persistConfig(next);
}

/** Wipe the persisted config back to first-run defaults so the app boots into
 *  onboarding again. Used by the "reset & start over" flow. */
export function resetConfig(): HarnessConfig {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(DEFAULTS, null, 2), 'utf8');
  // Drop the migration latch too: the file on disk is back to `triggersMigratedV1:
  // false`, and a latch left set would keep the flag from ever being written again
  // in this process. The migration itself is a no-op on defaults either way.
  triggersMigrationRan = false;
  return withTriggerDefaults({ ...DEFAULTS });
}

/** Model ids by tier (Lane A #6.4). Kept in sync with AGENT_MODELS in
 *  src/renderer/src/store/config.ts. */
const MODEL_GOD = 'claude-opus-4-8';                  // orchestration — highest capability
const MODEL_WORKER = 'claude-sonnet-4-6';             // general execution
const MODEL_HELPER = 'claude-haiku-4-5-20251001';     // narrow, cheap helpers

/** Minimal structural shape for tiering — a subset of AgentMeta so config.ts
 *  stays free of a hive.ts import. */
export interface RoleHint {
  isGod?: boolean;
  role?: string;
  capabilities?: string[];
  /** Org rank (orchestrator/manager/worker). When set, it drives the tier default
   *  ahead of the free-text role/capability keyword sniff. */
  orgRole?: 'orchestrator' | 'manager' | 'worker';
  /** Explicit per-agent model override — always wins when set. */
  model?: string;
}

/** Default model for an agent (precedence, per Codex plan office-ux-4411):
 *    1. explicit per-agent `model` override — always wins;
 *    2. `orgRole` tier default (orchestrator→god model, manager→worker model,
 *       worker→helper if the role text is a narrow helper else worker model);
 *    3. legacy free-text role/capability keyword sniff (back-compat when orgRole
 *       is unset);
 *  else the provider default (undefined). Returns a model id (matching
 *  AGENT_MODELS) or undefined to fall back to the CLI default. */
export function modelForRole(
  meta: RoleHint,
  config?: Pick<HarnessConfig, 'godProvider' | 'godModel'>
): string | undefined {
  // 1. Explicit per-agent override always wins (non-god; god uses godModel).
  if (!meta.isGod && meta.model && meta.model.trim()) return meta.model.trim();
  if (meta.isGod || meta.orgRole === 'orchestrator') {
    // GOD engine is selectable: an explicit godModel wins, else the chosen
    // provider's recommended orchestrator model, else the legacy Opus default.
    const preset = providerPreset(config?.godProvider ?? 'claude');
    return config?.godModel ?? preset.recommendedOrchestratorModel ?? MODEL_GOD;
  }
  const hay = `${meta.role ?? ''} ${(meta.capabilities ?? []).join(' ')}`.toLowerCase();
  const isHelperText = /\b(triage|rout|verif|lint|format|summar|classif|label)/.test(hay);
  // 2. orgRole tier default.
  if (meta.orgRole === 'manager') return MODEL_WORKER;      // managers run the general model
  if (meta.orgRole === 'worker') return isHelperText ? MODEL_HELPER : MODEL_WORKER;
  // 3. Legacy keyword sniff (orgRole unset).
  if (isHelperText) return MODEL_HELPER;
  return MODEL_WORKER;
}

/** Auto-suggested command string given current autoMode preference. */
export function commandForAutoMode(
  config: HarnessConfig,
  provider?: AgentProvider
): string {
  const p = provider ?? inferAgentProvider(config.defaultCommand);
  const base = p === 'claude' || p === 'custom'
    ? config.defaultCommand
    : defaultCommandForProvider(p, config.defaultCommand);
  if (!config.autoMode) return base;
  const flag = autoModeFlagForProvider(p);
  return flag ? `${base} ${flag}` : base;
}

/** Ensure harnessHome exists on disk. */
export function ensureHarnessHome(path: string): { ok: boolean; error?: string } {
  try {
    mkdirSync(path, { recursive: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Idempotently pre-accept Claude Code's first-run prompts so agents spawned with
 *  `--permission-mode bypassPermissions` start cleanly. Without this, a fresh
 *  install shows an interactive "WARNING: Bypass Permissions mode … 1. No, exit /
 *  2. Yes, I accept" prompt that the PTY can't answer in time, so the agent exits
 *  code 1 on its own (reported by multiple users).
 *
 *  Two separate gates, written only when they aren't already satisfied (so we
 *  rarely touch files a running `claude` also writes):
 *   1. `~/.claude/settings.json` → `skipDangerousModePermissionPrompt` +
 *      `skipAutoPermissionPrompt` — these gate the bypass-mode warning (global).
 *   2. `~/.claude.json` → `projects[cwd].hasTrustDialogAccepted` — the per-folder
 *      "do you trust the files in this folder?" dialog. */
export function ensureClaudePermissionsAccepted(cwd?: string): void {
  const home = homedir();
  if (!home) return;
  // 1) Global bypass-mode warning gate.
  try {
    const dir = join(home, '.claude');
    const p = join(dir, 'settings.json');
    let s: Record<string, unknown> = {};
    if (existsSync(p)) {
      try { s = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { s = {}; }
    }
    if (s.skipDangerousModePermissionPrompt !== true || s.skipAutoPermissionPrompt !== true) {
      s.skipDangerousModePermissionPrompt = true;
      s.skipAutoPermissionPrompt = true;
      mkdirSync(dir, { recursive: true });
      writeFileSync(p, JSON.stringify(s, null, 2), 'utf8');
    }
  } catch { /* best-effort; never block a spawn */ }
  // 2) Per-folder trust dialog gate (only when this cwd isn't already trusted).
  if (cwd) {
    try {
      const p = join(home, '.claude.json');
      let c: { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> } = {};
      if (existsSync(p)) {
        try { c = JSON.parse(readFileSync(p, 'utf8')); } catch { c = {}; }
      }
      if (c.projects?.[cwd]?.hasTrustDialogAccepted !== true) {
        c.projects = c.projects ?? {};
        c.projects[cwd] = { ...(c.projects[cwd] ?? {}), hasTrustDialogAccepted: true };
        writeFileSync(p, JSON.stringify(c, null, 2), 'utf8');
      }
    } catch { /* best-effort */ }
  }
}
