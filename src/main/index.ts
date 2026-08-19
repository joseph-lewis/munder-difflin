import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, powerSaveBlocker, screen, shell, Notification, systemPreferences } from 'electron';
import { spawn, spawnSync } from 'node:child_process';
import {
  rmSync, existsSync, readFileSync, readdirSync, statSync, cpSync, writeFileSync,
  unlinkSync, mkdirSync, renameSync, createWriteStream, copyFileSync, lstatSync,
  readlinkSync, symlinkSync, appendFileSync
} from 'node:fs';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { join, resolve, sep, basename, dirname } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { PtyManager, type SpawnOptions, getLastCredSuppressed } from './pty';
import { hardKillTree } from './procKill';
import { applyAgentCredGuard } from './agentEnvGuard';
import { GitContextRegistry, agentBranchName } from './gitContext';
import { GitBroker } from './gitBroker';
import { TaskBroker } from './taskBroker';
import { MailBroker, type MailAccountLite } from './mailBroker';
import { resolveCommand as resolveCliCommand, userShellPath } from './shellEnv';
import { initAutoUpdater } from './updater';
import { RealtimeFloorWatcher } from './realtimeFloorWatcher';
import {
  readConfig, writeConfig, resetConfig, ensureHarnessHome, ensureClaudePermissionsAccepted,
  modelForRole, OPS_STANDUP_MISSION, HEARTBEAT_MISSION, COMPACT_MAINTENANCE_MISSION, type HarnessConfig, type ScheduledMission
} from './config';
import { listDir, readFileText, writeFileText, statAbs, expandTilde } from './fs';
import {
  getBranch, getStatus, getLog, getBranches, getAheadBehind, isRepo, getDiff, mainRepoRoot,
  addWorktree, removeWorktree, worktreeHasUnintegratedWork, worktreeIsGcSafe,
  getLogGraph, getCommitFiles, getFileAtRev, compareRefs, listWorktrees, checkoutRef
} from './git';
import { HiveManager, isAcceptedDone, type AgentMeta, type HiveMessage, type HiveTask } from './hive';
import { HookServer } from './hooks';
import { CircuitBreaker, type BreakerInput, type RepoProgress } from './breaker';
import { ProgressTracker, toolAttemptsRepoMutation } from './progressFingerprint';
import type { UsageProvider } from './usage';
import { MemoryManager } from './memory';
import { KnowledgeManager } from './knowledge';
import { MeetingManager } from './meeting';
import type { MeetingSettings } from './meeting/types';
import { analyzeMeeting, ALL_ANGLES, type AngleAssignment } from './meeting/analyze';
import { crossReference, codebaseSource, mempalaceSource } from './meeting/crossref';
import { jiraSource, type JiraRecordLite } from './meeting/jira';
import { gmailSource, outlookSource, gmailOAuthSource, outlookOAuthSource, gmailSearch, outlookSearch, oauthDepsFor, type EmailRecordLite } from './meeting/email';
import { appleNotesSource } from './meeting/appleNotes';
import { fileMemoryAngles } from './meeting/memory';
import { resolveOwner, resolveMeetingProject, type ResolvableAgent, type ResolvableProject } from './meeting/resolve';
import * as oauthAccounts from './meeting/oauthAccounts';
import { CalendarPoller } from './meeting/calendarPoller';
import { AutoArmController, type ArmPrompt } from './meeting/autoArm';
import { meetingConfidence } from './meeting/meetingConfidence';
import type { OAuthProviderId } from '../shared/integrations';
import { providerConfigured } from './meeting/oauthProviders';
import { MemoryReflector, type ReflectSettings } from './reflect';
import { PersistStore } from './db';
import { readAgentUsage, readContextTokens, seedSessionTranscript, resolveSessionCwd } from './transcript';
import { listCIRuns } from './github';
import { SlackWebhookServer, SlackReplyServer, postSlackReply, type SlackEventFile } from './slack';
import {
  WebhookServer,
  type WebhookDispatch, type WebhookEndpointRef, type WebhookInbound, type WebhookTaskStatus
} from './webhook';
import {
  classifyInboundKind, isAutoAllowed,
  DEFAULT_CONTEXT_TRIGGER, DEFAULT_ORG_TRIGGER, DEFAULT_TRIGGER_MODE, DEFAULT_WEBHOOK_SCHEMA,
  type ContextRule, type ContextTriggerConfig, type InboundKind, type OrgTriggerConfig,
  type TriggerHistoryEntry, type TriggerMode, type WebhookTrigger
} from '../shared/triggers';
import {
  appendTriggerHistory, clearTriggerHistory, listTriggerHistory, updateTriggerHistory
} from './triggerHistory';
import { transcribeWithGroq, DEFAULT_GROQ_MODEL } from './freeflow';
import { Transcriber, type WhisperModel } from './meeting/transcribe';
import { registerRealtimeIpc } from './realtime';
import { registerRealtimeActionIpc } from './realtimeActions';
import { initCompletionWatcher } from './realtimeCompletionWatcher';
import type { TaskCard, InboxMessage } from './realtimeCompletionWatcher';
import { TelemetryCollector } from './telemetry';
import { analytics } from './analytics';
import { IntegrationBroker } from './integrationBroker';
import * as integrations from './integrations';
import { validateBaseUrl, buildAuthHeaders, resolveUpstreamUrl, secretRefFor, INTEGRATION_TEMPLATES } from '../shared/integrations';
import * as mcpImport from './mcpImport';
import { userMcpSecretRef } from '../shared/userMcp';
import * as projects from './projects';
import { RosterStore } from './roster';
import { ControlRegistry } from './control';
import { fetchHireManifest, readHireManifestFile } from './hire';
import { parseHireDeepLink, type HireManifest } from '../shared/hire';
import { ClosingTimeController } from './closingTime';
import {
  inferAgentProvider,
  isClaudeProvider,
  nonInteractiveEnvForProvider,
  providerPreset,
  installInfoForProvider,
  canReceiveInbox,
  bridgeOf,
  type AgentProvider
} from '../shared/agentProvider';
import { ReviewGateController, effectivePolicy, classifyVerification, verificationDisposition, commandHashOf, type GateTask, type DiffSnapshot, type GateProjectConfig } from './reviewGate';
import { AvailabilityTracker } from './availability';
import { DispatchController, type DispatchTask, type DispatchAgent, type DispatchProjectConfig, type DispatchAuditEvent, type DispatchMode } from './dispatchController';
import { runVerification, recheckWorktreeClean } from './verifyRunner';
import { buildMissingCliScript, chooseInstallRung } from './cliInstall';
import { detectNodeVersion, nodeIsUsable, resolveNodeInstaller } from './nodeInstall';
import {
  CODEX_REMOTE_SOCKET_RELATIVE,
  codexRemoteAliasPath,
  codexRemoteEndpoint,
  codexRemoteSocketFits,
  withCodexRemoteArgs
} from '../shared/codexRemote';

const isDev = !!process.env.ELECTRON_RENDERER_URL;

// Keep the main process alive on an unexpected throw/rejection. The harness is a
// multi-agent supervisor — a single stray throw (e.g. node-pty's ConPTY console
// helper choking when a fast-exiting agent CLI's console is already gone) must
// NOT take the whole app and every running agent down with it. Log and continue
// rather than letting the default handler exit the process.
// (Restored during the #71 merge — the PR's rebase dropped these handlers.)
process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException (kept alive):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection (kept alive):', reason);
});

const ptyManager = new PtyManager();

function runCodexDaemonCommand(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 20_000
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolveResult) => {
    let settled = false;
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, args, {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      resolveResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    let timer: NodeJS.Timeout;
    const finish = (result: { ok: boolean; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8_000) stderr += String(chunk);
    });
    child.once('error', (e) => finish({ ok: false, error: e.message }));
    child.once('exit', (code) => {
      finish(code === 0
        ? { ok: true }
        : { ok: false, error: stderr.trim() || `Codex exited with code ${code ?? 'unknown'}` });
    });
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* already exited */ }
      finish({ ok: false, error: `Codex daemon command timed out after ${timeoutMs}ms` });
    }, timeoutMs);
  });
}

/** Start/enable one managed remote-control daemon for this isolated Codex home,
 * then point the TUI at its app-server socket. Failure is non-fatal: the worker
 * still starts as a normal local Codex session. */
async function enableCodexRemoteForSpawn(
  opts: SpawnOptions & { hive?: AgentMeta },
  agentId: string
): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const realHome = opts.env?.CODEX_HOME;
  if (!realHome) return false;
  try {
    const alias = codexRemoteAliasPath(realHome, agentId);
    // Bail before touching the filesystem if even the short alias would exceed
    // sun_path — the daemon would start and then die on bind, and the warning
    // below names the real reason instead of a generic readiness timeout.
    if (!codexRemoteSocketFits(alias)) {
      console.warn('[codex-remote] socket path exceeds sun_path; starting local TUI:', alias);
      return false;
    }
    const aliasRoot = dirname(alias);
    mkdirSync(aliasRoot, { recursive: true });
    if (existsSync(alias)) {
      const st = lstatSync(alias);
      if (!st.isSymbolicLink() || resolve(dirname(alias), readlinkSync(alias)) !== resolve(realHome)) {
        console.warn('[codex-remote] short home alias is occupied; starting local TUI:', alias);
        return false;
      }
    } else {
      symlinkSync(realHome, alias, 'dir');
    }

    const socket = join(alias, CODEX_REMOTE_SOCKET_RELATIVE);
    let env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(opts.env ?? {}),
      CODEX_HOME: alias
    };
    // Apply the same GitHub credential suppression as the agent PTY: the codex
    // remote daemon is an agent-associated subprocess and would otherwise inherit
    // the user's live GH_TOKEN/SSH_AUTH_SOCK/etc. HOME (and CODEX_HOME, set above)
    // are preserved so provider auth still works. (Codex-review follow-up.)
    const daemonHive = opts.env?.HIVE_ROOT;
    if (daemonHive) {
      try {
        env = applyAgentCredGuard(env, daemonHive, agentId, opts.env?.AGENT_NAME).env;
        env.CODEX_HOME = alias; // guard doesn't touch CODEX_HOME, but be explicit
      } catch (e) {
        console.error('[codex-remote] cred guard failed; minimal scrub:', e);
        for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_SSH_COMMAND']) delete env[k];
      }
    }
    // shellEnv's resolver mirrors PtyManager's (which is private + returns
    // {path, found}); the daemon just needs the best executable path.
    const executable = resolveCliCommand(opts.command);
    const started = await runCodexDaemonCommand(
      executable,
      ['app-server', 'daemon', 'start'],
      env
    );
    if (!started.ok) {
      console.warn('[codex-remote] daemon start failed; starting local TUI:', started.error);
      return false;
    }
    const enabled = await runCodexDaemonCommand(
      executable,
      ['app-server', 'daemon', 'enable-remote-control'],
      env
    );
    if (!enabled.ok) {
      console.warn('[codex-remote] enable failed; starting local TUI:', enabled.error);
      return false;
    }
    if (!existsSync(socket)) {
      console.warn('[codex-remote] daemon returned without a control socket; starting local TUI');
      return false;
    }
    opts.env = { ...(opts.env ?? {}), CODEX_HOME: alias };
    opts.args = withCodexRemoteArgs(opts.args ?? [], codexRemoteEndpoint(alias));
    return true;
  } catch (e) {
    console.warn('[codex-remote] setup failed; starting local TUI:',
      e instanceof Error ? e.message : e);
    return false;
  }
}
/** Live PTY id → its hive agent id, recorded at spawn. The pty:kill handler only
 *  gets the PTY id, so this lets a closed tab archive the right registry agent. */
const ptyToAgent = new Map<string, string>();
/** PTY id → the approval runtime id it committed at spawn. Lets teardown clear
 *  the gate ONLY when this exact PTY still owns the agent's current runtime, so a
 *  stale PTY A exiting can't erase a newer PTY B's live gate for the same agent
 *  id (Codex R2 P1-4 ABA). */
const ptyToRuntime = new Map<string, string>();
/** PTY id → the spawn it should auto restart-and-continue into once a first-time
 *  CLI install finishes. The missing-CLI short-circuit runs the engine's installer
 *  in this PTY; when it exits cleanly the exit handler re-runs the SAME spawn (with
 *  install disabled) so the freshly-installed CLI launches in the SAME pty/window —
 *  no user click. Cleared the moment it's consumed, so it can never loop installs. */
const pendingInstallRelaunch = new Map<string, { opts: AgentSpawnOptions; owner: Electron.WebContents | null; bin: string }>();
const hive = new HiveManager(
  () => readConfig().harnessHome,
  (channel, payload) => {
    const wc = liveWebContents();
    if (!wc) return false;
    try { wc.send(channel, payload); return true; } catch { return false; }
  }
);
// #7C — operator control state (pause/gate/steer/halt), read by the HookServer
// when deciding hook returns.
const control = new ControlRegistry();
// #23 auto-dispatch — the AUTHORITATIVE idle signal, derived from raw Claude
// lifecycle hooks (registry.status is written once at spawn and never updated, so
// it can't be trusted). Fed by HookServer.onBoundary below.
const availability = new AvailabilityTracker();
// Stage 7A — the live observability tap. Receives Claude Code's first-party OTel
// over loopback OTLP/JSON and exposes the locked usage-provider seam. resolveCwd
// lets the transcript fallback find an agent's cwd from the hive registry.
const telemetry = new TelemetryCollector({
  emit: (channel, payload) => { try { liveWebContents()?.send(channel, payload); } catch { /* window tore down */ } },
  resolveCwd: (agentId) => hive.registry().agents[agentId]?.cwd ?? null
});
// Usage provider (Seam 1) — the INTEGRATION swap: Oscar's telemetry collector (#7)
// IS the provider, replacing Lane A's interim StubUsageProvider. Same
// getAgentUsage(agentId) pull seam, so the breaker + cost ledger consumers are
// untouched; telemetry has a transcript fallback built in, so it works before any
// live OTel arrives.
const usageProvider: UsageProvider = telemetry;
// Circuit breaker (Lane A #6.6b) — the REAL policy (replaces Lane C's interim
// glue). POLICY only; the heartbeat beat feeds it signals (via usageProvider) +
// enforces its decisions. Config read live so a settings change applies next beat.
const breaker = new CircuitBreaker(() => {
  const c = readConfig();
  return { ...(c.circuitBreaker ?? {}), costCapUsd: c.costCapUsd, costCapTokens: c.costCapTokens, agentTokenCaps: c.agentTokenCaps };
});
// Always-on beats (decoupled from the optional heartbeat): the live fleet snapshot
// Michael reads + the breaker beat, so guardrails + monitoring work even when the
// heartbeat mission is disabled (it ships off).
let fleetTimer: ReturnType<typeof setInterval> | null = null;
let breakerBeatTimer: ReturnType<typeof setInterval> | null = null;
// Feed the breaker's api_error-storm trip from Oscar's OTel api_error spans —
// Jim's one breaker input with no on-branch source (telemetry.onApiError seam).
telemetry.onApiError((agentId) => breaker.recordError(agentId));
// Mutation-stall tracker (Homer port): observes worktree fingerprints across
// breaker beats so a worker that keeps ATTEMPTING repo changes while the tree never
// moves is caught even when the same-tool / mtime arms miss it. Feeds the breaker's
// mutation-stall arm via runBreakerBeat.
const progressTracker = new ProgressTracker();
// HookServer needs BOTH: Oscar's control registry (HITL pause/gate/steer/halt via
// hook returns) AND Jim's breaker (feed recordToolUse on each PostToolUse). It also
// forwards mutation ATTEMPTS to the tracker (repo-scoped classification below).
const hookServer = new HookServer(
  hive, () => liveWebContents(), () => readConfig(), control, breaker,
  (agentId, toolName, toolInput, cwd, runtimeId) => {
    // Reject a hook from a STALE runtime (Codex R2 round-2 P2): a delayed PostToolUse
    // from a torn-down agent must not bump the counter of a NEW agent that reused the
    // id — that would let a predecessor's activity fabricate a stall (or reset a real
    // one) on its successor. If the hook is labelled with a runtime, it must match the
    // agent's LIVE PTY runtime. Unlabelled hooks (no runtime) are accepted (legacy).
    if (runtimeId !== undefined) {
      const ptyId = ptyForAgent(agentId);
      const liveRt = ptyId ? ptyToRuntime.get(ptyId) : undefined;
      if (liveRt !== undefined && liveRt !== runtimeId) return; // stale runtime → ignore
    }
    // Only count as a mutation attempt if it targets THIS agent's worktree. Non-git
    // cwds are handled at sample time (fingerprint 'not-git' → 'unknown'); here we
    // just gate on the tool actually being a repo-scoped write. cwd is the agent's
    // working dir from the hook payload; fall back to the registry cwd if absent.
    const root = cwd || hive.getAgent(agentId)?.cwd;
    if (!root) return;
    if (toolAttemptsRepoMutation(toolName, toolInput, root)) {
      progressTracker.recordMutationAttempt(agentId, runtimeId);
    }
  },
  // #23 availability seam: forward every hook boundary to the idle tracker — but only
  // from the agent's CURRENT runtime. A delayed `Stop` from a torn-down PTY (A) must
  // not mark a NEW PTY (B) reusing the same agent id as idle, or B could be
  // auto-dispatched a card while still working (Codex review, mirrors the mutation
  // path above). Unlabelled hooks (no runtime) are accepted (legacy/best-effort).
  (agentId, event, runtimeId, detail) => {
    if (agentId && runtimeId !== undefined) {
      const ptyId = ptyForAgent(agentId);
      const liveRt = ptyId ? ptyToRuntime.get(ptyId) : undefined;
      if (liveRt !== undefined && liveRt !== runtimeId) return; // stale runtime → ignore
    }
    availability.record(agentId, event, detail);
  }
);
const memory = new MemoryManager(
  () => readConfig().harnessHome,
  () => { const c = readConfig(); return { enabled: c.semanticMemory !== false, model: c.embeddingModel ?? 'minilm' }; }
);
// Enterprise Knowledge Graph — file-backed store + agent CLI (default OFF).
const knowledge = new KnowledgeManager();

// ─── Meeting recorder (screen + audio capture → transcribe → file → purge) ──
/** Resolve the compiled Swift capture sidecar. Dev: tools/meeting/MeetingCapture
 *  in the repo. Packaged: process.resourcesPath (electron-builder extraResources). */
function meetingSidecarPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'MeetingCapture')
    : join(app.getAppPath(), 'tools', 'meeting', 'MeetingCapture');
}
/** Adapt HarnessConfig.meeting → the meeting module's MeetingSettings shape,
 *  filling defaults so a config without the block still works. */
function meetingSettings(): MeetingSettings {
  const m = readConfig().meeting ?? {};
  const rs = m.requiredSinks ?? {};
  return {
    enabled: m.enabled === true,
    purgeAvAfterFiling: m.purgeAvAfterFiling !== false,
    purgeGraceMs: typeof m.purgeGraceMs === 'number' ? m.purgeGraceMs : 0,
    requiredSinks: {
      obsidian: rs.obsidian === true,
      todos: rs.todos === true,
      mempalace: rs.mempalace === true,
      localDossier: rs.localDossier !== false
    },
    whisperModel: m.whisperModel || 'base.en',
    obsidianVaultPath: m.obsidianVaultPath,
    obsidianFolder: m.obsidianFolder || 'Meetings',
    meLabel: m.meLabel || 'Me',
    processingAgentIds: Array.isArray(m.processingAgentIds) ? m.processingAgentIds : [],
    // Auto-detect defaults ON: once the recorder is enabled, we want the office to
    // NOTICE a meeting starting and offer to record it (confirm-first — it only
    // suggests, never records silently). Explicit `false` still disables it.
    autoDetect: m.autoDetect !== false
  };
}
/** Resolve the endpoint URL + wire + key for an 'http' analysis angle provider. */
function resolveHttpProvider(provider: string): { wire: 'openai' | 'anthropic'; url: string; apiKey?: string } | null {
  const cfg = readConfig();
  switch (provider) {
    case 'anthropic':
      return { wire: 'anthropic', url: 'https://api.anthropic.com/v1/messages', apiKey: integrations.getSecret(providerKeyRef('anthropic')) };
    case 'openai':
      return { wire: 'openai', url: 'https://api.openai.com/v1/chat/completions', apiKey: integrations.getSecret(providerKeyRef('openai')) };
    case 'openrouter':
      return { wire: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', apiKey: integrations.getSecret(providerKeyRef('openrouter')) };
    case 'groq':
      return { wire: 'openai', url: 'https://api.groq.com/openai/v1/chat/completions', apiKey: integrations.getSecret(providerKeyRef('groq')) };
    case 'ollama': {
      const base = (cfg.meeting?.localLlmBaseUrl || 'http://localhost:11434/v1').replace(/\/$/, '');
      // Local servers usually need no key; send a placeholder so the guard passes.
      return { wire: 'openai', url: `${base}/chat/completions`, apiKey: 'local' };
    }
    default:
      return null;
  }
}

/** Build the per-angle analysis assignments from config. Defaults to running
 *  every angle on the local Claude Code CLI (no API key needed) when the user
 *  hasn't customised assignments. */
function buildAnalysisAssignments(): AngleAssignment[] {
  const cfg = readConfig();
  const custom = cfg.meeting?.analysisAngles;
  const command = buildClaudeCommand();
  // NOTE: claude-cli angles run in an isolated temp cwd created per-pass inside
  // analyze.ts (no repo, no MCP, no MemPalace env) because the transcript is
  // untrusted. We deliberately do NOT hand them the harness home or memory env.
  const claudeModel = cfg.defaultModel || 'claude-sonnet-4-6';
  if (!custom || custom.length === 0) {
    return ALL_ANGLES.map((angle) => ({ angle, backend: 'claude-cli' as const, model: claudeModel, command }));
  }
  const out: AngleAssignment[] = [];
  for (const a of custom) {
    if (a.backend === 'claude-cli') {
      out.push({ angle: a.angle, backend: 'claude-cli', model: a.model || claudeModel, command });
    } else {
      const p = resolveHttpProvider(a.provider || 'openai');
      if (!p || !p.apiKey) continue; // skip an http angle with no key rather than fail
      out.push({ angle: a.angle, backend: 'http', model: a.model, wire: p.wire, url: p.url, apiKey: p.apiKey });
    }
  }
  return out;
}

/** The base `claude` command the app uses to spawn Claude Code (respects a
 *  configured custom command / path). Falls back to bare 'claude'. */
function buildClaudeCommand(): string {
  return (readConfig().defaultCommand ?? 'claude').trim() || 'claude';
}

/** Only these local hostnames may receive a full meeting transcript (SSRF guard
 *  for the 'ollama' provider). No public/LAN hosts — the point of a local model
 *  is that the transcript never leaves the machine. */
function isLoopbackBaseUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch { return false; }
}

/** Schema-allowlist the renderer-editable meeting settings. Rejects unknown
 *  keys, coerces types, and constrains the SSRF-sensitive `localLlmBaseUrl` to a
 *  loopback address. Prevents a compromised renderer from redirecting transcript
 *  egress or injecting arbitrary config through this generic setter. */
function sanitizeMeetingSettings(
  patch: Record<string, unknown>
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const out: Record<string, unknown> = {};
  const bools = ['enabled', 'autoDetect', 'purgeAvAfterFiling',
    'crossRefJira', 'crossRefGmail', 'crossRefOutlook', 'crossRefNotes',
    // Phase J — auto-arm + calendar. NOTE: turning autoArm/autoArmFromCalendar ON is
    // ALSO gated by a recorded consent version (autoArmConsentVersion); the boolean
    // alone never causes an auto-start (see AutoArmController.canArm()).
    'autoArm', 'autoArmCountdownAccept', 'calendarEnabled', 'autoArmFromCalendar'];
  for (const k of bools) if (k in patch) out[k] = patch[k] === true;
  // Phase J bounded numbers.
  if ('autoArmCountdownMs' in patch) {
    const n = Number(patch.autoArmCountdownMs);
    if (!Number.isFinite(n) || n < 3000 || n > 60_000) return { ok: false, error: 'invalid autoArmCountdownMs' };
    out.autoArmCountdownMs = Math.floor(n);
  }
  if ('autoArmLeadMs' in patch) {
    const n = Number(patch.autoArmLeadMs);
    if (!Number.isFinite(n) || n < 0 || n > 3_600_000) return { ok: false, error: 'invalid autoArmLeadMs' };
    out.autoArmLeadMs = Math.floor(n);
  }
  if ('autoRecordMaxMs' in patch) {
    const n = Number(patch.autoRecordMaxMs);
    if (!Number.isFinite(n) || n < 600_000 || n > 12 * 60 * 60_000) return { ok: false, error: 'invalid autoRecordMaxMs' };
    out.autoRecordMaxMs = Math.floor(n);
  }
  // autoArmConsentVersion is INTENTIONALLY NOT accepted here. Consent is main-owned and
  // may ONLY be granted through the dedicated meeting:consentAutoArm handler (which shows a
  // native confirmation). Accepting it on this generic setter — used by meeting:setSettings
  // AND config:update — would let a renderer grant consent + enable autoArm + countdown in
  // one call, bypassing the confirmation (Codex review round-2 #4). Any inbound value is
  // silently dropped.
  if ('calendarAccountIds' in patch) {
    if (!Array.isArray(patch.calendarAccountIds)) return { ok: false, error: 'invalid calendarAccountIds' };
    out.calendarAccountIds = patch.calendarAccountIds.filter((x): x is string => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(x)).slice(0, 20);
  }
  // Integration-record id overrides — slug-shaped, bounded.
  for (const k of ['jiraIntegrationId', 'gmailIntegrationId', 'outlookIntegrationId']) {
    if (k in patch) {
      if (typeof patch[k] !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(patch[k] as string)) return { ok: false, error: `invalid ${k}` };
      out[k] = patch[k];
    }
  }
  if ('purgeGraceMs' in patch) {
    const n = Number(patch.purgeGraceMs);
    if (!Number.isFinite(n) || n < 0 || n > 86_400_000) return { ok: false, error: 'invalid purgeGraceMs' };
    out.purgeGraceMs = Math.floor(n);
  }
  if ('whisperModel' in patch) {
    const allowed = ['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3', 'tiny', 'base', 'small', 'medium'];
    if (typeof patch.whisperModel !== 'string' || !allowed.includes(patch.whisperModel)) return { ok: false, error: 'invalid whisperModel' };
    out.whisperModel = patch.whisperModel;
  }
  for (const k of ['meLabel', 'obsidianFolder']) {
    if (k in patch) {
      if (typeof patch[k] !== 'string' || (patch[k] as string).length > 120) return { ok: false, error: `invalid ${k}` };
      out[k] = patch[k];
    }
  }
  if ('requiredSinks' in patch && patch.requiredSinks && typeof patch.requiredSinks === 'object') {
    const rs = patch.requiredSinks as Record<string, unknown>;
    out.requiredSinks = {
      obsidian: rs.obsidian === true, todos: rs.todos === true,
      mempalace: rs.mempalace === true, localDossier: rs.localDossier !== false
    };
  }
  if ('crossRefRepoPaths' in patch) {
    if (!Array.isArray(patch.crossRefRepoPaths)) return { ok: false, error: 'invalid crossRefRepoPaths' };
    out.crossRefRepoPaths = patch.crossRefRepoPaths.filter((x): x is string => typeof x === 'string').slice(0, 50);
  }
  if ('localLlmBaseUrl' in patch) {
    const u = patch.localLlmBaseUrl;
    if (typeof u !== 'string' || !isLoopbackBaseUrl(u)) return { ok: false, error: 'localLlmBaseUrl must be a loopback (localhost/127.0.0.1) URL' };
    out.localLlmBaseUrl = u;
  }
  if ('analysisAngles' in patch) {
    if (!Array.isArray(patch.analysisAngles)) return { ok: false, error: 'invalid analysisAngles' };
    const angles = new Set(['summary', 'action-items', 'decisions', 'risks', 'follow-ups', 'knowledge']);
    const backends = new Set(['claude-cli', 'http']);
    const providers = new Set(['openai', 'anthropic', 'openrouter', 'groq', 'ollama']);
    const clean: Array<Record<string, unknown>> = [];
    for (const a of patch.analysisAngles) {
      if (!a || typeof a !== 'object') return { ok: false, error: 'invalid angle entry' };
      const e = a as Record<string, unknown>;
      if (!angles.has(String(e.angle)) || !backends.has(String(e.backend))) return { ok: false, error: 'invalid angle/backend' };
      if (typeof e.model !== 'string' || e.model.length > 120) return { ok: false, error: 'invalid angle model' };
      if (e.backend === 'http' && !providers.has(String(e.provider))) return { ok: false, error: 'invalid angle provider' };
      clean.push({ angle: e.angle, backend: e.backend, model: e.model, provider: e.provider });
    }
    out.analysisAngles = clean;
  }
  // processingAgentIds (hive roster ids) — string array, bounded.
  if ('processingAgentIds' in patch) {
    if (!Array.isArray(patch.processingAgentIds)) return { ok: false, error: 'invalid processingAgentIds' };
    out.processingAgentIds = patch.processingAgentIds.filter((x): x is string => typeof x === 'string').slice(0, 50);
  }
  // obsidianVaultPath is set only via the native folder picker (meeting:pickVault),
  // never through this generic setter — reject it here.
  if ('obsidianVaultPath' in patch) return { ok: false, error: 'obsidianVaultPath is set via the folder picker' };
  return { ok: true, value: out };
}

const meeting = new MeetingManager({
  getHome: () => readConfig().harnessHome,
  getSettings: meetingSettings,
  getSidecarPath: meetingSidecarPath,
  // Resolve the meeting's project + note-taker agents at record start (snapshotted
  // onto the manifest). Note-takers = the resolved project's PM + its members, so the
  // office viz gathers the RELEVANT employees. Conservative: an unresolved project
  // yields no note-takers (renderer falls back to available agents).
  resolveProfile: (win) => {
    try {
      const cfg = readConfig();
      const projSnaps: ResolvableProject[] = (cfg.projects ?? []).map((p) => ({
        id: p.id, name: p.name,
        aliases: [p.githubRepo ?? '', p.repoRoot ? p.repoRoot.split('/').pop() ?? '' : ''].filter(Boolean),
        primaryManagerId: p.primaryManagerId ?? null
      }));
      const proj = resolveMeetingProject(
        { windowApp: win.app, windowTitle: win.title, title: win.meetingTitle },
        projSnaps
      );
      const reg = hive.registry();
      let noteTakerIds: string[] = [];
      if (proj.projectId) {
        // The project's PM + every roster agent that belongs to this project (and is
        // live). Deduped, PM first. Skip the god (Michael doesn't take notes).
        const pm = projSnaps.find((p) => p.id === proj.projectId)?.primaryManagerId ?? null;
        const members = Object.values(reg.agents)
          .filter((a) => !a.archived && !a.isGod && (a.projects ?? []).includes(proj.projectId as string))
          .map((a) => a.id);
        noteTakerIds = [...new Set([...(pm ? [pm] : []), ...members])];
      }
      return {
        agentIds: [],
        projectId: proj.projectId,
        projectMethod: proj.method,
        noteTakerIds
      };
    } catch {
      return null;
    }
  },
  // Multi-agent analysis: dispatch each angle to its assigned model (Claude CLI
  // by default; GPT/Codex/Anthropic/Ollama per config), then merge. The
  // transcript is treated as untrusted input inside analyzeMeeting.
  summarize: async (transcript: string) => {
    const home = readConfig().harnessHome;
    if (!home) return null;
    const assignments = buildAnalysisAssignments();
    if (assignments.length === 0) return null;
    const meLabel = meetingSettings().meLabel || 'Me';
    const res = await analyzeMeeting({ transcript, meLabel, assignments });

    // Cross-reference proposed action items BEFORE they become TODOs, so we don't
    // propose work that's already done / tracked. Sources: codebase (rg over the
    // configured repos) + MemPalace semantic memory. (Jira/email/Notes join in
    // Phase I.) Items classified `new` stay as TODOs; the rest get an annotation
    // so the dossier shows they're already covered, with evidence.
    // Keep the verdict STRUCTURED (not inline text). `new` items are real TODOs;
    // covered items keep their verdict + evidence for display but are NOT handed
    // to the task sink. `due` is preserved.
    let actionItems: Array<{ text: string; owner?: string; due?: string; verdict?: string }> =
      (res.actionItems ?? []).map((a) => ({ text: a.text, owner: a.owner, due: a.due, verdict: 'new' }));
    try {
      const mcfg = readConfig().meeting ?? {};
      const repoPaths = mcfg.crossRefRepoPaths ?? [];
      // Resolve an *enabled* integration record by id for the readonly sources.
      // A record is only accepted if it uses a token-bearing auth type (bearer/
      // header) with a stored secret — so a mis-typed or none-auth record can't
      // silently become a target. Host pinning lives in each source module.
      const toLite = (r: import('../shared/integrations').IntegrationRecord): (JiraRecordLite & EmailRecordLite) | undefined => {
        if (!r.enabled) return undefined;
        if (r.authType !== 'bearer' && r.authType !== 'header') return undefined;
        if (!r.secretRef || !integrations.hasSecret(r.secretRef)) return undefined;
        return { id: r.id, baseUrl: r.baseUrl, authType: r.authType, authHeader: r.authHeader, secretRef: r.secretRef, enabled: r.enabled };
      };
      const enabledRecord = (id: string): (JiraRecordLite & EmailRecordLite) | undefined => {
        const r = integrations.getRecord(id);
        return r ? toLite(r) : undefined;
      };
      // Resolve the record for a meeting source: prefer the explicitly-configured id;
      // if that isn't a usable record, fall back to a record carrying the matching
      // provider TAG — but ONLY when exactly one eligible candidate exists (ambiguity
      // requires the user to pick in Settings). This closes the "connected but id
      // didn't match" gap without magical, non-deterministic host-guessing.
      const resolveSource = (
        configuredId: string | undefined,
        provider: import('../shared/integrations').IntegrationProvider
      ): (JiraRecordLite & EmailRecordLite) | undefined => {
        if (configuredId) {
          const byId = enabledRecord(configuredId);
          if (byId) return byId;
        }
        const byProvider = integrations.listRecords().filter((r) => r.provider === provider);
        const usable = byProvider.map(toLite).filter((x): x is (JiraRecordLite & EmailRecordLite) => !!x);
        if (usable.length === 1) {
          if (usable[0].id !== configuredId) console.log(`[meeting] cross-ref ${provider}: auto-bound to connected record '${usable[0].id}'`);
          return usable[0];
        }
        if (usable.length > 1) console.warn(`[meeting] cross-ref ${provider}: ${usable.length} connected records — pick one in Settings → Meetings`);
        return undefined;
      };
      const jiraRec = resolveSource(mcfg.jiraIntegrationId || 'jira', 'jira');
      const gmailRec = resolveSource(mcfg.gmailIntegrationId || 'gmail', 'gmail');
      const outlookRec = resolveSource(mcfg.outlookIntegrationId || 'outlook', 'outlook');
      // Phase J: prefer a connected OAuth account (persistent, auto-refreshed) over a
      // pasted bearer token when one exists for the provider. exposeToWorkers is NOT
      // consulted here — cross-ref runs in MAIN, not a worker, so a main-only account is
      // fine to use for the office's own dedup.
      // Prefer OAuth ONLY when an account is actually HEALTHY (connected/refreshing) — a
      // needs_relink/error account must not shadow a working pasted-token record (Codex
      // review P2-15). Pick the first healthy account deterministically (createdAt order).
      const healthy = (p: 'google' | 'microsoft'): { id: string } | undefined =>
        oauthAccounts.listAccounts()
          .filter((a) => a.provider === p && (a.status === 'connected' || a.status === 'refreshing'))
          .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))[0];
      const googleAcct = healthy('google');
      const msAcct = healthy('microsoft');
      const gmailViaOAuth = mcfg.crossRefGmail === true && !!googleAcct;
      const outlookViaOAuth = mcfg.crossRefOutlook === true && !!msAcct;
      const sources = [
        codebaseSource(repoPaths),
        mempalaceSource((q) => memory.search(q).then((r) => ({ ok: r.ok, output: r.output }))),
        jiraSource({ getRecord: () => jiraRec, getSecret: integrations.getSecret }, mcfg.crossRefJira === true && !!jiraRec),
        // OAuth-account email sources (preferred); fall back to pasted-token records only
        // when no OAuth account is connected for that provider.
        gmailOAuthSource({ getToken: () => oauthAccounts.accessTokenFor(googleAcct?.id ?? '') }, gmailViaOAuth),
        gmailSource({ getRecord: () => gmailRec, getSecret: integrations.getSecret }, mcfg.crossRefGmail === true && !gmailViaOAuth && !!gmailRec),
        outlookOAuthSource({ getToken: () => oauthAccounts.accessTokenFor(msAcct?.id ?? '') }, outlookViaOAuth),
        outlookSource({ getRecord: () => outlookRec, getSecret: integrations.getSecret }, mcfg.crossRefOutlook === true && !outlookViaOAuth && !!outlookRec),
        appleNotesSource(mcfg.crossRefNotes === true)
      ];
      // Bound the fan-out: a transcript could yield many action items, each hitting
      // every source. Cap the number we cross-reference (the rest stay `new`).
      const MAX_XREF_ITEMS = 40;
      const candidates = (res.actionItems ?? []).map((a) => ({ text: a.text, owner: a.owner, due: a.due }));
      const toCheck = candidates.slice(0, MAX_XREF_ITEMS);
      const overflow = candidates.slice(MAX_XREF_ITEMS);
      const xref = [
        ...(await crossReference(toCheck, sources)),
        ...overflow.map((a) => ({ text: a.text, owner: a.owner, due: a.due, verdict: 'new' as const, evidence: [] }))
      ];
      actionItems = xref.map((r) => ({
        text: r.text,
        owner: r.owner,
        due: r.due,
        verdict: r.verdict,
        evidence: r.evidence.map((e) => e.detail).join('; ') || undefined
      }));
    } catch {
      // Cross-ref is best-effort; on any failure keep the raw action items as new.
    }

    // Analysis is "ok" if at least one angle produced usable output. A summary,
    // any action items, decisions, risks, follow-ups, or notes all count.
    const producedSomething =
      !!res.summary || (res.actionItems?.length ?? 0) > 0 || (res.decisions?.length ?? 0) > 0 ||
      (res.risks?.length ?? 0) > 0 || (res.followUps?.length ?? 0) > 0 || !!res.notes ||
      res.provenance.some((p) => p.ok);

    return {
      summary: res.summary,
      actionItems,
      decisions: res.decisions,
      risks: res.risks,
      followUps: res.followUps,
      notes: res.notes,
      attendees: res.attendees,
      ok: producedSomething
    };
  },
  // Multi-angle memory filing: mine the meeting dir into MemPalace + write fresh
  // action items into the hive task ledger. Returns receipts for the purge gate.
  fileMemory: async (input) => {
    return fileMemoryAngles(
      {
        mineDir: (dir, wing) => memory.mineDir(dir, wing),
        addHiveTasks: (tasks) => {
          if (!hive.enabled()) return { ok: false, error: 'hive disabled' };
          try {
            const now = new Date().toISOString();
            const cfg = readConfig();
            // Snapshot the live roster + projects ONCE for resolution.
            const reg = hive.registry();
            const agents: ResolvableAgent[] = Object.values(reg.agents).map((a) => ({
              id: a.id, name: a.name, orgRole: a.orgRole, projects: a.projects, archived: a.archived
            }));
            const projSnaps: ResolvableProject[] = (cfg.projects ?? []).map((p) => ({
              id: p.id, name: p.name, aliases: [p.githubRepo ?? '', p.repoRoot ? p.repoRoot.split('/').pop() ?? '' : ''].filter(Boolean), primaryManagerId: p.primaryManagerId ?? null
            }));
            // Resolve the meeting's project ONCE (independent of any owner). Prefer an
            // explicit project stamped on the manifest profile; else fuzzy window/title.
            const proj = resolveMeetingProject({
              preferredProjectId: (input.manifest.profile as { projectId?: string } | undefined)?.projectId ?? null,
              windowApp: input.manifest.window?.app,
              windowTitle: input.manifest.window?.title,
              title: input.manifest.title
            }, projSnaps);
            const projectId = proj.projectId ?? undefined;
            // Validate the configured PM against the LIVE roster: it must be a real,
            // non-archived, non-god agent. A stale/god PM id must NOT be written as an
            // assignee (that's how "Joseph" could end up assigned to Michael).
            const pmRaw = projectId ? projSnaps.find((p) => p.id === projectId)?.primaryManagerId ?? undefined : undefined;
            const pmAgent = pmRaw ? reg.agents[pmRaw] : undefined;
            const pm = (pmAgent && !pmAgent.archived && !pmAgent.isGod) ? pmRaw : undefined;

            const ids: string[] = [];
            tasks.forEach((t, i) => {
              // DETERMINISTIC id: meeting id + item index ⇒ a re-file UPSERTS the same
              // card instead of duplicating it (Codex: idempotent meeting filing).
              const id = `mtg-${input.manifest.id.slice(0, 12)}-${i}`;
              const owner = resolveOwner(t.owner, agents, projectId);
              // Assignee policy:
              //   - resolved agent  → that agent id.
              //   - HUMAN (Joseph)  → leave UNASSIGNED (it's the human's own item; it
              //                       must not be handed to a PM/agent).
              //   - unresolved/ambiguous → route to the project's PM triage (or leave
              //                       unassigned if there's no valid PM).
              // NEVER write a raw transcript name as the assignee (it isn't an agent id).
              const assignee = owner.kind === 'agent'
                ? owner.agentId
                : owner.kind === 'human'
                  ? undefined
                  : (pm ?? undefined);
              hive.upsertTask({
                id,
                title: t.title,
                description: `From meeting "${input.manifest.title || 'Meeting'}" (${t.source})`
                  + (owner.kind === 'agent' ? '' : owner.kind === 'human' ? ' — owner: Joseph (human)' : ` — owner unresolved ("${owner.rawOwner}"); routed to PM triage`),
                assignee,
                rawOwner: t.owner || undefined,
                projectId,
                status: 'todo',
                dependsOn: [],
                priority: 3,
                createdAt: now,
                due: t.due,
                source: { kind: 'meeting', ref: input.manifest.id }
              });
              ids.push(id);
            });
            return { ok: true, ids };
          } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
        },
        wing: 'munder-difflin'
      },
      input
    );
  }
});
// Crash recovery: a meeting left mid-flight by an unexpected shutdown is marked
// FAILED (A/V retained, never auto-purged) so the user can retry / recover it.
try { meeting.reconcileOnStartup(); } catch (e) { console.error('[meeting] reconcileOnStartup:', e); }
// Sweep meetings whose purge grace window has elapsed (fail-closed purge only
// fires from PURGE_ELIGIBLE with all required sinks verified).
setInterval(() => { try { meeting.sweepPurgeEligible(); } catch { /* best-effort */ } }, 60_000).unref?.();
/** Reads the reflect tunables from config each tick (defaults baked in here so a
 *  pre-existing config.json without the keys still gets sane values). */
function reflectSettings(): ReflectSettings {
  const c = readConfig();
  return {
    enabled: c.reflectEnabled !== false,
    intervalMs: c.reflectIntervalMs ?? 1_800_000,
    byteTriggerPct: c.reflectByteTriggerPct ?? 50,
    sectionTrigger: c.reflectSectionTrigger ?? 50,
    recentKeep: c.reflectRecentKeep ?? 12,
    minBytes: c.reflectMinBytes ?? 16_384
  };
}
// Finishes the janitor's missing condense half: bounds each agent's memory.md
// (Haiku tail-summary, backup→verify→atomic-swap) so it never grows unbounded.
const reflector = new MemoryReflector(
  () => readConfig().harnessHome,
  () => readConfig().defaultCommand ?? 'claude',
  () => memory.env(),
  reflectSettings,
  (event) => { try { hive.appendLog(event); } catch { /* best-effort */ } }
);
// Durable harness state (SQLite, main process). Phase A: window bounds (kv) +
// net-new command history. Opened in whenReady, closed in the teardown blocks.
const persist = new PersistStore();
/** The PRIMARY window — the one running the hive/god orchestration and the sink
 *  for process-global timer events (missions, breaker, Slack ingestion). It is
 *  the most-recently-focused live window, so global events follow the user.
 *  Additional "floor" windows are tracked in `allWindows` below. */
let mainWindow: BrowserWindow | null = null;
/** Every open window (primary + floors). A registry, not a single handle, so
 *  multi-window lifecycle (focus tracking, quit fan-out) is correct. */
const allWindows = new Set<BrowserWindow>();
/** Monotonic floor counter → a stable, unique session partition per floor so
 *  each floor's renderer state (localStorage: agents, queues, selection) is
 *  isolated from every other window's. */
let floorSeq = 0;

/** When true, skip the quit interceptor (user already confirmed). */
let allowQuit = false;

/** Agents spawned with `isolate: true` get a dedicated git worktree; this maps
 *  the agent/pty id → the worktree path so we can tear it down on kill. */
const worktreePaths = new Map<string, string>();
/** id → the original repo cwd the worktree was created from (needed to run
 *  `git worktree remove` from the parent tree, not the worktree itself). */
const worktreeOrigins = new Map<string, string>();

/** Authoritative "which agent owns which git branch" registry — the git broker's
 *  source of truth. Populated at spawn (fresh + restore); an entry is what lets
 *  the broker publish EXACTLY the agent's own branch and attribute PR comments to
 *  the right agent/role/project. Keyed by pty/session id (== opts.id). */
const gitContexts = new GitContextRegistry();

/** A live god-triggered ephemeral worker, tracked from spawn to teardown. */
interface WorkerRec {
  workerId: string;       // == the PTY id == hive agent id (`worker-<reqId>`)
  reqId: string;          // the spawn-request id
  name?: string;          // display name (for the worker tab)
  slack?: { channel: string; thread_ts: string };
  baseBranch: string;     // the branch its worktree was cut from (for ahead-of-base)
  spawnedAt: number;      // epoch ms
  releasing?: boolean;    // kill issued; awaiting teardownPty (skip re-processing)
  /** Per-worker TOTAL-token cap from the spawn-request (overrides the config
   *  default). 0/undefined = no per-request cap. P4 plumbing — unlimited today. */
  tokenCap?: number;
}
/** Live ephemeral workers by id. Populated by the spawn-request watcher; consulted
 *  by teardownPty so a finished/crashed/reaped worker's worktree is PRESERVED (not
 *  force-removed) when it holds unintegrated work — god is the sole integrator. */
const liveWorkers = new Map<string, WorkerRec>();

/** The loopback secret broker (Phase 2). Workers reach registered integrations through
 *  it without ever seeing a credential. getRecord/getSecret are injected so the broker
 *  stays electron-free + unit-testable. Started in bootstrapHiveServices; each worker is
 *  granted a per-worker capability token at spawn (revoked in teardownPty). */
const integrationBroker = new IntegrationBroker({
  getRecord: integrations.getRecord,
  getSecret: integrations.getSecret
});

/** The git broker (Phase: on-our-end GitHub gate). The ONLY path by which an
 *  isolated agent performs its ALLOWED GitHub actions (publish its own branch,
 *  open/comment/review PRs) — it holds NO credential itself; the broker runs real
 *  git/gh with the USER's creds in a dedicated cwd, injecting attribution. Merge
 *  is NOT here (human-only IPC). Deps are injected so the broker stays testable.
 *  resolveExe/authEnv are defined below (need ptyManager/config); wired lazily. */
let gitBroker: import('./gitBroker').GitBroker | null = null;
/** Durable audit log of every broker write (attribution integrity trail). */
function appendGitBrokerAudit(e: import('./gitBroker').GitBrokerAuditEvent): void {
  try {
    const home = readConfig().harnessHome;
    if (!home) return;
    const dir = join(home, 'git-broker');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'audit.jsonl'), JSON.stringify(e) + '\n', 'utf8');
  } catch (err) {
    console.error('[gitBroker] audit append failed:', err);
  }
}

let taskBroker: import('./taskBroker').TaskBroker | null = null;
/** Durable audit log of every task-ledger broker op (content-free). */
function appendTaskBrokerAudit(e: import('./taskBroker').TaskBrokerAuditEvent): void {
  try {
    const home = readConfig().harnessHome;
    if (!home) return;
    const dir = join(home, 'task-broker');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'audit.jsonl'), JSON.stringify(e) + '\n', 'utf8');
  } catch (err) {
    console.error('[taskBroker] audit append failed:', err);
  }
}

/** Dynamic GOD-session authorization for the task broker — checked on EVERY op, so a
 *  token that outlives the session's god status (demoted, archived, or a stale/stolen
 *  handle) is refused. Authorizes against AUTHORITATIVE main-process lifecycle state,
 *  NOT the provider session id:
 *    1. `sessionId` here is the app's PTY id (the value the token was granted against,
 *       === opts.id at spawn). It must map to `agentId` in ptyToAgent (set at spawn,
 *       cleared in teardownPty) AND still be a LIVE pty (ptyManager.list()).
 *    2. the registry must name `agentId` as the CURRENT god (reg.godId) and it must not
 *       be archived.
 *  (Codex review: comparing the PTY id to hive.lastSession() — the PROVIDER session id
 *  recorded from hook payloads — is a namespace mismatch that both wrongly 403s live
 *  gods after the first hook AND accepts before any session is recorded.) */
function isAuthorizedGodSession(sessionId: string, agentId: string): boolean {
  try {
    // 1) the token's PTY must currently belong to this agent and be live.
    if (ptyToAgent.get(sessionId) !== agentId) return false;
    if (!ptyManager.list().some((p) => p.id === sessionId)) return false;
    // 2) the registry must STILL name this agent the (non-archived) god.
    const reg = hive.registry();
    if (reg.godId !== agentId) return false;
    const meta = reg.agents[agentId];
    if (!meta || meta.archived) return false;
    return true;
  } catch { return false; }
}

// ── MAIL broker (agent-facing read-only mailbox search) ─────────────────────
let mailBroker: MailBroker | null = null;

/** Durable audit log of every mail-broker op (content-free — no query text or
 *  subjects/snippets; just op/provider/counts/outcome). */
function appendMailBrokerAudit(e: import('./mailBroker').MailBrokerAuditEvent): void {
  try {
    const home = readConfig().harnessHome;
    if (!home) return;
    const dir = join(home, 'mail-broker');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'audit.jsonl'), JSON.stringify(e) + '\n', 'utf8');
  } catch (err) {
    console.error('[mailBroker] audit append failed:', err);
  }
}

/** A connected account is searchable by AGENTS only when the human explicitly
 *  marked it `exposeToWorkers` AND it is healthy (connected|refreshing). A broken
 *  (needs_relink|error) account is never offered — the token would just fail. */
function isMailAccountShareable(a: { exposeToWorkers?: boolean; status?: string }): boolean {
  return a.exposeToWorkers === true && (a.status === 'connected' || a.status === 'refreshing');
}

/** The mailboxes an agent may search RIGHT NOW (re-read per op so a consent toggle
 *  or unlink takes effect immediately). Token-free MailAccountLite only. */
function listConsentedMailAccounts(): MailAccountLite[] {
  return oauthAccounts.listAccounts()
    .filter(isMailAccountShareable)
    .map((a) => ({ accountId: a.id, provider: a.provider, label: a.label, status: a.status }));
}

/** Is the office currently sharing ANY mailbox with workers? Gate for whether a
 *  spawning session is granted a mail token at all. */
function mailConsentEnabled(): boolean {
  return oauthAccounts.listAccounts().some(isMailAccountShareable);
}

/** Dynamic per-op authorization for the mail broker: the session's agent must be a
 *  LIVE, non-archived agent AND the office must STILL share ≥1 mailbox with workers.
 *  A token whose consent was revoked (toggle off / unlink) or whose agent was
 *  archived fails here even if the token itself is unexpired. Unlike the task broker
 *  this is NOT god-only — any live worker the human enabled email for may search. */
function isAuthorizedMailSession(sessionId: string, agentId: string): boolean {
  try {
    if (ptyToAgent.get(sessionId) !== agentId) return false;
    if (!ptyManager.list().some((p) => p.id === sessionId)) return false;
    const meta = hive.registry().agents[agentId];
    if (!meta || meta.archived) return false;
    return mailConsentEnabled();
  } catch { return false; }
}

/** Run ONE read-only mailbox search for the broker: resolve a fresh access token
 *  (main-only, never returned) and call the hardened gmail/outlook search. Re-checks
 *  that the account is STILL shareable at call time (defence in depth). */
async function mailSearchAccount(
  accountId: string,
  provider: import('../shared/integrations').OAuthProviderId,
  query: string,
  maxResults: number
): Promise<{ ok: boolean; hits: import('./meeting/email').EmailHit[]; error?: string }> {
  const acc = oauthAccounts.getAccount(accountId);
  if (!acc || !isMailAccountShareable(acc)) return { ok: false, hits: [], error: 'account not shared' };
  const token = await oauthAccounts.accessTokenFor(accountId).catch(() => null);
  if (!token) return { ok: false, hits: [], error: 'could not obtain access token (re-link the account)' };
  // RE-CHECK consent AFTER the (possibly network-refreshing) token await: the human
  // may have toggled off exposeToWorkers or unlinked the account while we awaited the
  // refresh. Without this, a token minted mid-revocation would still be used to read
  // mail — violating the immediate-revocation guarantee. Re-read fresh config state.
  const acc2 = oauthAccounts.getAccount(accountId);
  if (!acc2 || !isMailAccountShareable(acc2)) return { ok: false, hits: [], error: 'account not shared' };
  const deps = oauthDepsFor(provider === 'google' ? 'gmail' : 'outlook', token);
  if (provider === 'google') return gmailSearch(deps, query, maxResults);
  return outlookSearch(deps, query, maxResults);
}

/** Env vars the git broker must NEVER inherit into its git/gh child (they are the
 *  AGENT deny env, or would misroute config). We build the broker env from the
 *  main process's REAL environment (which carries the user's gh/git auth) minus
 *  these. */
const GIT_BROKER_ENV_STRIP = new Set([
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT',
  'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE',
  'GH_CONFIG_DIR', 'GH_HOST', 'GH_REPO', 'GCM_INTERACTIVE'
]);

/** Clean env for broker git/gh: the main process's real env (user's gh/git auth
 *  intact) minus the agent-deny/config-routing vars, plus non-interactive pins.
 *  The user's GH_TOKEN/GITHUB_TOKEN (if present) and HOME/GH config are preserved
 *  so gh authenticates as the user. Never returns the agent's stripped env. */
function buildGitBrokerAuthEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (GIT_BROKER_ENV_STRIP.has(k)) continue;
    if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(k)) continue;
    out[k] = v;
  }
  out.GH_PROMPT_DISABLED = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  out.GH_NO_UPDATE_NOTIFIER = '1';
  out.GH_PAGER = 'cat';
  out.PAGER = 'cat';
  return out;
}

/** Resolve a project id → canonical repo (owner/repo) + default branch for the
 *  broker's --repo/--base. Reads HarnessConfig.projects. */
function resolveBrokerProject(id: string | null | undefined): import('./gitBroker').ProjectResolved | undefined {
  if (!id) return undefined;
  const p = (readConfig().projects ?? []).find((x) => x.id === id);
  if (!p) return undefined;
  return { id: p.id, name: p.name, githubRepo: p.githubRepo, defaultBranch: p.defaultBranch, repoRoot: p.repoRoot };
}

/** A dedicated, agent-inaccessible cwd for broker gh/git ops (never a checkout). */
let _gitBrokerWorkDir: string | null = null;
function ensureGitBrokerWorkDir(): string {
  if (_gitBrokerWorkDir) return _gitBrokerWorkDir;
  const home = readConfig().harnessHome ?? app.getPath('temp');
  const dir = join(home, 'git-broker', 'work');
  try { mkdirSync(dir, { recursive: true }); } catch { /* fall back below */ }
  _gitBrokerWorkDir = dir;
  return dir;
}

/** Confirm the main process has gh auth (readiness signal). NEVER logs the token. */
async function runGhAuthStatus(): Promise<void> {
  try {
    const { runTool } = await import('./gitBrokerRunner');
    const r = await runTool(
      { tool: 'gh', args: ['auth', 'status'], cwd: ensureGitBrokerWorkDir() },
      { resolveExe: (t) => ptyManager.commandPath(t), authEnv: buildGitBrokerAuthEnv }
    );
    if (r.ok) console.log('[gitBroker] gh auth OK — broker can act as the user');
    else console.warn('[gitBroker] gh auth NOT ready — agents can open PRs only once you `gh auth login`');
  } catch (e) {
    console.warn('[gitBroker] gh auth status check failed:', e instanceof Error ? e.message : String(e));
  }
}

/** BYOK backend model-providers whose API keys the non-Claude CLI engines
 *  (OpenCode/Crush/pi/qwen) read from standard env vars. Keys are stored
 *  WRITE-ONLY in the same encrypted secret broker as integrations, under
 *  `apikey:<backend>`, and materialized MAIN-ONLY at spawn (never over IPC). */
const BACKEND_KEY_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY'
};
const providerKeyRef = (backend: string): string => `apikey:${backend}`;

/** A worker worktree that teardown PRESERVED because it held unintegrated work.
 *  Tracked so the GC sweep can reclaim it (+ its scratch dir) once the work lands
 *  in base or the worktree is removed by hand — see gcPreservedWorktrees(). */
interface PreservedWorktree {
  workerId: string;
  wtPath: string;
  origCwd: string;        // the parent repo to run `git worktree remove` from
  baseBranch: string;     // re-checked against this for "integrated yet?"
  scratchDir: string | null; // HIVE_ROOT/agents/<workerId> — removed alongside the worktree
  slack?: { channel: string; thread_ts: string };
  preservedAt: number;    // epoch ms
}
/** Preserved worker worktrees awaiting integration, keyed by worktree path. The GC
 *  sweep drains this: an entry is removed (worktree + scratch GC'd) only when the
 *  work is provably integrated, or when the worktree is already gone from disk. */
const preservedWorktrees = new Map<string, PreservedWorktree>();

/**
 * Tear down everything tied to a PTY id: archive its hive agent, remove its
 * isolated git worktree, and drop the bookkeeping-map entries. Runs on BOTH an
 * explicit `pty:kill` AND a natural PTY exit (the child finished, crashed, or
 * was killed externally) — without this the agent stays "active" (broadcasts
 * keep mailing a dead inbox), the worktree orphans (plus a dangling `git
 * worktree` registration in the user's real repo), and the maps leak an entry
 * per dead PTY.
 *
 * Idempotent: guarded on map presence and the already-idempotent
 * `hive.setArchived`, so the second call (kill() also makes node-pty fire
 * onExit) is a harmless no-op. Best-effort — every step is wrapped so a teardown
 * error can never crash the caller (an IPC handler or node-pty's onExit).
 */
function teardownPty(id: string): void {
  // 0) Revoke this id's broker capability (if any). Idempotent + harmless for a
  //    non-worker PTY; ensures a dead worker's token can never reach an integration.
  try { integrationBroker.revoke(id); } catch { /* best-effort */ }
  try { gitBroker?.revoke(id); } catch { /* best-effort */ }
  try { taskBroker?.revoke(id); } catch { /* best-effort */ }
  try { mailBroker?.revoke(id); } catch { /* best-effort */ }
  // 1) Archive the agent — retained + flagged; only live-PTY agents are active.
  const agentId = ptyToAgent.get(id);
  if (agentId) {
    ptyToAgent.delete(id);
    // Drop breaker state so a dead agent can't leak/zombie a tripped level.
    try { breaker.forget(agentId); } catch { /* best-effort */ }
    // Drop the availability idle signal so a torn-down id can't read "idle" and get
    // auto-dispatched work after its PTY is gone (#23).
    try { availability.forget(agentId); } catch { /* best-effort */ }
    // Drop approval-gate state (pending requests, grants, denial tombstones,
    // runtime classification) so a respawn can't inherit a stale decision — but
    // ONLY if this exact PTY still owns the agent's current runtime. A stale PTY
    // A exiting after PTY B re-seeded the same agent id must NOT wipe B's live
    // gate (Codex R2 P1-4 ABA).
    const rt = ptyToRuntime.get(id);
    ptyToRuntime.delete(id);
    // Clear the gate ONLY when this exact PTY still owns the agent's CURRENT
    // runtime. If this PTY has no recorded runtime (never seeded a gate, or its
    // seed failed), it must NOT clear anyone's gate — an unconditional forget here
    // would let a stale PTY A wipe a newer PTY B's live gate (Codex R3 P1-4).
    if (rt) { try { control.forgetAgentIfRuntime(agentId, rt); } catch { /* best-effort */ } }
    // Drop mutation-stall tracker state (runtime-guarded like the gate above: a
    // stale PTY must not wipe a newer session's tracker) and its last observation.
    try { progressTracker.forget(agentId, rt); } catch { /* best-effort */ }
    if (!rt || ptyForAgent(agentId) === undefined) lastRepoProgress.delete(agentId);
    // W1 — kill this agent's proxy-bridge sidecar (qwen), if any, so a dead
    // PTY never leaves an orphan loopback listener. No-op for non-proxy agents.
    try { hive.stopProxyBridge(agentId); } catch (e) { console.error('[hive] stopProxyBridge failed:', e); }
    if (hive.enabled()) {
      try { hive.setArchived(agentId, true); } catch (e) { console.error('[hive] setArchived failed:', e); }
    }
  }
  // 2) Remove the isolated worktree, if any. Non-blocking; errors are logged.
  const wtPath = worktreePaths.get(id);
  if (wtPath) {
    const origCwd = worktreeOrigins.get(id) ?? wtPath;
    worktreePaths.delete(id);
    worktreeOrigins.delete(id);
    gitContexts.delete(id); // revoke the broker's authoritative context for this session
    // Ephemeral workers get a SAFETY-GATED teardown: never auto-remove a worktree
    // that holds unintegrated work. This sits INSIDE teardownPty so it covers ALL
    // teardown routes — a worker that finished (controller kill), crashed, or was
    // idle-reaped all land here. Normal agents keep the immediate force-remove.
    const worker = liveWorkers.get(id);
    if (worker) {
      liveWorkers.delete(id);
      void finalizeWorkerWorktree(wtPath, origCwd, worker);
    } else {
      void removeWorktree(origCwd, wtPath)
        .then(r => { if (!r.ok) console.error('[worktree] removeWorktree failed:', r.error); })
        .catch(e => console.error('[worktree] removeWorktree threw:', e));
    }
  }
  // A worker whose isolation failed (non-repo cwd) has no worktree to gate above —
  // still clear its tracking entry so the controller stops watching a dead PTY.
  if (liveWorkers.has(id)) liveWorkers.delete(id);
  syncKeepAwake();
}

/** Send an inform to the god agent (the human's proxy). The ephemeral-worker
 *  controller uses this to surface every terminal failure AND to carry the Slack
 *  {channel,thread_ts} so god can post a 'couldn't complete' reply — closing the
 *  Slack loop (the success path is the worker replying in-thread itself). */
function informGod(subject: string, body: string, slack?: { channel: string; thread_ts: string }): void {
  try {
    const slackLine = slack
      // `$HIVE_NODE` (injected into every agent's env) — NOT bare `node`, which is
      // absent from the PATH of any machine whose node comes from nvm.
      ? `\n\n[SLACK] Close the loop — post a reply to channel ${slack.channel} thread ${slack.thread_ts} via:\n  "$HIVE_NODE" "${slackReplyScriptPath()}" --channel ${slack.channel} --thread ${slack.thread_ts} --text "<your message>"`
      : '';
    hive.send({ to: 'god', act: 'inform', subject, body: body + slackLine }, 'ephemeral-worker');
  } catch (e) {
    console.error('[worker] informGod failed:', e);
  }
}

/** Gated worktree teardown for an ephemeral worker: remove it ONLY when it holds no
 *  unintegrated work; otherwise leave it (and its branch) in place and ping god, the
 *  sole integrator. Async + best-effort; on any uncertainty it KEEPS the worktree
 *  (fail-safe — never auto-discard possibly-valuable work). */
async function finalizeWorkerWorktree(wtPath: string, origCwd: string, worker: WorkerRec): Promise<void> {
  try {
    const work = await worktreeHasUnintegratedWork(wtPath, worker.baseBranch);
    if (work.keep) {
      console.warn(`[worker] PRESERVING worktree with unintegrated work: ${wtPath} (${work.detail})`);
      // Track it so the GC sweep can reclaim it (+ scratch dir) once integrated —
      // the worker is gone from liveWorkers by now, so its identity lives here.
      preservedWorktrees.set(wtPath, {
        workerId: worker.workerId, wtPath, origCwd, baseBranch: worker.baseBranch,
        scratchDir: workerScratchDir(worker.workerId), slack: worker.slack, preservedAt: Date.now()
      });
      informGod(
        `[worker worktree preserved] ${worker.workerId}`,
        `Ephemeral worker ${worker.workerId} ended but its worktree holds unintegrated work, so it was NOT auto-removed (you are the sole integrator).\n`
        + `Worktree: ${wtPath}\nBranch: ${work.branch}\nState: ${work.detail}\n`
        + `Review/merge it — it will be auto-reclaimed once its work lands in ${worker.baseBranch}, or remove it now with: git -C "${origCwd}" worktree remove "${wtPath}"`,
        worker.slack
      );
      return;
    }
    const r = await removeWorktree(origCwd, wtPath);
    if (!r.ok) { console.error('[worker] removeWorktree failed:', r.error); return; }
    // Worktree is gone (clean/integrated at teardown), but DEFER its scratch-dir
    // cleanup to the throttled GC sweep rather than deleting it synchronously here:
    // HIVE_ROOT/agents/<id> holds the worker's memory.md and the MemPalace miner
    // ingests it asynchronously, so an immediate delete can beat the miner and
    // permanently lose the worker's durable notes from the shared palace. Register
    // it (its worktree path is now absent) so the sweep's path-gone branch reclaims
    // the scratch after a window — same throttled path the preserved case uses.
    preservedWorktrees.set(wtPath, {
      workerId: worker.workerId, wtPath, origCwd, baseBranch: worker.baseBranch,
      scratchDir: workerScratchDir(worker.workerId), slack: worker.slack, preservedAt: Date.now()
    });
  } catch (e) {
    console.error('[worker] finalizeWorkerWorktree threw (worktree left in place):', e);
  }
}

/** The hive scratch dir for a worker (its inbox/outbox/memory): HIVE_ROOT/agents/<id>.
 *  Null when there's no hive root. */
function workerScratchDir(workerId: string): string | null {
  const root = hive.root();
  return root ? join(root, 'agents', workerId) : null;
}

/** Best-effort removal of a worker's scratch (hive agent) dir. Guarded to ONLY ever
 *  delete a path that resolves to exactly HIVE_ROOT/agents/<workerId> and never a
 *  still-live worker — so a crafted/mismatched id can't escape the agents root. */
function removeWorkerScratch(workerId: string): void {
  if (liveWorkers.has(workerId)) return; // never wipe a live worker's mailbox
  const dir = workerScratchDir(workerId);
  const root = hive.root();
  if (!dir || !root) return;
  const agentsRoot = join(root, 'agents');
  // Path-safety: the resolved dir must sit directly under agents/ with basename == id.
  if (resolve(dir) !== join(resolve(agentsRoot), basename(dir)) || basename(dir) !== workerId) return;
  try { rmSync(dir, { recursive: true, force: true }); }
  catch (e) { console.error('[worker] removeWorkerScratch failed:', e); }
}
// A natural PTY exit must run the same teardown as an explicit kill — EXCEPT when
// the PTY was the missing-CLI installer: a clean exit there means the engine CLI was
// just installed, so auto restart-and-continue by re-running the SAME spawn into the
// SAME pty/window (no user click). Provider-agnostic. Idempotent by construction: the
// relaunch carries `noAutoInstall`, so the installer can never fire (let alone loop) a
// second time — a binary that's somehow still missing just spawns and exits normally.
ptyManager.setExitHandler((id, exitCode) => {
  const pending = pendingInstallRelaunch.get(id);
  if (pending) {
    pendingInstallRelaunch.delete(id);
    if (exitCode === 0) {
      // Re-arm the renderer's pooled terminal (clear the "process exited" line +
      // re-enable input) so the freshly-spawned CLI paints onto a clean, typeable
      // grid, then re-run the normal spawn — which now finds the installed binary.
      const wc = (pending.owner && !pending.owner.isDestroyed()) ? pending.owner : liveWebContents();
      try { wc?.send(`pty:relaunch:${id}`); } catch { /* window gone */ }
      void spawnAgentCore({ ...pending.opts, noAutoInstall: true }, pending.owner);
      return; // an install PTY has no agent/worktree to tear down
    }
    // Non-zero exit = install failed; leave its honest manual-fix message on screen.
  }
  teardownPty(id);
});

/** Keep the system from suspending the harness while agents are running.
 *  Windows Modern Standby suspends desktop apps (and their child `claude`
 *  processes!) shortly after the display sleeps/locks — the whole hive froze
 *  mid-turn until unlock. `prevent-app-suspension` blocks exactly that while
 *  still letting the display turn off and the session lock. Held only while at
 *  least one PTY is alive, so an idle harness doesn't pin a laptop awake.
 *
 *  Opt-in `config.strongKeepalive` escalates to `prevent-display-sleep`, which on
 *  macOS ALSO blocks true system sleep (lid-close/idle) so timers & PTYs keep
 *  firing on time while away — at a battery cost. The default ('prevent-app-
 *  suspension') still lets the Mac truly sleep; we survive that and catch up once
 *  on resume (see onSystemResume). Re-evaluated on every call so toggling the
 *  flag while agents run swaps the blocker mode live. */
type KeepAwakeMode = 'prevent-app-suspension' | 'prevent-display-sleep';
let keepAwakeId: number | null = null;
let keepAwakeMode: KeepAwakeMode | null = null;
function syncKeepAwake(): void {
  const live = ptyManager.list().length > 0;
  const desired: KeepAwakeMode | null = live
    ? (readConfig().strongKeepalive ? 'prevent-display-sleep' : 'prevent-app-suspension')
    : null;
  if (desired === keepAwakeMode) return; // no change — avoid stop/start churn + log spam
  // Tear down the current blocker (mode change, or going idle with no agents).
  if (keepAwakeId !== null) {
    try { if (powerSaveBlocker.isStarted(keepAwakeId)) powerSaveBlocker.stop(keepAwakeId); } catch { /* noop */ }
    keepAwakeId = null;
  }
  keepAwakeMode = desired;
  if (desired) {
    keepAwakeId = powerSaveBlocker.start(desired);
    console.log(`[power] keep-awake ON (${desired}) — agents running`);
  } else {
    console.log('[power] keep-awake off — no agents');
  }
}

/** A mission's live scheduler handles: the initial `setTimeout` that waits out
 *  the time remaining until its next due fire, and the steady `setInterval`
 *  armed once it has fired. Both are tracked so shutdown can clear whichever is
 *  pending. */
interface MissionTimer {
  timeout?: NodeJS.Timeout;
  interval?: NodeJS.Timeout;
}

/** Active scheduler timers keyed by mission id. */
const missionTimers = new Map<string, MissionTimer>();

/** Clear and forget every armed mission timer (both the setTimeout and the
 *  setInterval handle). Safe to call from syncMissions and from shutdown
 *  teardown so a tick never fires into half-torn-down services. */
function clearMissionTimers(): void {
  for (const t of missionTimers.values()) {
    if (t.timeout) clearTimeout(t.timeout);
    if (t.interval) clearInterval(t.interval);
  }
  missionTimers.clear();
}

/** Rebuild the scheduler from persisted config: clear every existing timer,
 *  then arm each enabled mission honoring its lastFiredAt — a setTimeout for the
 *  time remaining until its next due fire, which then settles into a steady
 *  interval. Each tick dispatches the mission to its target agent and stamps
 *  lastFiredAt back into config. Called on boot (after the router starts) and
 *  after every missions:save. */
function syncMissions(): void {
  clearMissionTimers();
  const missions = readConfig().missions ?? [];
  for (const m of missions) {
    if (!m.enabled || !(m.intervalMs > 0)) continue;
    // Heartbeat (Lane A #1) opts out of the fixed setInterval and self-reschedules
    // with an adaptive cadence. Registered into the same missionTimers map so
    // clearMissionTimers() tears it down identically on quit/reset.
    if (m.kind === 'heartbeat') { armHeartbeat(m); continue; }
    const fire = (): void => {
      try {
        // A 'compact' maintenance mission (maint-1) is compaction-ONLY: it carries
        // no dispatch body/target, so skip the hive.send and just fire auto-compact.
        // Gate on `kind!=='compact'` ALONE — that already excludes the compact mission;
        // we deliberately do NOT add `&& m.body`, so other (dispatch) missions keep
        // their prior behaviour, including the historical empty-body send (Pam N1).
        if (m.kind !== 'compact' && hive.enabled()) {
          hive.send({ to: m.to, act: 'request', subject: m.label, body: m.body }, 'scheduler');
        }
        // Auto-compact: do NOT jam /compact into busy terminals. Hand it to the
        // renderer, which queues a /compact per agent (deduped — never two at
        // once) and delivers it only when that agent goes idle (its drain loop),
        // so a working agent compacts between steps, never mid-step.
        //
        // The CADENCE now belongs to the context trigger, not to a mission — but
        // the legacy per-mission `autoCompact` flag keeps working, routed through
        // the same emit so there is exactly ONE path from main to the renderer.
        // It carries the context trigger's current rule so a mission-driven
        // compaction obeys the same pressure thresholds as a trigger-driven one.
        if (m.autoCompact || m.kind === 'compact') {
          emitContextTrigger('compact', contextRule('compact'));
        }
        const current = readConfig().missions ?? [];
        const next = current.map((x) =>
          x.id === m.id ? { ...x, lastFiredAt: Date.now() } : x
        );
        writeConfig({ missions: next });
        // Let the SCHEDULES panel refresh its "last fired" without a reload (#2.3).
        try { liveWebContents()?.send('missions:updated'); } catch { /* window gone */ }
      } catch (e) {
        console.error('[scheduler] mission', m.id, e);
      }
    };
    // Honor lastFiredAt so a partially-elapsed interval is not restarted from
    // zero on reboot or when an unrelated mission is edited: wait only the time
    // remaining until the next due fire, then settle into a steady interval.
    const remaining = Math.max(0, m.intervalMs - (Date.now() - (m.lastFiredAt ?? 0)));
    const entry: MissionTimer = {};
    entry.timeout = setTimeout(() => {
      fire();
      entry.interval = setInterval(fire, m.intervalMs);
    }, remaining);
    missionTimers.set(m.id, entry);
  }
}

// ─── Context trigger (auto-compact / auto-clear own their own timers) ────────
// Compaction used to ride on a mission (`compact-maintenance`), which meant the
// operator had TWO competing controls for one behaviour — a schedule with an
// interval and a trigger with a cadence. The mission is retired (see the
// retirement migration in ensureDefaultMissions); these timers are the single
// remaining source of scheduled context maintenance.
//
// Main owns only the CADENCE. The pressure gate (`minContextPct`) needs each
// agent's live context usage, which only the renderer has, so the whole rule
// rides along in the event and the renderer decides which agents actually get
// the command. That split is why the payload carries the rule rather than a bare
// "go" signal.

/** Timers for the two halves, keyed by action. Same two-phase shape as
 *  `missionTimers` (a setTimeout for the remaining time, then a steady interval)
 *  so a partially-elapsed cadence survives a re-arm. */
const contextTimers = new Map<'compact' | 'clear', MissionTimer>();

/** `ContextRule` has no `lastFiredAt` (unlike `ScheduledMission`), so the last-run
 *  instants live in the durable kv store instead. Without them every re-arm —
 *  boot, a settings edit, a wake from sleep — would restart a 2h cadence from
 *  zero, and an operator who edits the rule twice a day would never see it fire. */
const CONTEXT_LAST_RUN_KV_KEY = 'triggers.context.lastRun';
let contextLastRun: Record<string, number> | null = null;

function contextRunMap(): Record<string, number> {
  if (!contextLastRun) {
    try { contextLastRun = persist.getKv<Record<string, number>>(CONTEXT_LAST_RUN_KV_KEY) ?? {}; }
    catch { contextLastRun = {}; }
  }
  return contextLastRun;
}

/** When the rule last ran. An UNRECORDED half is stamped NOW rather than read as
 *  the epoch: `remaining` would otherwise clamp to 0 and compact every terminal
 *  the instant the app boots. It is the same trap `ensureDefaultMissions` avoids
 *  by stamping `lastFiredAt` when it seeds a mission — a first launch should wait
 *  a full cadence, not open with an interruption. */
function contextLastRunAt(action: 'compact' | 'clear'): number {
  const map = contextRunMap();
  const v = map[action];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return stampContextRun(action);
}

function stampContextRun(action: 'compact' | 'clear'): number {
  const map = contextRunMap();
  const at = Date.now();
  map[action] = at;
  try { persist.setKv(CONTEXT_LAST_RUN_KV_KEY, map); } catch { /* DB best-effort */ }
  return at;
}

/** The live rule for one half, deep-filled. `readConfig` already fills both
 *  halves, so the default is only a belt-and-braces fallback. */
function contextRule(action: 'compact' | 'clear'): ContextRule {
  return readConfig().contextTrigger?.[action] ?? DEFAULT_CONTEXT_TRIGGER[action];
}

/** Clear and forget both context timers (setTimeout + setInterval handles). */
function clearContextTimers(): void {
  for (const t of contextTimers.values()) {
    if (t.timeout) clearTimeout(t.timeout);
    if (t.interval) clearInterval(t.interval);
  }
  contextTimers.clear();
}

/** Ask the renderer to run one half of the context trigger.
 *
 *  Both callers funnel through here — the legacy per-mission `autoCompact` flag
 *  and the context trigger's own timer — so there is exactly one path from main
 *  to the renderer for each action. */
function emitContextTrigger(action: 'compact' | 'clear', rule: ContextRule): void {
  try { liveWebContents()?.send('trigger:context', { action, rule }); } catch { /* window gone */ }
  // TRANSITIONAL ALIAS: the renderer still carries the pre-Triggers
  // `mission:autoCompact` listener as a fallback. Both fire for compact until
  // every consumer has moved to `trigger:context`; then this line goes.
  if (action === 'compact') {
    try { liveWebContents()?.send('mission:autoCompact'); } catch { /* window gone */ }
  }
}

/** (Re)arm both context timers from persisted config. Clear-then-arm, so calling
 *  it after a settings change, on boot, or on wake from sleep can never stack
 *  duplicates. Honors elapsed-time-since-last-run exactly like mission arming:
 *  an overdue rule fires ONCE and then settles into its steady cadence. */
function syncContextTriggers(): void {
  clearContextTimers();
  for (const action of ['compact', 'clear'] as const) {
    const rule = contextRule(action);
    if (!rule.enabled || !(rule.everyMs > 0)) continue;
    const fire = (): void => {
      try {
        stampContextRun(action);
        // Re-read: the operator may have edited the message/thresholds since the
        // timer was armed, and the renderer should act on what's current.
        emitContextTrigger(action, contextRule(action));
      } catch (e) {
        console.error('[triggers] context', action, e);
      }
    };
    const remaining = Math.max(0, rule.everyMs - (Date.now() - contextLastRunAt(action)));
    const entry: MissionTimer = {};
    entry.timeout = setTimeout(() => {
      fire();
      entry.interval = setInterval(fire, rule.everyMs);
    }, remaining);
    contextTimers.set(action, entry);
  }
}

/** Startup migration (#57/#58): archive every agent entry that is `archived:false`
 *  but has NO live PTY. This runs in bootstrapHiveServices, BEFORE the renderer can
 *  respawn anything, so at this point NO agent owns a PTY — every `archived:false`
 *  entry is therefore a stale carry-over from a prior session that quit/crashed
 *  WITHOUT archiving (e.g. the pre-acc13a3 'assistant' Dwight entry). Left as-is
 *  they have no live PTY, so the breaker beat steers them and the steer bounces to
 *  GOD as a requires_reply GOD can't clear → inbox flood.
 *
 *  "No live PTY" = ptyForAgent(id) === undefined (ptyToAgent is populated only at
 *  spawn and pruned on teardown). God is never archived. A user's real agents are
 *  unaffected: the "restore team" flow respawns them through ensureAgent, which
 *  re-clears `archived` — restorability does not depend on the archived flag. */
function archiveOrphanedAgents(): void {
  if (!hive.enabled()) return;
  try {
    const reg = hive.registry();
    for (const [id, a] of Object.entries(reg.agents)) {
      if (a.archived) continue;
      if (id === reg.godId) continue;        // god is never archived
      if (ptyForAgent(id)) continue;         // has a live PTY → genuinely active
      hive.setArchived(id, true);            // stale archived:false orphan → archive
      console.log('[migration] archived orphaned agent (no live PTY):', id);
    }
  } catch (e) {
    console.error('[migration] archiveOrphanedAgents failed:', e);
  }
}

/** One-time migration: ensure the built-in hourly ops standup exists for installs
 *  that predate it. Guarded by `opsStandupSeeded` so a user who later deletes the
 *  mission doesn't get it re-added on every boot. Stamps lastFiredAt = now so the
 *  first standup waits a full interval instead of firing (and compacting every
 *  terminal) immediately on launch. */
function ensureDefaultMissions(): void {
  const cfg = readConfig();
  if (!cfg.opsStandupSeeded) {
    const missions = cfg.missions ?? [];
    const has = missions.some((m) => m.id === OPS_STANDUP_MISSION.id);
    writeConfig({
      missions: has ? missions : [...missions, { ...OPS_STANDUP_MISSION, lastFiredAt: Date.now() }],
      opsStandupSeeded: true
    });
  }
  // Seed the built-in heartbeat (Lane A #1) once. Shipped DISABLED, so it just
  // appears in the SCHEDULES panel for the user to turn on; lastFiredAt = now so
  // it doesn't fire on the very first launch after a user enables it.
  const cfg2 = readConfig();
  if (!cfg2.heartbeatSeeded) {
    const missions = cfg2.missions ?? [];
    const has = missions.some((m) => m.id === HEARTBEAT_MISSION.id);
    writeConfig({
      missions: has ? missions : [...missions, { ...HEARTBEAT_MISSION, lastFiredAt: Date.now() }],
      heartbeatSeeded: true
    });
  }

  // maint-1 RETIREMENT: `compact-maintenance` is no longer a mission. Scheduled
  // compaction is now the CONTEXT TRIGGER's job, so the operator has exactly one
  // control (a cadence + a pressure gate + an editable message) instead of two
  // that could disagree — a mission saying "hourly" while the trigger said "2h"
  // was a real, unresolvable conflict.
  //
  // The carry-over preserves the operator's decisions: whether compaction was ON
  // and how often. It runs at most once per install, and its guard is the
  // mission's own ABSENCE — nothing seeds `compact-maintenance` any more, so once
  // this has removed it there is nothing left to carry and a later hand-edit of
  // the trigger can never be clobbered. That keeps the `*Seeded` convention's
  // promise (exactly once, ever) without a config flag that would only ever be
  // read here; `compactMaintenanceSeeded` is left set so nothing re-seeds it.
  const cfg3 = readConfig();
  const missions3 = cfg3.missions ?? [];
  const retiring = missions3.find((m) => m.id === COMPACT_MAINTENANCE_MISSION.id);
  if (retiring) {
    const current = cfg3.contextTrigger ?? DEFAULT_CONTEXT_TRIGGER;
    writeConfig({
      missions: missions3.filter((m) => m.id !== COMPACT_MAINTENANCE_MISSION.id),
      contextTrigger: {
        ...current,
        compact: {
          ...current.compact,
          enabled: retiring.enabled,
          // A hand-tuned interval is a decision; only a missing/absurd one falls
          // back to whatever the trigger already carries.
          everyMs: retiring.intervalMs > 0 ? retiring.intervalMs : current.compact.everyMs
        }
      },
      compactMaintenanceSeeded: true
    });
    // …and its elapsed time, so retiring the mission mid-cycle doesn't restart a
    // 2h cadence from zero (the timers honour last-run exactly as arming did).
    if (typeof retiring.lastFiredAt === 'number' && retiring.lastFiredAt > 0) {
      const map = contextRunMap();
      map.compact = retiring.lastFiredAt;
      try { persist.setKv(CONTEXT_LAST_RUN_KV_KEY, map); } catch { /* DB best-effort */ }
    }
    console.log('[triggers] retired the compact-maintenance mission into contextTrigger.compact',
      `(enabled: ${retiring.enabled}, everyMs: ${retiring.intervalMs})`);
  }

  // autoCompact RETIREMENT: the flag above was only ever half-removed. Retiring
  // `compact-maintenance` left `autoCompact: true` sitting on the ops standup, so
  // a default install still asked for compaction on TWO cadences — hourly from the
  // standup, 2-hourly from the trigger — which is precisely the disagreement that
  // retirement claims to have ended. (config.ts even documented a migration that
  // strips this; it did not exist.)
  //
  // Strip it wherever it survives. This is a pure de-duplication, not a behaviour
  // change: contextTrigger.compact still runs, still on the user's own cadence and
  // pressure gate, and it is what actually performed every one of these
  // compactions already — both paths have called emitContextTrigger since Triggers
  // landed. Idempotent, so it costs one no-op scan per boot once clean.
  const cfg4 = readConfig();
  const missions4 = cfg4.missions ?? [];
  if (missions4.some((m) => m.autoCompact)) {
    writeConfig({
      missions: missions4.map(({ autoCompact, ...rest }) => {
        void autoCompact;
        return rest;
      })
    });
    console.log('[triggers] dropped the legacy per-mission autoCompact flag —',
      'contextTrigger.compact is now the only schedule that compacts');
  }
}

// ─── Heartbeat (Lane A #1) + circuit-breaker beat (#6.6b) ────────────────────

/** Is the floor quiet? Derived ONLY from signals the main process owns or can
 *  stat — log.jsonl mtime (the master signal: every routed msg/drain/spawn/task
 *  append touches it), each agent's inbox + outbox/.sent mtimes, and every live
 *  PTY's lastOutputAt (an agent printing/thinking counts as activity). Crucially
 *  NOT registry.status, which is written 'idle' once at spawn and never
 *  transitions in main — reading it would see the floor quiet forever. */
function isFloorQuiet(thresholdMs: number): boolean {
  const root = hive.root();
  if (!root) return false;
  const times: number[] = [];
  const pushMtime = (p: string): void => { try { times.push(statSync(p).mtimeMs); } catch { /* missing */ } };
  pushMtime(join(root, 'log.jsonl'));
  const agentsDir = join(root, 'agents');
  if (existsSync(agentsDir)) {
    for (const id of readdirSync(agentsDir)) {
      pushMtime(join(agentsDir, id, 'inbox'));
      pushMtime(join(agentsDir, id, 'outbox', '.sent'));
    }
  }
  for (const t of ptyManager.list()) times.push(t.lastOutputAt);
  if (times.length === 0) return false; // nothing to judge → don't fire
  return Date.now() - Math.max(...times) > thresholdMs;
}

/** Newest coordination-file mtime for one agent (inbox + inbox/.done, outbox +
 *  outbox/.sent, memory.md) — FILES only, deliberately excluding PTY output, so
 *  "no-progress" means "not coordinating" even while the agent is busy printing
 *  tokens. inbox/.done and the outbox dir count because handling mail (moving a
 *  message to .done, drafting an outbox message) IS coordination — without them
 *  an inbox-ack turn reads as no-progress (issue #109's second trigger). */
function lastCoordinationAt(agentId: string): number {
  const root = hive.root();
  if (!root) return 0;
  const times: number[] = [0];
  const pushMtime = (p: string): void => { try { times.push(statSync(p).mtimeMs); } catch { /* missing */ } };
  const dir = join(root, 'agents', agentId);
  pushMtime(join(dir, 'inbox'));
  pushMtime(join(dir, 'inbox', '.done'));
  pushMtime(join(dir, 'outbox'));
  pushMtime(join(dir, 'outbox', '.sent'));
  pushMtime(join(dir, 'memory.md'));
  return Math.max(...times);
}

/** PTY id owning a given agent id, or undefined. */
function ptyForAgent(agentId: string): string | undefined {
  for (const [ptyId, a] of ptyToAgent) if (a === agentId) return ptyId;
  return undefined;
}

/** "Stuck" = some worker's PTY is actively printing (recent output) while its
 *  coordination files have gone stale — working-but-not-coordinating. Tightens
 *  the heartbeat cadence so we notice a wedged agent sooner. */
function looksStuck(windowMs: number): boolean {
  const reg = hive.registry();
  const now = Date.now();
  for (const [id, a] of Object.entries(reg.agents)) {
    if (a.archived || id === reg.godId) continue;
    const ptyId = ptyForAgent(id);
    if (!ptyId) continue;
    const idle = ptyManager.idleFor(ptyId) ?? Infinity;
    if (idle < 15_000 && now - lastCoordinationAt(id) > windowMs) return true;
  }
  return false;
}

/** Bounded digest for god — paths + counts, never full files (reference-passing,
 *  #6.2). A few hundred tokens at most. */
function buildHeartbeatDigest(quietMs: number, actionable = 0): string {
  const reg = hive.registry();
  const active = Object.entries(reg.agents).filter(([id, a]) => !a.archived && id !== reg.godId);
  const names = active.map(([, a]) => a.name).join(', ') || '—';
  const boardHead = hive.board().split('\n').slice(0, 10).join('\n').trim();
  const log = hive.logTail(8).map((e) => { try { return JSON.stringify(e); } catch { return ''; } }).filter(Boolean).join('\n');
  const withInbox = active.filter(([id]) => hive.inbox(id).length > 0).map(([, a]) => a.name);
  // When real agent/human mail is waiting, lead with an explicit call-to-action
  // instead of the "quiet" line — this beat fired BECAUSE of unread actionable
  // inbox, not because the floor went quiet, and god must read it now.
  const header = actionable > 0
    ? `Floor heartbeat — ${actionable} actionable inbox message(s) awaiting you (worker/human mail). Drain your inbox NOW and act on them.`
    : `Floor heartbeat — quiet ~${Math.round(quietMs / 60000)}m.`;
  return [
    header,
    `Active agents (${active.length}): ${names}.`,
    withInbox.length ? `Undrained inbox: ${withInbox.join(', ')}.` : 'No undrained inboxes.',
    '',
    'Board (head):',
    boardHead || '(empty)',
    '',
    'Recent log:',
    log || '(none)',
    '',
    'Re-engage anyone stalled or blocked and keep the board accurate — or rest if the work is genuinely done.'
  ].join('\n');
}

/** Senders whose mail is the scheduler's OWN noise (heartbeat beats, ops-standup
 *  via 'scheduler', breaker steers, generic 'system') — never a reason to wake
 *  god. Everything else (a worker agent id, 'webhook', a human reply) is real
 *  mail god must act on. Kept narrow so any future real sender counts by default. */
const SYSTEM_SENDERS = new Set(['heartbeat', 'scheduler', 'breaker', 'system']);

/** Count of UNREAD actionable messages in god's inbox — real agent/human mail,
 *  excluding the scheduler's own beats. Drives an inbox-aware re-engage so a
 *  worker's reply (or a human answer) doesn't sit unread while the floor is busy:
 *  the floor-quiet gate alone misses that case — any active agent keeps the floor
 *  "loud", so god was never re-engaged until everything else went idle. */
function godActionableInboxCount(): number {
  try {
    const godId = hive.registry().godId;
    if (!godId) return 0;
    return hive.inbox(godId).filter((m) => !SYSTEM_SENDERS.has(m.from)).length;
  } catch { return 0; }
}

/** Re-engage a quiet floor: drop a durable digest into god's inbox. We never
 *  type directly into god's PTY here — if he's busy that would jam mid-step. The
 *  inbox message is delivered by the renderer's busy-aware inbox-wake (it nudges
 *  god to read his inbox only once he's idle), so the heartbeat defers around a
 *  working god instead of interrupting him. */
function reengageGod(digest: string): void {
  if (!hive.enabled()) return;
  hive.send({ to: 'god', act: 'request', subject: 'Heartbeat', body: digest }, 'heartbeat');
}

/** A native toast for breaker constrain/stop, gated on the notifications setting. */
function breakerToast(title: string, body: string): void {
  if (!readConfig().notifications) return;
  try { if (Notification.isSupported()) new Notification({ title, body }).show(); }
  catch { /* unsupported platform */ }
}

/** Latest repo-progress observation per agent from the async worktree sampler.
 *  Read by the NEXT breaker beat (the beat never awaits git). */
const lastRepoProgress = new Map<string, { obs: RepoProgress; runtimeId: string | undefined }>();
/** Read-and-delete an agent's latest repo-progress observation (consume-once). A
 *  fresh async sample re-populates it before the next beat; a skipped/failed sample
 *  leaves it absent so the beat correctly sees 'unknown' instead of replaying stale
 *  stall evidence (Codex R2 P2). The runtime is RE-VERIFIED at consume time (Codex R2
 *  round-2 P2): if the agent was replaced between the sample writeback and this beat,
 *  the predecessor's observation is dropped so it can't steer the successor. */
function consumeRepoProgress(id: string): RepoProgress {
  const v = lastRepoProgress.get(id);
  if (v === undefined) return 'unknown';
  lastRepoProgress.delete(id);
  if (v.runtimeId !== undefined) {
    const ptyId = ptyForAgent(id);
    const liveRt = ptyId ? ptyToRuntime.get(ptyId) : undefined;
    if (liveRt !== undefined && liveRt !== v.runtimeId) return 'unknown'; // replaced → drop
  }
  return v.obs;
}
/** True while a repo-progress sample is in flight — single-flight across beats so a
 *  slow/locked repo can't stack overlapping git fleets. */
let repoSampleInFlight = false;

/** Fire an async worktree-fingerprint sample for the given agents and stash the
 *  results for the next beat. Never throws; never blocks the beat. Skips entirely
 *  when the mutation-stall arm is effectively disabled (mutationStallLimit <= 0),
 *  so a user who turns it off pays zero git cost. */
async function sampleRepoProgress(agentIds: string[]): Promise<void> {
  if (repoSampleInFlight) return;                     // single-flight across beats
  const cb = readConfig().circuitBreaker ?? {};
  if (cb.enabled === false) return;                   // breaker off → no git
  if (typeof cb.mutationStallLimit === 'number' && cb.mutationStallLimit <= 0) return; // arm off
  const reqs: { agentId: string; root: string; runtimeId?: string }[] = [];
  for (const id of agentIds) {
    const root = hive.getAgent(id)?.cwd;
    if (!root) continue;                              // no cwd → cannot fingerprint
    const ptyId = ptyForAgent(id);
    reqs.push({ agentId: id, root, runtimeId: ptyId ? ptyToRuntime.get(ptyId) : undefined });
  }
  if (reqs.length === 0) return;
  repoSampleInFlight = true;
  try {
    const results = await progressTracker.sample(reqs);
    for (const r of results) {
      // Reject a result whose runtime no longer owns the agent: if the agent exited
      // or was replaced while its git sample was in flight, writing the old runtime's
      // observation back under the reused id would let a predecessor's stall steer
      // its successor (Codex R2 P2). undefined runtime (unlabelled) is accepted.
      if (r.runtimeId !== undefined) {
        const ptyId = ptyForAgent(r.agentId);
        const liveRt = ptyId ? ptyToRuntime.get(ptyId) : undefined;
        if (liveRt !== undefined && liveRt !== r.runtimeId) continue; // stale → drop
      }
      // Store the runtime WITH the observation so consumeRepoProgress can re-verify
      // ownership at beat time (the agent may be replaced in the interim).
      lastRepoProgress.set(r.agentId, { obs: r.repoProgress, runtimeId: r.runtimeId });
    }
  } catch { /* measurement is best-effort; the arm just stays 'unknown' */ }
  finally { repoSampleInFlight = false; }
}

/** One circuit-breaker beat: pull a fresh usage sample per active agent, append
 *  it to the durable cost ledger (the SOLE durable cost store), tick the breaker,
 *  emit each BreakerState on control:breakerState (Seam 2), and enforce any
 *  escalation. God is in the LEDGER (cost visibility) but NOT the breaker inputs
 *  (the heartbeat manages god; we never auto-steer/kill the orchestrator). */
function runBreakerBeat(progressWindowMs: number): void {
  if (!hive.enabled()) return;
  const reg = hive.registry();
  const now = Date.now();
  const inputs: BreakerInput[] = [];
  for (const [id, a] of Object.entries(reg.agents)) {
    if (a.archived) continue;
    // #57/#58: skip assistant + orphaned shells. The breaker must only evaluate
    // live, real agents. An assistant entry (e.g. the pre-acc13a3 headless
    // 'Dwight') or any orphaned entry left archived:false with NO live PTY would
    // otherwise be steered, and that steer bounces to GOD as a requires_reply GOD
    // can't clear → inbox flood. ptyForAgent(id) === undefined means no live PTY.
    // God is exempt from this orphan check (it keeps its own flow + the godId skip
    // below) so its ledger row is unaffected. Live real agents always own a PTY
    // (ptyToAgent is set at spawn), so their breaker behavior is unchanged.
    if (a.isAssistant) continue;
    if (id !== reg.godId && !ptyForAgent(id)) continue;
    const sample = usageProvider.getAgentUsage(id);
    // #56: only append a ledger row for a LIVE session sample. A dead/orphaned
    // agent with a frozen transcript still yields a sample via the transcript
    // fallback, but with an EMPTY sessionId (aggregateLive returns null → no live
    // OTel session). Appending it every ~30s rewrote the identical row forever
    // (2,417 dupes observed). A truthy sessionId is set only by a live session
    // (aggregateLive picks the most-recent live session id), so this gates on
    // "is there a live session" without changing any live-agent behavior.
    if (sample?.sessionId) hive.appendCostLedger(sample); // ledger covers everyone incl. god
    if (id === reg.godId) continue;            // breaker skips god
    // Progress = fresh coordination files OR a recent OTel tool span. The span
    // leg closes the background-work blind spot: subagent/Workflow tool calls
    // never reach the parent session's PostToolUse hook (so the breaker's own
    // distinct-tool clock stays stale) but their spans DO flow through the
    // collector under this agent's id — an idle parent supervising a hard-
    // working background fleet is progressing, not wedged. Observed live: the
    // one residual no-progress false positive after the #109 fixes.
    const spans = telemetry.getSpans(id);
    const lastSpanAt = spans.length ? spans[spans.length - 1].ts : 0;
    inputs.push({
      agentId: id,
      sample,
      progressing: now - lastCoordinationAt(id) < progressWindowMs || now - lastSpanAt < progressWindowMs,
      // Fold in the PRIOR beat's repo-progress observation (see below). Using the
      // previous sample keeps the beat NON-BLOCKING — git never runs on the beat's
      // critical path. CONSUME-ONCE (Codex R2 P2): read-and-delete so each async
      // sample feeds the arm exactly once. If the next sample is skipped (still in
      // flight / single-flighted) or throws, this beat sees 'unknown' — the arm does
      // NOT re-consume a stale `unchanged_after_mutation` and inflate the stall count
      // with no new mutation attempt. Absent (first beat) ⇒ 'unknown' ⇒ no arm.
      repoProgress: consumeRepoProgress(id)
    });
  }
  // Kick off THIS beat's async worktree sampling for the same eligible agents,
  // WITHOUT awaiting it — results land in `lastRepoProgress` for the NEXT beat. This
  // decouples git latency (and any slow/locked repo) from the breaker cadence and the
  // Electron main thread. Dedup by root happens inside the tracker (single-flight).
  void sampleRepoProgress(inputs.map((i) => i.agentId));
  for (const d of breaker.tick(inputs, now)) {
    try { liveWebContents()?.send('control:breakerState', d.state); } catch { /* window gone */ }
    if (d.action === 'none') continue;
    const name = reg.agents[d.state.agentId]?.name ?? d.state.agentId;
    const reason = d.state.reason;
    if (d.action === 'steer') {
      hive.send({ to: d.state.agentId, act: 'request', subject: 'Circuit breaker: steer',
        body: `Automated guardrail: ${reason}. Re-check your approach — if you're looping or stuck, STOP repeating, summarize what you've tried, and ask god for direction.` }, 'breaker');
    } else if (d.action === 'constrain') {
      hive.send({ to: d.state.agentId, act: 'request', subject: 'Circuit breaker: constrain',
        body: `Automated guardrail escalated: ${reason}. Stop active work now: switch to read-only/plan, write a short plan of your next step, and send it to god for sign-off BEFORE running more tools.` }, 'breaker');
      breakerToast(`${name} constrained`, reason);
    } else if (d.action === 'stop') {
      const ptyId = ptyForAgent(d.state.agentId);
      if (ptyId) { try { ptyManager.kill(ptyId); } catch { /* already gone */ } teardownPty(ptyId); }
      breakerToast(`${name} stopped by circuit breaker`, reason);
    }
  }
}

/** Build + write the live fleet snapshot Michael reads (`<hive>/fleet.json`).
 *  Always-on (independent of the heartbeat) since `claude agents` can't see the
 *  hive's sibling sessions. PII-free; never throws (called from a timer). */
function writeFleetSnapshot(): void {
  if (!hive.enabled()) return;
  try {
    const reg = hive.registry();
    const snap = telemetry.snapshot();
    const usageById = new Map(snap.usage.map((u) => [u.agentId, u]));
    const now = Date.now();
    const agents = Object.entries(reg.agents)
      .filter(([, a]) => !a.archived)
      .map(([id, a]) => {
        const u = usageById.get(id);
        const spans = snap.spans[id] ?? [];
        const tokens = u ? u.input + u.output + u.cacheRead + u.cacheCreation : 0;
        return {
          id,
          name: a.name,
          role: a.role ?? (a.isGod ? 'orchestrator' : 'agent'),
          cwd: a.cwd,
          isGod: !!a.isGod,
          breaker: breaker.levelFor(id),
          // Mutation-stall diagnostics (status-only, never file lists/content) so a
          // false positive or a chronic git timeout is diagnosable from fleet.json.
          repoProgress: progressTracker.diagnostics(id).repoProgress,
          fingerprintStatus: progressTracker.diagnostics(id).fingerprintStatus,
          tokens,
          usd: u ? Number(u.usd.toFixed(4)) : 0,
          lastTool: spans.length ? spans[spans.length - 1].tool : null,
          lastActiveSecAgo: u ? Math.round((now - u.ts) / 1000) : null,
          inboxBacklog: hive.inboxBacklog(id)
        };
      });
    hive.writeFleetSnapshot({ ts: now, agents });
  } catch (e) {
    console.error('[fleet] snapshot failed:', e);
  }
}

/** Arm the heartbeat with an adaptive, self-rescheduling cadence (recursive
 *  setTimeout instead of a fixed setInterval). Each beat runs the cost/breaker
 *  pass, re-engages a quiet floor, stamps lastFiredAt, then re-arms: ~base on a
 *  normal beat, base/4 (min 30s) when an agent looks stuck, base*2.5 right after
 *  a re-engage. Registered into missionTimers so shutdown tears it down. */
function armHeartbeat(m: ScheduledMission): void {
  const base = m.intervalMs;
  const quiet = m.quietThresholdMs ?? 300_000;
  const beat = (): void => {
    let next = base;
    try {
      // (the breaker beat + cost ledger now run on their own always-on timer)
      // Re-engage god when the floor is quiet OR when real agent/human mail is
      // waiting in god's inbox — the latter is independent of floor-quiet so a
      // worker's reply doesn't sit unread while other agents keep the floor busy.
      const actionable = godActionableInboxCount();
      if (isFloorQuiet(quiet) || actionable > 0) {
        reengageGod(buildHeartbeatDigest(quiet, actionable));
        next = Math.round(base * 2.5);            // back off after re-engaging
      } else if (looksStuck(quiet)) {
        next = Math.max(30_000, Math.round(base / 4)); // tighten when an agent is wedged
      }
      const cur = readConfig().missions ?? [];
      writeConfig({ missions: cur.map((x) => (x.id === m.id ? { ...x, lastFiredAt: Date.now() } : x)) });
      try { liveWebContents()?.send('missions:updated'); } catch { /* window gone */ }
    } catch (e) {
      console.error('[heartbeat]', e);
    }
    const entry = missionTimers.get(m.id) ?? {};
    entry.timeout = setTimeout(beat, next);
    missionTimers.set(m.id, entry);
  };
  const remaining = Math.max(0, base - (Date.now() - (m.lastFiredAt ?? 0)));
  missionTimers.set(m.id, { timeout: setTimeout(beat, remaining) });
}

/** The live renderer webContents, or null if the window is gone/destroyed.
 *  Anything that emits to the renderer from a timer/socket/child callback must
 *  route through here — during quit the window can be destroyed while those
 *  callbacks are still in flight, and `.send()` on a destroyed webContents
 *  throws "Object has been destroyed" (the main-process crash dialog). */
/** True when `wc` can actually receive a `.send()` RIGHT NOW.
 *  `!isDestroyed()` is NOT sufficient: during a reload/navigation the webContents
 *  object survives but its render frame is disposed and swapped. `.send()` then
 *  throws "Render frame was disposed before WebFrameMain could be accessed" — a
 *  caught-but-noisy error we were logging hundreds of times per run from the
 *  breaker beat timer. `mainFrame` is a live getter that throws once the frame is
 *  gone, so probing it (guarded) is the cheapest reliable liveness check. */
function canSend(wc: Electron.WebContents | undefined | null): wc is Electron.WebContents {
  if (!wc || wc.isDestroyed()) return false;
  try {
    // Accessing `mainFrame` itself throws once the frame is disposed; when it's
    // merely mid-swap, the getter returns a frame whose isDestroyed() is true.
    // Either way we must NOT hand this wc to `.send()`.
    const frame = wc.mainFrame;
    return !!frame && !frame.isDestroyed();
  } catch {
    return false;
  }
}

function liveWebContents(): Electron.WebContents | null {
  const wc = mainWindow?.webContents;
  if (canSend(wc)) return wc;
  // Primary gone (closed/destroyed/frame-disposed): fall back to any other live
  // window so a global event still reaches a renderer instead of being dropped.
  for (const w of allWindows) {
    if (!w.isDestroyed() && canSend(w.webContents)) return w.webContents;
  }
  return null;
}

// ─── Slack webhook server (Slack message → Michael's queue) ──────────────────
/** The running Slack ingestion server, or null when disabled/stopped. */
let slackServer: SlackWebhookServer | null = null;
/** The loopback-only reply endpoint (lets the bundled helper post back to Slack
 *  without ever seeing the bot token). Lifecycle is tied to `slackServer`. */
let slackReplyServer: SlackReplyServer | null = null;
/** Last public tunnel URL handed out — persisted so Settings can re-show the
 *  Request URL after a reopen (Slack reuses it until the server is stopped). */
let lastSlackUrl: string | undefined;

/** AUTONOMOUS REQUEST PROTOCOL — built PER MESSAGE (not a static const) so it can
 *  embed the request's concrete `channel`, `thread_ts`, and the resolved helper
 *  path. Prepended (server-side, authoritatively) to the working instruction god
 *  reads for any Slack-origin request: there is no interactive human at the
 *  keyboard, so god must route fast, delegate WITH the exact reply command (so the
 *  worker posts its real result back into THIS thread itself), stay autonomous,
 *  and only block on enumerated high-severity actions. Prepended to god's PROMPT
 *  only — the human-facing kanban card TITLE stays the user's raw text (the
 *  renderer keeps them split). Trailing space is intentional so the user's message
 *  reads naturally after it. */
function buildAutonomousRequestProtocol(channel: string, threadTs: string, helperPath: string): string {
  return `[AUTONOMOUS REQUEST PROTOCOL — this request arrived via Slack; no interactive human is watching] Handle it under this protocol:
1. ROUTE FAST — triage and hand this to the single most-relevant agent right away. CHECK THE LIVE ROSTER FIRST (active agents in registry.json + their state in fleet.json) and prefer an EXISTING agent that fits — especially when the request names one ("ask Pam…", "have Jim…"): route to that agent and only spawn a new one if none is a sensible fit. Decompose only if it genuinely needs several. Don't sit on it.
2. DELEGATE WITH THE REPLY HANDLE — tell that agent to do the work autonomously AND to post its result back to THIS Slack thread itself when done, using exactly: "$HIVE_NODE" "${helperPath}" --channel ${channel} --thread ${threadTs} --text "<substantive result>" ($HIVE_NODE is the harness's bundled Node, injected into every agent's env — bare "node" is not on the hook/agent PATH on many machines.)
3. AUTONOMOUS EXECUTION — no interactive questions. PAUSE/ask ONLY for high-severity actions: pushing to main or any remote; buying or spawning infrastructure or paid services; deleting an existing repo, file, or folder it did not create. Stay READ-ONLY at critical infrastructure and git-push-type changes unless explicitly approved.
4. DIRECT, SUBSTANTIVE REPLY — the agent posts a real Slack-mrkdwn answer (short *bold* headline + the actual outcome/specifics/links), NEVER a bare "done"/":white_check_mark:".
5. REPORT TO GOD — the agent then tells you (Michael) what it did.
6. ASYNC QUESTIONS — if a decision is genuinely needed, don't block: post the question + numbered OPTIONS to the thread via that reply command, and record {q, options, askedAt (ISO + day & time), thread_ts ${threadTs}} so the threaded human reply correlates back and resumes.
The user's message starts now: `;
}

// ─── Slack done-notifier (Slack-origin task → done → one summary reply) ───────
/** Polls the shared kanban (hive/tasks.json) for Slack-origin tasks that reach
 *  'done' and posts ONE summary reply into the originating thread. Lifecycle is
 *  tied to `slackServer`. OUTBOUND-only: it never touches inbound queue/lanes. */
let slackDoneTimer: ReturnType<typeof setInterval> | null = null;
/** Re-entrancy guard so a slow post can't overlap the next tick. */
let slackDonePolling = false;
/** Task ids already notified — exactly-once across re-reads AND restarts. Lazily
 *  loaded from / persisted to `slackDoneNotifiedPath()`. */
let slackDoneNotified: Set<string> | null = null;
/** Ids already 'done' when the observer started — baselined (never notified) so a
 *  summary only ever fires on a live …→done transition, not on pre-existing dones. */
let slackDoneBaseline: Set<string> | null = null;
/** thread_ts values an agent has ALREADY answered directly via the loopback
 *  `/reply` endpoint. The done-summary poller skips these — the agent's own
 *  substantive reply already landed in-thread, so the poller is a fallback, not a
 *  duplicator (this is what stops the bare/duplicate `:white_check_mark:` posts). */
const directlyRepliedThreads = new Set<string>();

/** Absolute path to the bundled `md-slack-reply.cjs` helper. Packaged: under
 *  `process.resourcesPath` (electron-builder extraResources). Dev: the repo's
 *  `resources/` dir, resolved from the app path. */
function slackReplyScriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'md-slack-reply.cjs')
    : join(app.getAppPath(), 'resources', 'md-slack-reply.cjs');
}

/** W3 — the bundled read-only `skills/` source dir copied into each agent's
 *  `.claude/skills/` at spawn. Same packaged/dev resolution as the helpers above.
 *  Tolerated-missing until lp-manifest (Kevin) populates it (the hive copy is a
 *  no-op on an absent dir). */
function skillsResourceDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'skills')
    : join(app.getAppPath(), 'resources', 'skills');
}

/** Where the helper discovers `{ port, token }` for the loopback endpoint. Kept
 *  under userData (NOT the git repo, NOT mined into MemPalace). */
function slackReplyConfigPath(): string {
  return join(app.getPath('userData'), 'slack-reply.json');
}

/** Ledger of task ids whose done-summary has already been posted. Ids ONLY — no
 *  secret ever lands here. Under userData (out of the repo, out of MemPalace). */
function slackDoneNotifiedPath(): string {
  return join(app.getPath('userData'), 'slack-done-notified.json');
}

/** Directory where downloaded Slack attachments are saved (out of repo, out of MemPalace). */
function slackFilesDir(): string {
  return join(app.getPath('userData'), 'slack-files');
}

/** Per-file download size cap — reject files larger than 10 MB before writing. */
const SLACK_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** Sanitize a Slack filename: keep only the basename, replace non-safe chars,
 *  prefix with a random hex tag to prevent collisions and path-traversal attacks. */
function sanitizeSlackFilename(name: string | undefined, tag: string): string {
  const safe = (typeof name === 'string' && name)
    ? basename(name).replace(/[^\w.\-]/g, '_').replace(/^\.+/, '_').slice(0, 200) || 'file'
    : 'file';
  return `${tag}-${safe}`;
}

/**
 * Download a single Slack private file into slackFilesDir() using the bot token.
 * Returns the local path on success, null on any failure (size limit, network, etc.).
 * The bot token is used only in the Authorization header and is NEVER logged.
 */
function downloadSlackFile(
  file: SlackEventFile,
  botToken: string,
  destDir: string
): Promise<{ path: string; name: string; mimetype: string } | null> {
  return new Promise((resolve) => {
    const tag = randomBytes(4).toString('hex');
    const filename = sanitizeSlackFilename(file.name, tag);
    const destPath = join(destDir, filename);
    const name = file.name ?? filename;
    const mimetype = file.mimetype ?? 'application/octet-stream';

    try {
      mkdirSync(destDir, { recursive: true });
    } catch {
      resolve(null);
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(file.url_private);
    } catch {
      resolve(null);
      return;
    }
    if (urlObj.protocol !== 'https:') { resolve(null); return; }

    const req = httpsRequest(
      { hostname: urlObj.hostname, path: urlObj.pathname + urlObj.search, method: 'GET',
        headers: { authorization: `Bearer ${botToken}` } },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume(); // drain response body
          resolve(null);
          return;
        }
        let written = 0;
        let aborted = false;
        const stream = createWriteStream(destPath);
        res.on('data', (chunk: Buffer) => {
          if (aborted) return;
          written += chunk.length;
          if (written > SLACK_FILE_MAX_BYTES) {
            aborted = true;
            stream.destroy();
            try { unlinkSync(destPath); } catch { /* best-effort cleanup */ }
            res.destroy();
            resolve(null);
            return;
          }
          stream.write(chunk);
        });
        res.on('end', () => {
          if (aborted) return;
          stream.end(() => resolve({ path: destPath, name, mimetype }));
        });
        res.on('error', () => { stream.destroy(); resolve(null); });
        stream.on('error', () => { res.destroy(); resolve(null); });
      }
    );
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Download all raw Slack files (up to cap) and return the local-path file list.
 * Failures are silently dropped — a partial list is still useful to the agent.
 */
async function downloadSlackFiles(
  rawFiles: SlackEventFile[],
  botToken: string | undefined
): Promise<{ path: string; name: string; mimetype: string }[]> {
  if (!rawFiles.length || !botToken) return [];
  const destDir = slackFilesDir();
  const results = await Promise.all(
    rawFiles.map((f) => downloadSlackFile(f, botToken, destDir))
  );
  return results.filter((r): r is { path: string; name: string; mimetype: string } => r !== null);
}

function loadSlackDoneNotified(): Set<string> {
  try {
    const arr = JSON.parse(readFileSync(slackDoneNotifiedPath(), 'utf8'));
    if (Array.isArray(arr)) return new Set(arr.filter((x): x is string => typeof x === 'string'));
  } catch { /* missing/corrupt → start empty */ }
  return new Set();
}

function persistSlackDoneNotified(set: Set<string>): void {
  try { writeFileSync(slackDoneNotifiedPath(), JSON.stringify([...set])); }
  catch (e) { console.error('[slack] could not persist done-notify ledger:', e); }
}

/** Slack `chat.postMessage` errors that are permanent for this config — retrying
 *  can never make them succeed, so a failed post with one of these is recorded
 *  (not retried) to avoid flooding the log every 5s. Anything else is treated as
 *  transient and left to retry. */
const TERMINAL_SLACK_ERRORS = new Set<string>([
  'missing_scope', 'invalid_auth', 'not_authed', 'account_inactive',
  'token_revoked', 'token_expired', 'no_permission', 'channel_not_found',
  'not_in_channel', 'is_archived', 'restricted_action', 'org_login_required',
]);

/** Whether a task's project GATES completion — i.e. a bare `done` is not yet
 *  accepted because a gate must clear first. TWO gates count:
 *    (1) an ACTIVE LLM review (reviewerIds + policy != off), OR
 *    (2) a configured deterministic verification bookend (verifyCommand).
 *  Either one means the completion consumers (Slack/webhook/PR-ready) must WAIT
 *  for the gate controller to stamp a review record (pass/skipped/…) onto the card,
 *  closing the brief pre-stamp window where a raw `done` would otherwise fire an
 *  irreversible action before verification/review has run. */
function isGatedTask(task: Pick<HiveTask, 'projectId'>): boolean {
  if (!task.projectId) return false;
  const proj = (readConfig().projects ?? []).find((p) => p.id === task.projectId);
  if (!proj) return false;
  const reviewOn = effectivePolicy(proj.reviewerIds, proj.reviewPolicy, proj.primaryManagerId) !== 'off';
  const verifyOn = typeof proj.verifyCommand === 'string' && proj.verifyCommand.trim().length > 0;
  return reviewOn || verifyOn;
}

/** The single in-thread summary for a finished task. Sourced from the task's
 *  result/description (falling back to the title), trimmed Slack-friendly. */
function slackDoneSummary(task: HiveTask): string {
  const body = (task.result ?? task.description ?? '').trim();
  const head = `:white_check_mark: *${task.title}*`;
  const text = body ? `${head}\n\n${body}` : head;
  return text.length > 2800 ? `${text.slice(0, 2799)}…` : text;
}

/** One observation pass over the kanban. Posts a summary for any Slack-origin
 *  task that has newly reached 'done'. Best-effort and self-guarding — it must
 *  never throw into the timer, and the bot token never leaves this function. */
async function pollSlackDoneTasks(): Promise<void> {
  if (slackDonePolling) return;
  const botToken = readConfig().slackBotToken;
  if (!botToken) return; // can't post without the token — nothing to do
  let tasks: HiveTask[];
  try {
    const ledger = hive.tasks() as { tasks?: HiveTask[] };
    tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  } catch { return; } // unreadable/missing tasks.json → skip this tick

  const notified = slackDoneNotified ?? (slackDoneNotified = loadSlackDoneNotified());

  // First tick seeds the baseline (ids already done) and posts nothing — so we
  // only ever fire on a transition observed live this session.
  if (slackDoneBaseline === null) {
    // Gate on ACCEPTED completion (review passed/skipped or legacy ungated), not a
    // raw 'done' — a card done-but-pending-review must not fire the Slack summary
    // until its reviewer clears it. `gated` closes the pre-stamp window for a gated
    // project (a bare 'done' in a gated project is not yet accepted).
    slackDoneBaseline = new Set(tasks.filter((t) => isAcceptedDone(t, { gated: isGatedTask(t) })).map((t) => t.id));
    return;
  }
  const baseline = slackDoneBaseline;

  slackDonePolling = true;
  try {
    for (const t of tasks) {
      if (!isAcceptedDone(t, { gated: isGatedTask(t) })) continue; // gated: wait for review to clear
      if (baseline.has(t.id) || notified.has(t.id)) continue; // already handled
      const slack = t.slack;
      if (!slack || !slack.channel || !slack.thread_ts) continue; // non-Slack-origin → leave alone
      // FALLBACK-ONLY: if the agent already posted a DIRECT reply into this thread
      // (loopback /reply), the human has its substantive answer — don't double-post.
      if (directlyRepliedThreads.has(slack.thread_ts)) { notified.add(t.id); persistSlackDoneNotified(notified); continue; }
      // Never post a bare `:white_check_mark: *title*` with no substance: if the card
      // carries neither a result nor a description, there is nothing meaningful to
      // deliver — skip it (still under the FALLBACK contract).
      if (!(t.result ?? t.description ?? '').trim()) { notified.add(t.id); persistSlackDoneNotified(notified); continue; }
      const res = await postSlackReply({
        botToken, channel: slack.channel, thread_ts: slack.thread_ts, text: slackDoneSummary(t)
      });
      if (res.ok) {
        notified.add(t.id);
        persistSlackDoneNotified(notified); // mark-on-success → exactly one delivered reply
      } else if (res.error && TERMINAL_SLACK_ERRORS.has(res.error)) {
        // A permanent config/auth error (e.g. the bot token lacks `chat:write`)
        // will NEVER succeed — record the id so we stop hammering every tick, and
        // log the reason once. Never log the token or message body.
        notified.add(t.id);
        persistSlackDoneNotified(notified);
        console.error('[slack] done-summary post for task', t.id,
          '— giving up (terminal error:', res.error + '). Fix the Slack bot scope/permissions; later tasks post once resolved.');
      } else {
        // Transient (network / rate-limit / unknown) → leave unmarked so a later
        // tick retries. Log the id + error only; never the token or message body.
        console.error('[slack] done-summary post failed for task', t.id, '-', res.error, '(will retry)');
      }
    }
  } finally {
    slackDonePolling = false;
  }
}

/** Begin watching the kanban for Slack-origin done-transitions (idempotent). */
function startSlackDoneObserver(): void {
  if (slackDoneTimer) return;
  slackDoneNotified = loadSlackDoneNotified();
  slackDoneBaseline = null; // re-seed on the first tick of this session
  slackDoneTimer = setInterval(() => { void pollSlackDoneTasks(); }, 5000);
}

/** Stop watching the kanban. Safe to call when not running. */
function stopSlackDoneObserver(): void {
  if (slackDoneTimer) { clearInterval(slackDoneTimer); slackDoneTimer = null; }
  slackDoneBaseline = null;
}

/** Build a SlackWebhookServer from the current config and start it, replacing
 *  any running instance, and return the start result (incl. the public tunnel
 *  URL the user pastes into Slack). No-op + error result when the integration is
 *  disabled or the signing secret is unset. */
async function startSlackServer(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const cfg = readConfig();
  if (!cfg.slackEnabled || !cfg.slackSigningSecret) {
    return { ok: false, error: 'slack disabled or missing signing secret' };
  }
  slackServer?.stop();
  slackServer = new SlackWebhookServer({
    port: cfg.slackPort && cfg.slackPort > 0 ? cfg.slackPort : 3847,
    signingSecret: cfg.slackSigningSecret,
    channelId: cfg.slackChannelId,
    // Fires from the HTTP server's event loop (not the IPC thread); route through
    // liveWebContents() so a message arriving during window teardown can't throw.
    // Downloads any file attachments (bot token stays in main; local paths go to IPC).
    onMessage: async (m) => {
      const localFiles = await downloadSlackFiles(
        m._rawFiles ?? [],
        readConfig().slackBotToken
      );
      // `text` stays the user's RAW Slack text → drives the readable kanban card
      // title. `autonomyPreamble` is the authoritative policy block the renderer
      // prepends ONLY to god's working instruction (his PTY prompt), keeping the
      // card title human-facing-clean. Built PER MESSAGE so the AUTONOMOUS REQUEST
      // PROTOCOL carries THIS request's concrete channel, thread_ts, and the
      // resolved helper path — god hands the worker an exact reply command.
      // Server-side so it applies to every session.
      const ipcMsg: { text: string; channel: string; ts: string; thread_ts: string; autonomyPreamble: string; files?: typeof localFiles } = {
        text: m.text, channel: m.channel, ts: m.ts, thread_ts: m.thread_ts,
        autonomyPreamble: buildAutonomousRequestProtocol(m.channel, m.thread_ts, slackReplyScriptPath())
      };
      if (localFiles.length > 0) ipcMsg.files = localFiles;
      try { liveWebContents()?.send('slack:incomingMessage', ipcMsg); }
      catch { /* window torn down */ }
    }
  });
  const res = await slackServer.start();
  // ok:false means we never bound the port → drop the instance. ok:true with no
  // url just means the tunnel is unavailable; the local handler is still live.
  if (!res.ok) { slackServer = null; return res; }
  if (res.url) lastSlackUrl = res.url;
  // Bring up the loopback reply endpoint (token-gated, never tunneled) and drop
  // the discovery file for the bundled helper. Best-effort: reply path being
  // unavailable must not sink ingestion.
  await startSlackReplyServer();
  // Begin watching the kanban for Slack-origin tasks that reach 'done', to post
  // their one summary reply in-thread. OUTBOUND-only; never touches ingestion.
  startSlackDoneObserver();
  analytics.trackFeature('slack_trigger');
  return res;
}

/** Start the loopback reply endpoint and write its `{ port, token }` to userData
 *  so `md-slack-reply.cjs` can reach it. The bot token is read lazily from config
 *  at reply time and never written to this file. */
async function startSlackReplyServer(): Promise<void> {
  slackReplyServer?.stop();
  const token = randomBytes(24).toString('hex');
  slackReplyServer = new SlackReplyServer({
    token,
    getBotToken: () => readConfig().slackBotToken,
    // An agent posted a DIRECT substantive reply into this thread → record it so the
    // done-summary poller skips it (the poller is a fallback, not a duplicator).
    onReplied: (thread_ts) => { directlyRepliedThreads.add(thread_ts); }
  });
  const r = await slackReplyServer.start();
  if (!r.ok || r.port === undefined) {
    console.error('[slack] reply endpoint failed to start:', r.error);
    slackReplyServer = null;
    return;
  }
  try {
    writeFileSync(slackReplyConfigPath(), JSON.stringify({ port: r.port, token }), { mode: 0o600 });
  } catch (e) {
    console.error('[slack] could not write reply config:', e);
  }
}

/** Stop and forget the Slack server (+ reply endpoint). Best-effort; safe to call
 *  when not running. The last tunnel URL is retained so Settings keeps showing it. */
function stopSlackServer(): void {
  try { slackServer?.stop(); } catch (e) { console.error('[slack] stop failed:', e); }
  slackServer = null;
  try { slackReplyServer?.stop(); } catch (e) { console.error('[slack] reply stop failed:', e); }
  slackReplyServer = null;
  stopSlackDoneObserver();
  try { if (existsSync(slackReplyConfigPath())) unlinkSync(slackReplyConfigPath()); } catch { /* noop */ }
}

// ─── Generic inbound webhook + status API (multi-endpoint) ───────────────────
/** The running generic-webhook server, or null when disabled/stopped. A PUBLIC
 *  (tunnel-forwarded) surface — secret-gated, unlike the loopback /reply. ONE
 *  server and ONE tunnel serve EVERY configured endpoint; the id in the request
 *  path picks which. Adding a webhook therefore costs no port and no tunnel, and
 *  never disturbs a caller already pointed at another endpoint's URL. */
let webhookServer: WebhookServer | null = null;
/** Last public tunnel URL handed out — retained so Settings can re-show the
 *  endpoint after a reopen (the tunnel rotates it per restart). */
let lastWebhookUrl: string | undefined;

/** Local port the shared server binds to. The port is a property of the SERVER,
 *  not of any one trigger — `webhookPort` stays the (legacy) override. */
const WEBHOOK_DEFAULT_PORT = 3849;

/** The endpoints the operator has switched on. A disabled webhook is not merely
 *  rejected at the door — it is never handed to the server, so its id does not
 *  exist on the wire and its secret is not in memory on the request path. */
function enabledWebhookEndpoints(): WebhookTrigger[] {
  return (readConfig().webhookTriggers ?? []).filter((t) => t.enabled && !!t.secret);
}

/** SHA-256 hex of a capability token. The raw token is returned to the caller
 *  exactly once (the POST response) and never persisted; only this digest lands
 *  on the kanban card, so a GET can match without the raw token ever resting. */
function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** tokenHash → id of the `pending` history entry it belongs to.
 *
 *  A message the mode gate held has NO kanban card (the card is what approval
 *  creates), so this map is the only way its caller's GET can be answered — and
 *  answered HONESTLY, as "awaiting-approval" rather than a lie about queued work.
 *  It stores the token's DIGEST, never the token, exactly like the card stamp,
 *  and it is mirrored into the durable kv store so a restart doesn't 404 every
 *  caller that is still politely waiting on the operator. */
let heldWebhookTokens: Map<string, string> | null = null;
const HELD_TOKENS_KV_KEY = 'triggers.webhook.heldTokens';

function heldTokens(): Map<string, string> {
  if (heldWebhookTokens) return heldWebhookTokens;
  let stored: Record<string, string> | undefined;
  try { stored = persist.getKv<Record<string, string>>(HELD_TOKENS_KV_KEY); }
  catch { stored = undefined; }
  const entries = stored && typeof stored === 'object' ? Object.entries(stored) : [];
  heldWebhookTokens = new Map(entries.filter((e): e is [string, string] => typeof e[1] === 'string'));
  return heldWebhookTokens;
}

function persistHeldTokens(): void {
  try { persist.setKv(HELD_TOKENS_KV_KEY, Object.fromEntries(heldTokens())); }
  catch (e) { console.error('[webhook] could not persist held-token map:', e); }
}

/** Drop mappings whose history entry has aged out of the (capped) ledger — the
 *  operator can no longer decide them, so their tokens are dead weight. */
function pruneHeldTokens(): void {
  const map = heldTokens();
  if (map.size === 0) return;
  const live = new Set(listTriggerHistory().map((e) => e.id));
  let changed = false;
  for (const [hash, entryId] of [...map]) {
    if (!live.has(entryId)) { map.delete(hash); changed = true; }
  }
  if (changed) persistHeldTokens();
}

/** The token digest a held history entry was accepted under, if we still have it. */
function heldTokenHashFor(entryId: string): string | undefined {
  for (const [hash, id] of heldTokens()) if (id === entryId) return hash;
  return undefined;
}

/** Tell the Triggers tab its ledger moved, so history live-refreshes instead of
 *  waiting for the operator to re-open the tab. */
function notifyTriggerHistoryUpdated(): void {
  try { liveWebContents()?.send('triggerHistory:updated'); } catch { /* window gone */ }
}

/**
 * Create the stamped kanban card for an inbound message and route it to god.
 *
 * Split out of `handleWebhookMessage` because the APPROVAL path takes exactly
 * this route later — an operator saying yes must produce the same card and the
 * same god request an auto-allowed message would have, or the two paths drift
 * and "approved" quietly means something weaker than "allowed".
 *
 * Returns false only when the card — the thing the caller polls — could not be
 * written. The god routing is best-effort: the card already exists and is
 * pollable even if the send hiccups.
 */
function dispatchWebhookWork(arg: {
  taskId: string;
  title: string;
  message: string;
  /** Stamped onto the card so a GET can match the caller's token. */
  tokenHash?: string;
  /** 'webhook' | 'org' — only for the subject line and the god-facing note. */
  origin: 'webhook' | 'org';
}): boolean {
  try {
    const card: HiveTask = {
      id: arg.taskId,
      title: arg.title,
      description: arg.message,
      status: 'todo',
      dependsOn: [],
      priority: 1,
      createdAt: new Date().toISOString(),
      ...(arg.tokenHash ? { webhook: { tokenHash: arg.tokenHash } } : {})
    };
    // insertTask is id-unique + fail-closed: a duplicate id (retry of the same
    // webhook) is a no-op success rather than appending a second card; a corrupt
    // ledger throws (caught below) instead of being overwritten.
    const res = hive.insertTask(card);
    if (!res.ok && res.reason !== 'duplicate') {
      console.error('[webhook] could not create task card:', res.reason);
      return false;
    }
  } catch (e) {
    console.error('[webhook] could not create task card:', e instanceof Error ? e.message : e);
    return false;
  }
  // Body carries ONLY the sender's message + the card id (so whoever finishes it
  // updates that card's status/result for the caller's GET) — never the secret,
  // never the raw token.
  try {
    hive.send({
      to: 'god',
      act: 'request',
      subject: `[${arg.origin}] ${arg.title}`,
      body: `${arg.message}\n\n(Inbound via the generic ${arg.origin} API, tracked as kanban card ${arg.taskId}. When this work is finished, set that card's status to 'done' and fill its 'result' so the caller's status check reflects the outcome.)`,
      requires_reply: false
    }, 'webhook');
  } catch (e) {
    console.error('[webhook] could not route to god:', e instanceof Error ? e.message : e);
  }
  return true;
}

/**
 * A verified POST, run through the endpoint's TriggerMode.
 *
 * `isAutoAllowed(mode, kind)` is the whole gate. When it says yes this behaves
 * exactly as the single-endpoint server always did — card, god request, capability
 * token. When it says no NOTHING reaches the hive: the message is written to the
 * ledger as `pending` and sits there until the operator decides, and the caller
 * is handed its token plus a 202 so it can watch the hold rather than believe
 * work started.
 *
 * Either way an `inbound` history row is recorded. The secret never reaches here
 * (the server hands over `{id,name}` only) and no credential is ever written to
 * the ledger.
 */
function handleWebhookMessage(msg: WebhookInbound, endpoint: WebhookEndpointRef): WebhookDispatch | null {
  // 192-bit unguessable token, returned once; only its hash is stored.
  const token = randomBytes(24).toString('hex');
  const tokenHash = hashWebhookToken(token);
  const full = msg.title ?? msg.message;
  const title = full.length > 80 ? `${full.slice(0, 79)}…` : full;

  const trigger = (readConfig().webhookTriggers ?? []).find((t) => t.id === endpoint.id);
  // An endpoint that vanished between the request and this lookup falls back to
  // the STRICTEST mode, never the most permissive one.
  const mode: TriggerMode = trigger?.mode ?? DEFAULT_TRIGGER_MODE;
  // The caller's own declaration wins; `classifyInboundKind` is the conservative
  // guess for callers that don't declare (it leans 'directive' on purpose).
  const kind: InboundKind = msg.kind ?? classifyInboundKind(msg.message);
  const peer = msg.from?.trim() || endpoint.name || endpoint.id;
  // Minted here, not derived from the task id, because a HELD message has no task
  // id yet and must still be pairable with the reply it eventually earns.
  const correlationId = randomBytes(8).toString('hex');

  const base = {
    source: 'webhook' as const,
    sourceId: endpoint.id,
    sourceName: endpoint.name,
    direction: 'inbound' as const,
    peer,
    title,
    body: msg.message,
    kind,
    correlationId
  };

  if (!isAutoAllowed(mode, kind)) {
    const entry = appendTriggerHistory({ ...base, decision: 'pending' });
    heldTokens().set(tokenHash, entry.id);
    persistHeldTokens();
    notifyTriggerHistoryUpdated();
    return { token, pending: true };
  }

  const taskId = `webhook-${randomBytes(8).toString('hex')}`;
  if (!dispatchWebhookWork({ taskId, title, message: msg.message, tokenHash, origin: 'webhook' })) return null;
  appendTriggerHistory({ ...base, decision: 'auto-allowed', taskId });
  notifyTriggerHistoryUpdated();
  return { token, taskId, pending: false };
}

/** Resolve a capability token to its task's public status — scoped to the ONE
 *  card (or the ONE held message) whose stored hash matches; never lists or leaks
 *  any other task. Returns null for any non-match (the server answers 404 either
 *  way, so a probe can't tell "unknown" from "malformed"). */
function lookupWebhookStatus(token: string): WebhookTaskStatus | null {
  const hash = hashWebhookToken(token);

  // Held messages first — they have no card, and the O(1) hit keeps the common
  // "still waiting" poll off the task scan entirely.
  const heldEntryId = heldTokens().get(hash);
  if (heldEntryId) {
    const entry = listTriggerHistory().find((e) => e.id === heldEntryId);
    if (!entry) { heldTokens().delete(hash); persistHeldTokens(); return null; }
    if (entry.decision === 'pending') {
      return { status: 'awaiting-approval', title: entry.title ?? '' };
    }
    if (entry.decision === 'rejected') {
      return { status: 'rejected', title: entry.title ?? '' };
    }
    // Approved: the release stamped this hash onto a real card, so fall through.
  }

  const wanted = Buffer.from(hash);
  let tasks: HiveTask[];
  try {
    const ledger = hive.tasks() as { tasks?: HiveTask[] };
    tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  } catch { return null; }
  for (const t of tasks) {
    const h = t.webhook?.tokenHash;
    if (!h) continue;
    const have = Buffer.from(h);
    // Both are fixed-length sha-256 hex; compare in constant time defensively.
    if (have.length === wanted.length && timingSafeEqual(have, wanted)) {
      // A done-but-not-yet-accepted card (review pending/failed) must not report
      // 'done' with its result to the external caller — surface it as still in
      // progress until the review gate clears it.
      const accepted = isAcceptedDone(t, { gated: isGatedTask(t) });
      const status = (t.status === 'done' && !accepted) ? 'doing' : t.status;
      const result = accepted ? t.result : undefined;
      return { status, title: t.title, result };
    }
  }
  return null;
}

// ─── Webhook done-observer (the OUTBOUND half of the trigger ledger) ─────────
// Mirrors `pollSlackDoneTasks`: watch the kanban for webhook-origin cards that
// reach 'done' and write the reply side of the conversation, tagged with the
// inbound row's correlationId so the UI can pair request ↔ response.
//
// Unlike the Slack poller there is no "baseline" of already-done ids: the LEDGER
// is the record of what we've already paired, so a card that finished while the
// app was closed still gets its outbound row on the next boot, and re-seeding
// from the ledger makes a duplicate impossible.
let webhookDoneTimer: ReturnType<typeof setInterval> | null = null;
let webhookOutboundRecorded: Set<string> | null = null;

function seedWebhookOutbound(): Set<string> {
  const seen = new Set<string>();
  try {
    for (const e of listTriggerHistory()) {
      if (e.direction === 'outbound' && e.taskId) seen.add(e.taskId);
    }
  } catch { /* unreadable ledger → treat as empty; appends are still deduped by taskId */ }
  return seen;
}

function pollWebhookDoneTasks(): void {
  let tasks: HiveTask[];
  try {
    const ledger = hive.tasks() as { tasks?: HiveTask[] };
    tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  } catch { return; } // unreadable/missing tasks.json → skip this tick
  const done = tasks.filter((t) =>
    isAcceptedDone(t, { gated: isGatedTask(t) }) && (t.webhook != null || t.id.startsWith('webhook-')));
  if (done.length === 0) return;
  const recorded = webhookOutboundRecorded ?? (webhookOutboundRecorded = seedWebhookOutbound());
  const fresh = done.filter((t) => !recorded.has(t.id));
  if (fresh.length === 0) return;

  const history = listTriggerHistory();
  let wrote = false;
  for (const t of fresh) {
    const inbound = history.find((e) => e.direction === 'inbound' && e.taskId === t.id);
    // No inbound row = a card from before the ledger existed. Nothing to pair it
    // with, so mark it handled rather than writing a half of a conversation.
    if (!inbound) { recorded.add(t.id); continue; }
    appendTriggerHistory({
      source: inbound.source,
      sourceId: inbound.sourceId,
      sourceName: inbound.sourceName,
      direction: 'outbound',
      peer: inbound.peer,
      title: t.title,
      body: (t.result ?? '').trim() || '(finished with no result recorded)',
      kind: inbound.kind,
      correlationId: inbound.correlationId,
      taskId: t.id
    });
    recorded.add(t.id);
    wrote = true;
  }
  if (wrote) notifyTriggerHistoryUpdated();
}

/** Begin watching the kanban for webhook-origin done-transitions (idempotent). */
function startWebhookDoneObserver(): void {
  if (webhookDoneTimer) return;
  webhookOutboundRecorded = seedWebhookOutbound();
  webhookDoneTimer = setInterval(() => {
    try { pollWebhookDoneTasks(); } catch (e) { console.error('[webhook] done-observer:', e); }
  }, 5000);
}

/** Stop watching the kanban. Safe to call when not running. */
function stopWebhookDoneObserver(): void {
  if (webhookDoneTimer) { clearInterval(webhookDoneTimer); webhookDoneTimer = null; }
  webhookOutboundRecorded = null;
}

/** Build the shared WebhookServer from the enabled endpoints and start it. A
 *  server that is already up is RE-POINTED rather than restarted (see
 *  `reconcileWebhookServer`): restarting would mint a fresh tunnel URL and break
 *  every other endpoint's caller. The public tunnel is opened only here — never
 *  on a default; a webhook reaches the wire only once the operator enables it. */
async function startWebhookServer(): Promise<{ ok: boolean; url?: string; error?: string }> {
  const endpoints = enabledWebhookEndpoints();
  if (endpoints.length === 0) return { ok: false, error: 'no enabled webhook endpoints' };
  if (webhookServer) {
    webhookServer.setEndpoints(endpoints);
    return { ok: true, url: webhookServer.publicUrl() ?? lastWebhookUrl };
  }
  pruneHeldTokens();
  const cfg = readConfig();
  const server = new WebhookServer({
    port: cfg.webhookPort && cfg.webhookPort > 0 ? cfg.webhookPort : WEBHOOK_DEFAULT_PORT,
    endpoints,
    onMessage: handleWebhookMessage,
    lookupStatus: lookupWebhookStatus
  });
  webhookServer = server;
  const res = await server.start();
  // ok:false covers BOTH "never bound the port" (fatal → drop the instance) and
  // "bound fine, tunnel unavailable" (the security boundary is live and must stay
  // reachable/stoppable — dropping it there would leak an unstoppable listener).
  if (!res.ok && !server.listening()) { webhookServer = null; return res; }
  analytics.trackFeature('webhook_trigger');
  if (res.url) lastWebhookUrl = res.url;
  startWebhookDoneObserver();
  return res;
}

/** Bring the running server in line with config after any webhook mutation.
 *  Live endpoint swap when it's up, start when the enabled set becomes non-empty,
 *  stop when it empties. Never restarts a healthy server. */
function reconcileWebhookServer(): void {
  const endpoints = enabledWebhookEndpoints();
  if (endpoints.length === 0) { stopWebhookServer(); return; }
  if (webhookServer) { webhookServer.setEndpoints(endpoints); return; }
  void startWebhookServer().then((r) => {
    if (!r.ok) console.error('[webhook] start failed:', r.error);
    else console.log('[webhook] listening', r.url ? `(tunnel: ${r.url})` : '(no tunnel)');
  });
}

/** Per-endpoint public URLs for the settings surface's copy button. Empty string
 *  when no tunnel has ever come up — the UI shows the endpoint, just not a URL
 *  it could hand out yet. */
function webhookEndpointUrls(): { id: string; url: string }[] {
  const base = (webhookServer?.publicUrl() ?? lastWebhookUrl ?? '').replace(/\/+$/, '');
  return (readConfig().webhookTriggers ?? []).map((t) => ({
    id: t.id,
    url: base ? `${base}/${encodeURIComponent(t.id)}` : ''
  }));
}

/** Stop and forget the webhook server. Best-effort; safe when not running. The
 *  last tunnel URL is retained so Settings keeps showing it. */
function stopWebhookServer(): void {
  try { webhookServer?.stop(); } catch (e) { console.error('[webhook] stop failed:', e); }
  webhookServer = null;
  // The done-observer deliberately OUTLIVES the server (it is a ledger concern,
  // not a transport one) — it is torn down with the process/hive, not here.
}

/** The persisted main-window geometry (kv key `window.bounds`). */
interface WindowBounds { x?: number; y?: number; width: number; height: number }

const DEFAULT_WIN = { width: 1440, height: 900 };
const MIN_WIN = { width: 1280, height: 800 };

/** Validate + clamp restored bounds: enforce the minimum size, and drop a
 *  position that no longer lands on any connected display (monitor unplugged) so
 *  the window can't open off-screen. Returns null for unusable input. */
function clampBounds(b: unknown): WindowBounds | null {
  if (!b || typeof b !== 'object') return null;
  const r = b as Partial<WindowBounds>;
  if (typeof r.width !== 'number' || typeof r.height !== 'number') return null;
  const width = Math.max(MIN_WIN.width, Math.round(r.width));
  const height = Math.max(MIN_WIN.height, Math.round(r.height));
  if (typeof r.x !== 'number' || typeof r.y !== 'number') return { width, height };
  const x = Math.round(r.x), y = Math.round(r.y);
  // Keep the position only if the window rect overlaps some display's work area.
  const onScreen = screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    return x < wa.x + wa.width && x + width > wa.x && y < wa.y + wa.height && y + height > wa.y;
  });
  return onScreen ? { x, y, width, height } : { width, height };
}

/** Minimal trailing-edge debounce for the move/resize flood. */
function debounce(fn: () => void, ms: number): () => void {
  let t: NodeJS.Timeout | null = null;
  return () => { if (t) clearTimeout(t); t = setTimeout(() => { t = null; fn(); }, ms); };
}

/** Cascade a new floor off the focused window so it doesn't stack exactly on
 *  top, clamped on-screen (clampBounds drops an off-display position). */
function floorCascade(): WindowBounds | null {
  const base = (mainWindow && !mainWindow.isDestroyed())
    ? mainWindow
    : [...allWindows].find((w) => !w.isDestroyed());
  if (!base) return null;
  const b = base.getBounds();
  const OFFSET = 36;
  return clampBounds({ x: b.x + OFFSET, y: b.y + OFFSET, width: b.width, height: b.height });
}

// ─── Shareable hires: munderdifflin:// deep link + file import ──────────────
// A hire manifest NEVER auto-spawns: it is validated, then handed to the
// renderer, which pre-fills the Add-Agent modal for human review. See
// src/shared/hire.ts for the spec + security model.

/** Manifests that arrived before the renderer was ready to receive them.
 *  The renderer PULLS these via hire:drainPending once its subscription is
 *  mounted — main never pushes blind, so a fast-loading packaged renderer
 *  can't lose a deep link to a startup race. */
const pendingHires: HireManifest[] = [];
let rendererReadyForHires = false;

function deliverHire(manifest: HireManifest): void {
  if (rendererReadyForHires && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('hire:import', manifest);
  } else {
    pendingHires.push(manifest);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }
}

async function handleHireLink(link: string): Promise<void> {
  const src = parseHireDeepLink(link);
  if (!src) { console.warn('[hire] ignoring malformed deep link'); return; }
  const res = await fetchHireManifest(src);
  if (!res.ok) {
    console.error('[hire] deep link rejected:', res.error);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('hire:error', { error: res.error });
    }
    return;
  }
  deliverHire(res.manifest);
  analytics.trackFeature('hire_install');
}

// Register the protocol. In dev (electron .) Windows needs the explicit
// exe+args form or the registration points at electron.exe with no entry.
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('munderdifflin', process.execPath, [resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient('munderdifflin');
}

// Deep links on Windows/Linux arrive as the argv of a SECOND process — take the
// single-instance lock and forward them to the running instance. (macOS gets
// the 'open-url' event instead.) The lock also rules out two harnesses fighting
// over the same hive, which was previously possible but never useful.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  allowQuit = true;
  app.quit();
} else {
  app.on('second-instance', (_evt, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    const link = argv.find((a) => a.startsWith('munderdifflin://'));
    if (link) void handleHireLink(link);
  });
}

app.on('open-url', (evt, url) => {
  evt.preventDefault();
  void handleHireLink(url);
});

// IPC: the renderer signals readiness and PULLS anything queued (deep links
// that arrived before the window/subscription existed, incl. cold starts).
ipcMain.handle('hire:drainPending', () => {
  rendererReadyForHires = true;
  const out = pendingHires.splice(0, pendingHires.length);
  return out;
});

// IPC: "import hire…" file picker in the Add-Agent modal.
ipcMain.handle('hire:openFile', async () => {
  const res = await dialog.showOpenDialog({
    title: 'Import a hire manifest',
    filters: [{ name: 'Hire manifest', extensions: ['json'] }],
    properties: ['openFile']
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false, error: 'cancelled' };
  return readHireManifestFile(res.filePaths[0]);
});

/**
 * Create a window. The PRIMARY window (no opts) restores saved geometry, uses
 * the default session, runs the hive, and keeps the existing app-quit warning.
 * A FLOOR window (`{ floor: true }`) gets its own persistent session partition
 * — isolating its renderer state (agents/queues/selection) from every other
 * window — cascades its position, and on close stops only its OWN terminals
 * while the app keeps running.
 */
function createWindow(opts: { floor?: boolean } = {}): BrowserWindow {
  const isFloor = opts.floor === true;

  // Primary restores saved geometry; floors cascade off the focused window.
  let saved: WindowBounds | null = null;
  if (!isFloor) { try { saved = clampBounds(persist.getKv('window.bounds')); } catch { saved = null; } }
  const cascade = isFloor ? floorCascade() : null;
  const geom = cascade ?? saved;

  const win = new BrowserWindow({
    width: geom?.width ?? DEFAULT_WIN.width,
    height: geom?.height ?? DEFAULT_WIN.height,
    ...(geom && geom.x !== undefined && geom.y !== undefined ? { x: geom.x, y: geom.y } : {}),
    minWidth: MIN_WIN.width,
    minHeight: MIN_WIN.height,
    title: isFloor ? 'Munder Difflin — Floor' : 'Munder Difflin',
    backgroundColor: '#FFF8E7',
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // The renderer runs the hive's heartbeat loops (inbox nudge, message
      // flush, telemetry polls). Chromium throttles timers in occluded windows
      // — incl. behind the LOCK SCREEN — which silently stalls the hive while
      // the user is away. Don't.
      backgroundThrottling: false,
      // Each floor gets its OWN persistent session partition → isolated
      // localStorage so floors never share or stomp each other's office state.
      // The primary keeps the DEFAULT session so existing persisted state loads.
      ...(isFloor ? { partition: `persist:floor-${++floorSeq}` } : {})
    }
  });

  // Capture the webContents once: after 'closed' the window is gone, but this
  // reference stays valid as the per-PTY ownership key.
  const wc = win.webContents;

  allWindows.add(win);
  // Global timer events follow the user — the most-recently-focused window is
  // primary. The primary is also seeded synchronously so boot events route now.
  win.on('focus', () => { mainWindow = win; });
  if (!isFloor) mainWindow = win;

  // Permission gate for the renderer (our own trusted, local content). The only
  // permission we constrain is microphone capture: it's allowed ONLY while a mic
  // feature is actually live — Free Flow dictation (`freeflowEnabled`) OR a
  // Realtime Michael voice session (`realtimeVoiceEnabled`, flipped on by the
  // session at start() before getUserMedia, off at stop()). With both flags off,
  // there's zero mic access even at the Electron layer. We deliberately do NOT
  // gate on OpenAI-key presence: that key (`apikey:openai`) is shared with the CLI
  // engines, so a CLI-only user must not have the mic gate opened. Every other
  // permission keeps the app's prior permissive behavior (e.g. clipboard for
  // xterm/editor copy must keep working).
  const micFeatureLive = (): boolean => {
    const cfg = readConfig();
    return cfg.freeflowEnabled === true || cfg.realtimeVoiceEnabled === true;
  };
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (permission === 'media') {
      const mediaTypes = details && 'mediaTypes' in details ? details.mediaTypes : undefined;
      const wantsAudio = !mediaTypes || mediaTypes.includes('audio');
      callback(micFeatureLive() && wantsAudio);
      return;
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'media') return micFeatureLive();
    return true;
  });

  // Only the primary persists geometry (kv `window.bounds`); floors cascade
  // fresh each launch. Skip while maximized/minimized so a restore doesn't save
  // the fullscreen rect.
  if (!isFloor) {
    const saveBounds = debounce(() => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      try { persist.setKv('window.bounds', win.getBounds()); } catch { /* DB best-effort */ }
    }, 400);
    win.on('resized', saveBounds);
    win.on('moved', saveBounds);
    win.on('close', () => {
      if (win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
      try { persist.setKv('window.bounds', win.getBounds()); } catch { /* DB best-effort */ }
    });
  }


  win.once('ready-to-show', () => win.show());

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Pin the main frame to the packaged app origin. Combined with
  // senderIsTrustedWindow's origin check, this stops the renderer from ever
  // navigating to an attacker-controlled page that could then drive privileged
  // IPC such as the tool-approval grant handlers (Codex R2 P1-5, defense-in-depth).
  const allowNavigation = (u: string): boolean => {
    let parsed: URL;
    try { parsed = new URL(u); } catch { return false; }
    if (parsed.protocol === 'file:' || parsed.protocol === 'app:') return true;
    // Dev only: the vite dev server on an EXACT loopback host (hostname compared
    // exactly, so `localhost.evil` is rejected).
    if (!app.isPackaged && parsed.protocol === 'http:') {
      return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
    }
    return false;
  };
  win.webContents.on('will-navigate', (e, url) => {
    if (!allowNavigation(url)) { e.preventDefault(); try { shell.openExternal(url); } catch { /* best-effort */ } }
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (!allowNavigation(url)) e.preventDefault();
  });

  // Close interception when live PTYs exist. The red-X destroys the window;
  // intercept it the same way before-quit does so PTY users aren't surprised.
  win.on('close', (e) => {
    if (allowQuit) return;
    if (isFloor) {
      // A floor's close is NOT an app quit — confirm only its OWN terminals,
      // via a self-contained native dialog (no renderer modal). Confirming lets
      // the window close; its PTYs are stopped in the 'closed' handler.
      const owned = ptyManager.countByOwner(wc);
      if (owned > 0) {
        const choice = dialog.showMessageBoxSync(win, {
          type: 'warning',
          buttons: ['Close floor', 'Cancel'],
          defaultId: 1,
          cancelId: 1,
          message: `Close this floor? ${owned} running terminal${owned === 1 ? '' : 's'} on it will be stopped.`,
          detail: 'Other floors keep running.'
        });
        if (choice === 1) e.preventDefault();
      }
      return;
    }
    // Primary window: existing app-wide quit warning (renderer modal).
    const count = ptyManager.list().length;
    if (count === 0) return;
    e.preventDefault();
    win.focus();
    wc.send('app:closeRequested', { ptyCount: count });
  });

  // The primary is the default PTY sink; floors route purely by per-PTY owner.
  if (!isFloor) ptyManager.attachWebContents(wc);

  // A main-frame reload unmounts the renderer's hire subscription — queue again
  // until the fresh renderer drains. Guard on isMainFrame: a stray sub-frame
  // navigation must NOT flip readiness off (the renderer only drains on mount,
  // so a later deep link would otherwise queue and sit until a full reload).
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame) rendererReadyForHires = false;
  });

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'));
  }

  win.on('closed', () => {
    allWindows.delete(win);
    // A closed floor must not leave its terminals running headless. (Natural
    // onExit teardown — archive + worktree cleanup — still runs per PTY.)
    if (isFloor) { try { ptyManager.killByOwner(wc); } catch { /* best-effort */ } }
    if (mainWindow === win) {
      mainWindow = null;
      for (const w of allWindows) { if (!w.isDestroyed()) { mainWindow = w; break; } }
    }
    syncKeepAwake();
  });

  return win;
}

/** Open a new floor window — gated by the multiWindow flag. Returns the window,
 *  or null when the feature is off (the entry points are hidden in that case,
 *  but the IPC stays defensive). */
function openFloor(): BrowserWindow | null {
  if (!readConfig().multiWindow) return null;
  return createWindow({ floor: true });
}

/** Build + install the application menu. Only called when multiWindow is on, so
 *  flag-off keeps Electron's default menu (zero behavior change). Uses standard
 *  role-based items so copy/paste/quit/etc. work per-platform, and adds the
 *  "New Floor" item (Cmd/Ctrl+Shift+N). */
function installAppMenu(): void {
  const isMac = process.platform === 'darwin';
  const newFloorItem = {
    label: 'New Floor',
    accelerator: 'CmdOrCtrl+Shift+N',
    click: () => { openFloor(); }
  };
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: isMac
        ? [newFloorItem, { type: 'separator' as const }, { role: 'close' as const }]
        : [newFloorItem, { type: 'separator' as const }, { role: 'quit' as const }]
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}


// ─── IPC: pty lifecycle ─────────────────────────────────────────────────────
/** Codex stores its rollout transcripts under a PER-AGENT CODEX_HOME
 *  (<hive>/agents/<id>/.codex/sessions/<Y>/<M>/<D>/rollout-*-<sessionId>.jsonl).
 *  A NEWLY added agent gets an empty CODEX_HOME, so `codex resume <sid>` finds
 *  nothing and silently opens a BLANK session — which is exactly what the Add
 *  Agent "resume session" field looked like it was doing. Find the agent whose
 *  CODEX_HOME owns this rollout and RETURN that home so the resumed agent can be
 *  pointed at it (the rollout AND its state_5.sqlite index live there together). */
function findCodexHomeForSession(sessionId: string, siblingsRoot: string): string | null {
  try {
    if (!sessionId || !/^[0-9a-fA-F][0-9a-fA-F-]{15,}$/.test(sessionId)) return null;
    let fallbackHome: string | null = null;
    // Walk each sibling agent's CODEX_HOME (<agent>/.codex) looking for the
    // rollout that owns this session. We RETURN that home rather than copy the
    // rollout out of it: Codex indexes sessions in its state_5.sqlite, so a lone
    // rollout file in a fresh home is invisible to `codex resume`. Pointing the
    // resumed agent at the OWNING home gives it the rollout AND the index.
    let agents: Array<{ name: string; isDirectory(): boolean }>;
    try {
      agents = readdirSync(siblingsRoot, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean }>;
    } catch { return null; }
    for (const a of agents) {
      if (!a.isDirectory()) continue;
      const home = join(siblingsRoot, a.name, '.codex');
      const sessions = join(home, 'sessions');
      if (!existsSync(sessions)) continue;
      const stack = [sessions];
      let hasRollout = false;
      while (stack.length && !hasRollout) {
        const d = stack.pop() as string;
        let ents: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
        try {
          ents = readdirSync(d, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
        } catch { continue; }
        for (const e of ents) {
          const pth = join(d, e.name);
          if (e.isDirectory()) stack.push(pth);
          else if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(sessionId)) { hasRollout = true; break; }
        }
      }
      if (!hasRollout) continue;
      // Prefer the home whose Codex state DB actually INDEXES this session — a
      // fresh/seeded home may carry only a stray rollout copy (no index), which
      // `codex resume` can't open. Match the id as raw bytes in state_5.sqlite
      // (+ its WAL). Homes with the rollout but no index are a last-resort fallback.
      const idBuf = Buffer.from(sessionId);
      let indexed = false;
      for (const db of ['state_5.sqlite', 'state_5.sqlite-wal']) {
        try { if (readFileSync(join(home, db)).includes(idBuf)) { indexed = true; break; } } catch { /* no db */ }
      }
      if (indexed) return home;
      if (!fallbackHome) fallbackHome = home;
    }
    return fallbackHome;
  } catch (e) {
    console.error('[resume] findCodexHomeForSession failed:', e);
    return null;
  }
}

/** Spawn options shared by the `pty:spawn` IPC handler and the god-triggered
 *  ephemeral-worker watcher. */
// `isolate`: true → fail-CLOSED worktree isolation (abort spawn if it fails, so
// the agent never lands on the shared/protected checkout). 'best-effort' → try
// to isolate but fall back to the shared cwd on failure (legacy behaviour, opt-in
// only). false/undefined → no isolation.
type AgentSpawnOptions = SpawnOptions & { hive?: AgentMeta; isolate?: boolean | 'best-effort'; resume?: boolean; requireResume?: boolean; resumeSessionId?: string; provider?: AgentProvider; noAutoInstall?: boolean };

ipcMain.handle('pty:spawn', async (evt, opts: AgentSpawnOptions) => {
  if (!opts || typeof opts.id !== 'string' || typeof opts.cwd !== 'string' || typeof opts.command !== 'string') {
    return { ok: false, error: 'invalid SpawnOptions' };
  }
  // Record the spawning window as the PTY's owner so its output routes ONLY back
  // to that floor, then run the shared spawn core.
  const owner = BrowserWindow.fromWebContents(evt.sender)?.webContents ?? null;
  return spawnAgentCore(opts, owner);
});

/** Core agent-spawn logic — provider inference, the missing-CLI installer
 *  short-circuit, git-worktree isolation, hive provisioning, model/resume flags,
 *  and the final PTY spawn. Extracted VERBATIM from the `pty:spawn` IPC handler so
 *  it can ALSO be invoked by the god-triggered ephemeral-worker watcher (which has
 *  no renderer `evt`). `owner` is the window that should receive this PTY's output
 *  (null → the primary window). Behavior-identical to the prior inline handler. */
/**
 * Does this spawn's ACTUAL invocation run Claude in bypass (unattended) mode?
 * Parses argv as TOKENS (not flattened text) so a PROMPT that merely contains
 * the string "--permission-mode bypassPermissions" can't misclassify an attended
 * run, and both `--permission-mode bypassPermissions` and
 * `--permission-mode=bypassPermissions` (and the legacy
 * `--dangerously-skip-permissions`) are recognized. The LAST permission-mode
 * occurrence wins (matches CLI last-flag semantics). (Codex P2-3.)
 */
function argvHasBypassPermissions(command: string | undefined, args: string[] | undefined): boolean {
  // Build a token list from the resolved args when present, else tokenize the
  // command string. Only real argv tokens are inspected — never a positional
  // prompt's inner text (a prompt is a single token, so its content can't split
  // into a `--permission-mode` + `bypassPermissions` pair).
  const toks = (args && args.length > 0)
    ? args
    : (command ?? '').trim().split(/\s+/).filter(Boolean);
  let bypass = false;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === '--dangerously-skip-permissions') { bypass = true; continue; }
    if (t === '--permission-mode') { bypass = toks[i + 1] === 'bypassPermissions'; i++; continue; }
    if (t.startsWith('--permission-mode=')) { bypass = t.slice('--permission-mode='.length) === 'bypassPermissions'; continue; }
  }
  return bypass;
}

async function spawnAgentCore(opts: AgentSpawnOptions, owner: Electron.WebContents | null): Promise<{ ok: boolean; error?: string; cwd?: string; worktreePath?: string; resumeNotFound?: boolean; resumed?: boolean; seedPrompt?: string }> {
  // ── cwd INGESTION — expand `~` exactly once, here ───────────────────────────
  // This is the single door every agent spawn comes through (`pty:spawn` IPC and
  // the god-triggered ephemeral-worker watcher), so it is where a user-typed
  // `~/dev/foo` becomes an absolute path. Only a shell expands `~`; Node treats it
  // as a literal dir, so without this every downstream existsSync/statSync fails
  // with `cwd does not exist`. Expanding BEFORE hive provisioning is what makes the
  // registry store an ABSOLUTE cwd (and `cwdValid: true`). The resolved value is
  // returned to the caller so the renderer records the same absolute path.
  opts.cwd = expandTilde(opts.cwd);
  if (opts.hive) opts.hive = { ...opts.hive, cwd: expandTilde(opts.hive.cwd) };
  // Which CLI is this? Explicit wins; else inferred from the binary
  // (claude/codex/grok/agy). Non-Claude providers skip every Claude-only spawn step
  // below. Persist the resolved provider onto opts (+ hive meta) so the registry
  // record and downstream provider-aware steps agree on one value.
  const provider = inferAgentProvider(opts.command, opts.provider ?? opts.hive?.provider);
  const claudeProvider = isClaudeProvider(provider);
  opts.provider = provider;
  if (opts.hive) opts.hive = { ...opts.hive, provider };
  // ── Missing engine CLI → run its installer visibly (pre-spawn) ───────────────
  // If the agent's engine binary (claude/codex/…) isn't installed, spawning it
  // just dies with "— process exited (code 1) —" and the user has no idea why.
  // Detect the absent binary BEFORE spawning and, in this SAME terminal, print a
  // banner + RUN the provider's install command so the user can watch it (and
  // complete any interactive sign-in). On a CLEAN install exit the PTY-exit handler
  // auto restart-and-continues — it re-runs THIS spawn (with noAutoInstall) so the
  // freshly-installed CLI launches in the SAME pty/window, no user click. STRICTLY
  // pre-spawn: a non-zero exit from a CLI that DID start never reaches here, so there
  // is no install loop; and the relaunch's noAutoInstall guarantees the installer
  // can't fire twice. Providers with no known installer get a manual hint only (and
  // are NOT armed for relaunch) — nothing arbitrary is ever auto-run. We short-circuit
  // BEFORE worktree/hive/Claude-flag setup: ptyToAgent + worktreePaths stay unset for
  // this id, so when the install PTY exits teardownPty is a harmless no-op (the agent
  // isn't archived and no worktree is torn down) before the relaunch takes over.
  {
    const bin = opts.command.trim().split(/\s+/)[0] || opts.command;
    if (bin && !opts.noAutoInstall && !ptyManager.isCommandAvailable(bin)) {
      // The installer commands are `npm install -g …`. Probe for npm the same way
      // we probe for the engine CLI, so a no-Node machine gets the node-free rung
      // (or an honest manual hint) instead of watching `npm: not found` scroll by.
      // An npm whose Node is BELOW the floor counts as unavailable: founder rule
      // (2026-08-07) is "their Node newer than ours → leave it alone; absent or
      // older → install the latest stable for them".
      const npmAvailable =
        ptyManager.isCommandAvailable('npm') &&
        nodeIsUsable(detectNodeVersion(ptyManager.commandPath('node')));
      // Only reach the network when we actually need to (npm missing/too old);
      // resolveNodeInstaller is timeout-bounded and returns null offline, which
      // simply drops the ladder to the native/manual rung.
      const nodeInstaller = npmAvailable ? null : await resolveNodeInstaller();
      const rung = chooseInstallRung(installInfoForProvider(provider), npmAvailable, nodeInstaller);
      const res = ptyManager.spawn(
        {
          id: opts.id,
          cwd: opts.cwd,
          command: bin,
          cols: opts.cols,
          rows: opts.rows,
          shellScript: buildMissingCliScript(bin, provider, npmAvailable, process.platform, nodeInstaller)
        },
        owner
      );
      // Arm auto restart-and-continue: when this installer PTY exits cleanly, the
      // exit handler re-runs the spawn so the just-installed CLI launches in place
      // (no user click). Only when an installer actually RAN (a provider with no
      // bundled installer just prints a manual hint and exits 0 — relaunching there
      // would spawn the still-missing binary and die) and the PTY actually started.
      // …keyed on the RUNG, not on `installCommand`: the manual rung prints a hint
      // and exits 0, and relaunching there would just respawn the still-missing
      // binary and die with the bare "process exited (code 1)" this whole path exists
      // to replace.
      if (res.ok && rung.command) {
        pendingInstallRelaunch.set(opts.id, { opts, owner, bin });
      }
      syncKeepAwake();
      return res;
    }
  }
  // Git isolation: when requested and the cwd is a real repo, give this agent
  // its own worktree on an `agent/<id>` branch so it can't clobber other agents'
  // (or the user's) working tree — AND so it never sits on the protected branch.
  //
  // FAIL-CLOSED (security): when isolation is explicitly requested against a real
  // repo, a worktree failure must ABORT the spawn — we must NOT fall back to the
  // shared cwd, because the shared checkout is (typically) on `main`, and dropping
  // an agent there is exactly the "agent can push to main" hole this whole gate
  // exists to close. The prior behaviour logged and continued on the shared cwd;
  // that is the fail-OPEN bug Codex flagged. If a caller truly wants best-effort
  // isolation it can pass `isolate:'best-effort'` (string) instead of `true`.
  //
  // NOTE: the restore flow passes isolate:false and re-enters the existing
  // worktree by cwd, so it never reaches here. `addWorktree` now re-attaches to
  // the agent's OWN existing branch on respawn (never base), so a stale
  // isolate:true recipe against an existing worktree path re-attaches instead of
  // landing on base.
  const isolateBestEffort = opts.isolate === 'best-effort';
  if ((opts.isolate === true || isolateBestEffort) && await isRepo(opts.cwd)) {
    let isolated = false;
    let isoErr = 'unknown';
    try {
      const origCwd = opts.cwd;
      const wtRoot = join(readConfig().harnessHome ?? origCwd, 'worktrees');
      // The id is renderer-supplied (validated only as a string). Slugify it so a
      // crafted id can't inject path separators, then assert the resolved path
      // stays under the worktrees root (defends against bare '..' that slugify
      // leaves intact).
      const seg = (opts.hive?.id ?? opts.id).replace(/[^A-Za-z0-9._-]/g, '-');
      const wtPath = join(wtRoot, seg);
      if (!resolve(wtPath).startsWith(resolve(wtRoot) + sep)) {
        isoErr = `refusing unsafe worktree path for id: ${opts.hive?.id ?? opts.id}`;
        console.error('[worktree]', isoErr);
      } else {
        // Resolve the PR base branch from the agent's project (its default
        // branch), falling back to the checkout's current branch, then 'main'.
        // The project also fixes the canonical repo the broker pushes/PRs to.
        const agentIdForCtx = opts.hive?.id ?? opts.id;
        const projList = readConfig().projects ?? [];
        const proj = (opts.hive?.projects ?? [])
          .map((pid) => projList.find((p) => p.id === pid))
          .find((p) => !!p);
        const br = await getBranch(origCwd);
        const baseBranch = proj?.defaultBranch
          || ('current' in br && br.current ? br.current : 'main');
        // Main-generated, validated agent/<owner>/<task> branch. Owner = agent id;
        // task defaults to 'work' (a per-task branch is derived by the broker at
        // publish time from the claimed task; the spawn-time branch is the agent's
        // working branch).
        const branch = agentBranchName(agentIdForCtx, 'work');
        const wt = await addWorktree(origCwd, wtPath, baseBranch, branch);
        if (wt.ok) {
          opts.cwd = wtPath;
          worktreePaths.set(opts.id, wtPath);
          worktreeOrigins.set(opts.id, origCwd);
          isolated = true;
          // Establish the authoritative git context for the broker.
          gitContexts.set({
            sessionId: opts.id,
            agentId: agentIdForCtx,
            agentName: opts.hive?.name,
            orgRole: opts.hive?.orgRole,
            worktreePath: wtPath,
            originRepo: origCwd,
            branch: wt.branch ?? branch,
            projectId: proj?.id ?? null,
            baseBranch,
            createdAt: Date.now()
          });
          // Grant this session a git-broker capability token + inject the broker
          // URL/token into the agent's env so `md-git` can reach it. The token is
          // a random handle (no credential); revoked in teardownPty. Only isolated
          // agents (with a git context) get it.
          // Wait (bounded) for the broker to finish binding if a spawn races
          // startup (#18) — otherwise an early agent silently gets no token and
          // md-git is dead for its whole session.
          if (gitBroker && !gitBroker.running()) {
            const deadline = Date.now() + 5000;
            while (!gitBroker.running() && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 100));
            }
          }
          if (gitBroker?.running()) {
            const gbToken = gitBroker.grant(opts.id, agentIdForCtx);
            opts.env = { ...(opts.env ?? {}), MD_GIT_BROKER_URL: gitBroker.url(), MD_GIT_BROKER_TOKEN: gbToken };
          } else {
            console.error('[gitBroker] not ready at spawn — agent', agentIdForCtx, 'has NO md-git access this session');
          }
        } else {
          isoErr = wt.error ?? 'addWorktree failed';
          console.error('[worktree] addWorktree failed:', isoErr);
        }
      }
    } catch (e) {
      isoErr = e instanceof Error ? e.message : String(e);
      console.error('[worktree] isolation failed:', e);
    }
    if (!isolated && !isolateBestEffort) {
      // Fail closed: do NOT spawn on the shared checkout (likely `main`).
      return {
        ok: false,
        error:
          `git isolation failed — refusing to spawn on the shared checkout to keep the agent off the protected branch: ${isoErr}`
      };
    }
  }
  // Proxy-tier CLIs (qwen/crush) route their LLM traffic through a loopback sidecar
  // whose UPSTREAM is read from the preset's bridge.baseUrlEnv inside hive.ensureAgent.
  // For the local-LLM path, feed the user's configured base URL as that upstream so the
  // proxy forwards to their endpoint (Ollama/LM Studio/vLLM). Set on process.env BEFORE
  // ensureAgent reads it. (Crush's baseUrlEnv is an inert sentinel used ONLY as this
  // upstream source; its real routing is the per-agent CRUSH_GLOBAL_CONFIG base_url.)
  if (opts.hive && (provider === 'crush' || provider === 'qwen')) {
    const bridge = providerPreset(provider).bridge;
    const baseUrl = readConfig().providerBaseUrls?.[provider];
    if (bridge && bridge.kind === 'proxy' && baseUrl) process.env[bridge.baseUrlEnv] = baseUrl;
  }
  // If the agent carries hive metadata, provision its workspace and add
  // provider-specific spawn injection. Non-Claude providers get shared AGENT_*
  // env only; Claude Code also gets prompt/settings hook args.
  // Protocol seed that must be TYPED into a bare TUI after boot (Crush —
  // seedDelivery:'type-into-tui') rather than passed on argv. Surfaced in the spawn
  // result so the renderer types it through the per-pty write-chain. (ondev-b)
  let seedPrompt: string | undefined;
  // Whether hook/settings provisioning (which wires the approval-gate shim via
  // --settings) actually succeeded. A gate-required worker MUST NOT launch if this
  // failed — it would run with no hooks and auto-allow every tool (Codex R3 P1-3).
  let hiveProvisioned = false;
  if (opts.hive && hive.enabled()) {
    try {
      const inj = await hive.ensureAgent(
        { ...opts.hive, cwd: opts.cwd, provider },
        {
          semanticMemory: memory.active(),
          knowledgeGraph: knowledge.active(),
          theme: readConfig().terminalTheme ?? 'light',
          // W3 — default-MCP consent state + the bundled skills source dir.
          mcpDefaults: readConfig().mcpDefaults,
          // Office MCP library (user-imported): only entries granted to THIS agent
          // (by id/role) + enabled are provisioned; secrets resolved main-only.
          userMcpServers: readConfig().userMcpServers,
          resolveUserMcpSecret: (serverId, key) => integrations.getSecret(userMcpSecretRef(serverId, key)),
          skillsDir: skillsResourceDir(),
          // Gate the read-only Apple Notes agent tool on the same opt-in as the
          // meeting cross-referencer (default OFF). Prompt + launcher both refuse
          // unless this is true, so a stale TCC grant can't leak private Notes.
          notesToolEnabled: (readConfig().meeting ?? {}).crossRefNotes === true,
          // Advertise the read-only md-mail tool only when the office currently shares
          // ≥1 connected Gmail/Outlook account with workers. The token is granted
          // separately below and the broker re-checks consent per op.
          mailToolEnabled: mailConsentEnabled()
        }
      );
      opts.args = [...(opts.args ?? []), ...inj.args];
      seedPrompt = inj.seedPrompt;
      hiveProvisioned = true;
      // Point the agent's mempalace CLI at the shared palace + the `kg` CLI at the
      // enterprise knowledge store (both no-ops / empty when their flags are off).
      opts.env = { ...(opts.env ?? {}), ...inj.env, ...memory.env(), ...knowledge.env() };

      // GOD-ONLY: grant a task-broker capability + inject its URL/token so the
      // orchestrator's `md-task` CLI can reach the loopback TaskBroker. The god is
      // typically NOT worktree-isolated, so this MUST live here (in the all-provider
      // hive block) rather than inside the git-isolation branch above. Workers never
      // get a token — the broker also re-checks (per op) that the session is still a
      // live god, so a stolen token from a demoted session fails. If the broker isn't
      // up yet, wait briefly (a spawn racing startup) so god isn't stranded without
      // its only ledger-write path.
      const agentIdForTask = opts.hive.id;
      if (opts.hive.isGod) {
        // Guard against a DUPLICATE spawn on a session id that's already a LIVE pty:
        // grant() rotates (revokes-then-mints), which would strand the existing god's
        // token before ptyManager rejects the dupe. Only (re)grant when this id has no
        // live pty (a genuine respawn reuses the id only AFTER teardownPty cleared it).
        const dupLive = ptyManager.list().some((p) => p.id === opts.id);
        if (dupLive) {
          console.warn('[taskBroker] spawn id', opts.id, 'already live — not rotating md-task token');
        } else {
          if (taskBroker && !taskBroker.running()) {
            const deadline = Date.now() + 5000;
            while (!taskBroker.running() && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 100)); }
          }
          if (taskBroker?.running()) {
            const ttToken = taskBroker.grant(opts.id, agentIdForTask);
            opts.env = { ...(opts.env ?? {}), MD_TASK_BROKER_URL: taskBroker.url(), MD_TASK_BROKER_TOKEN: ttToken };
          } else {
            console.error('[taskBroker] not ready at spawn — god', agentIdForTask, 'has NO md-task access this session');
          }
        }
      }

      // MAIL broker grant — inject MD_MAIL_BROKER_* so this agent's `md-mail` CLI can
      // reach the loopback MailBroker, but ONLY when the office currently shares ≥1
      // mailbox with workers (exposeToWorkers). The broker also re-checks consent per
      // op, so this is defence-in-depth: a session spawned while consent was off gets
      // no token; one spawned while on loses access the moment consent is revoked. A
      // duplicate live pty must not rotate an existing token (mirrors the god guard).
      if (mailConsentEnabled()) {
        const dupLiveMail = ptyManager.list().some((p) => p.id === opts.id);
        if (dupLiveMail) {
          console.warn('[mailBroker] spawn id', opts.id, 'already live — not rotating md-mail token');
        } else {
          if (mailBroker && !mailBroker.running()) {
            const deadline = Date.now() + 5000;
            while (!mailBroker.running() && Date.now() < deadline) { await new Promise((r) => setTimeout(r, 100)); }
          }
          if (mailBroker?.running()) {
            const mToken = mailBroker.grant(opts.id, opts.hive.id);
            opts.env = { ...(opts.env ?? {}), MD_MAIL_BROKER_URL: mailBroker.url(), MD_MAIL_BROKER_TOKEN: mToken };
          } else {
            console.error('[mailBroker] not ready at spawn — agent', opts.hive.id, 'has NO md-mail access this session');
          }
        }
      }
    } catch (e) {
      // Hive provisioning is best-effort; never block a spawn on it.
      console.error('[hive] ensureAgent failed:', e);
    }
  }
  // Long-run guardrails + tiering (Lane A #6.4/#6.6). All additive to the args
  // already assembled (incl. the hive injection); an explicit choice always wins.
  // Set when an explicit Add Agent "resume session" id couldn't be located and we
  // silently fell back to a fresh session — returned so the dialog can surface it.
  let resumeNotFound = false;
  // Set when `--resume` was actually attached (explicit id or restore-on-restart),
  // so the renderer can skip re-orienting a god/assistant that resumed its thread.
  let didResume = false;
  // Claude-only — these are Claude Code flags; other CLIs carry their own flags
  // in the command string the renderer already built.
  if (opts.hive && claudeProvider) {
    const cfg = readConfig();
    const args = opts.args ?? [];
    // Model precedence: an explicit per-agent --model (from the renderer) wins;
    // else the user's global defaultModel; else the role-based default tier. The
    // GOD is special-cased: it has its own engine config (godProvider/godModel), so
    // modelForRole resolves it and that wins over the worker-oriented defaultModel.
    if (!args.includes('--model')) {
      const m = opts.hive.isGod
        ? modelForRole(opts.hive, cfg)
        : cfg.defaultModel ?? modelForRole(opts.hive, cfg);
      if (m) args.push('--model', m);
    }
    // Name the Remote Control session after the agent (Michael, Jim, Dev1…) so it
    // is identifiable in claude.ai / the mobile app. Otherwise Claude defaults the
    // prefix to the machine hostname (e.g. "vyapaks-macbook-pro-…"), which is
    // opaque when several agents run at once — especially with remoteControlAtStartup
    // on, where RC auto-enables for every session. Slugify the friendly name into a
    // single safe token; Claude still appends its own random suffix for uniqueness.
    if (!args.includes('--remote-control-session-name-prefix')) {
      const label = (opts.hive.name || opts.hive.id || '')
        .trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
      if (label) args.push('--remote-control-session-name-prefix', label);
    }
    // Coarse runaway cap.
    if (typeof cfg.maxTurns === 'number' && cfg.maxTurns > 0 && !args.includes('--max-turns')) {
      args.push('--max-turns', String(cfg.maxTurns));
    }
    // Resume: an explicit session id (Add Agent "resume session" field, #2) wins,
    // else this agent's last recorded session (#1 restore-on-restart / #6.6a).
    // Seed the transcript into the target cwd's Claude project dir first — Claude
    // keys sessions by cwd, so a session started elsewhere is invisible until its
    // `.jsonl` is copied across. Only attach `--resume` if the transcript is
    // actually present (already or after the copy); otherwise fall back to a fresh
    // session rather than launching a `--resume` against a missing id.
    const explicitSid = typeof opts.resumeSessionId === 'string' ? opts.resumeSessionId.trim() : '';
    const sid = explicitSid || (opts.resume === true ? hive.lastSession(opts.hive.id) : undefined);
    if (sid && !args.includes('--resume')) {
      if (seedSessionTranscript(opts.cwd, sid)) {
        args.push('--resume', sid);
        didResume = true;
      } else if (explicitSid) {
        // The user typed a session id in the Add Agent dialog but it isn't in any
        // Claude project dir — we fall back to a FRESH session rather than a broken
        // `--resume`. Make that non-silent: warn on the floor and flag it back to
        // the renderer so the dialog can tell the user 'started fresh'.
        console.warn(`[resume] session "${explicitSid}" not found in any Claude project dir — starting a fresh session`);
        resumeNotFound = true;
      }
    }
    opts.args = args;
  }
  // Idempotent session resume on respawn (#6.6a) — provider-aware: Claude
  // `--resume <sid>`, Grok `--resume <sid>`, Antigravity `--conversation <id>`.
  // The recorded session id comes from hook payloads, so
  // a restored worker continues its prior CLI session. Only when requested AND a
  // prior id exists for this agent.
  // Claude resume — incl. transcript seeding + only-attach-when-present — is
  // handled in the Claude-only block above; this generic flag path covers the
  // other CLIs (it must not blindly attach `--resume` when the seed failed).
  if (opts.hive && !claudeProvider) {
    const preset = providerPreset(provider);
    const rf = preset.resumeFlag;
    const rsub = preset.resumeSubcommand;
    // An id typed into Add Agent's "resume session" field wins; otherwise fall
    // back to this agent's own recorded session (restart-in-place). Previously
    // resumeSessionId was read ONLY in the Claude branch, so a Codex agent
    // silently ignored it and started a brand-new empty session.
    const typedSid = typeof opts.resumeSessionId === 'string' ? opts.resumeSessionId.trim() : '';
    const sid = typedSid || (opts.resume === true ? hive.lastSession(opts.hive.id) : undefined);
    if (sid && rf) {
      const args = opts.args ?? [];
      if (!args.includes(rf)) { args.push(rf, sid); opts.args = args; didResume = true; }
    } else if (sid && rsub) {
      // Subcommand form (Codex): `codex resume [OPTIONS] [SESSION_ID]` — the
      // subcommand MUST be argv[0], the id trails the flags. Codex indexes
      // sessions in state_5.sqlite, so a fresh agent's empty CODEX_HOME can't
      // resume by id. If this agent's own home already has the session, resume in
      // place; otherwise point CODEX_HOME at the agent home that OWNS it (that
      // home has both the rollout and the sqlite index).
      const myHome = (opts.env ?? {}).CODEX_HOME;
      const agentsRoot = myHome ? dirname(dirname(myHome)) : '';
      const ownerHome = agentsRoot ? findCodexHomeForSession(sid, agentsRoot) : null;
      if (!ownerHome) {
        console.warn(`[resume] codex session "${sid}" not found in any agent CODEX_HOME - starting fresh`);
        if (typedSid) resumeNotFound = true;
      } else {
        if (ownerHome !== myHome) opts.env = { ...(opts.env ?? {}), CODEX_HOME: ownerHome };
        const args = opts.args ?? [];
        // Positional order matters: `codex resume [OPTIONS] [SESSION_ID] [PROMPT]`.
        // The hive identity prompt rides in `args` as a POSITIONAL (codex has no
        // prompt flag), so the id must come BEFORE it — appending the id last made
        // codex read the prompt as SESSION_ID ("No saved session found with ID
        // You are \"Dev2\"…") and the id as the prompt.
        if (args[0] !== rsub) { opts.args = [rsub, sid, ...args]; didResume = true; }
        console.log('[resume] codex resume', sid, 'in', ownerHome);
      }
    }
  }
  if (opts.requireResume === true && !didResume) {
    return {
      ok: false,
      error: 'Existing session could not be resumed; no replacement process was started.',
      ...(resumeNotFound ? { resumeNotFound: true } : {})
    };
  }
  // Feature A — PREPARE this spawn's approval runtime. We MINT the runtimeId here
  // and inject it into the child env (HIVE_RUNTIME_ID) so every hook the child
  // fires is bound to THIS spawn (the shim echoes it into the payload). But we do
  // NOT commit ptyToAgent / control.setRuntime until AFTER ptyManager.spawn
  // succeeds — a rejected duplicate spawn must not clear the gate on the live
  // worker that already owns this id (Codex P1-3). Classification is from the
  // ACTUAL argv (parsed as tokens, not flattened text) — never live config.
  let approvalSeed: { agentId: string; runtimeId: string; unattended: boolean; tools: string[] } | null = null;
  if (opts.hive?.id) {
    // Two-phase so a seeding FAILURE for a gate-required worker aborts the spawn
    // rather than launching it ungated (Codex R2 P1-3). We first classify; if the
    // worker is unattended with a non-empty policy, the seed MUST succeed and the
    // child MUST carry HIVE_GATE_TOOLS (so its shim fails closed when the harness
    // is unreachable). Any throw in that case → abort. A non-gated worker never
    // blocks spawn on seeding.
    const agentId = opts.hive.id;
    let seedErr: unknown = null;
    let gateRequired = false;
    // Worst-case guard: if seeding throws before we can classify, treat a
    // claude bypass worker as potentially gate-required so we abort rather than
    // launch it ungated. Computed defensively (its own try) so it can't itself
    // throw out of the guard.
    let couldBeGated = false;
    try { couldBeGated = claudeProvider && argvHasBypassPermissions(opts.command, opts.args) && !(!!opts.hive.isGod || hive.isGod(agentId)); }
    catch { couldBeGated = claudeProvider; }
    try {
      const isBypass = argvHasBypassPermissions(opts.command, opts.args);
      const isGod = !!opts.hive.isGod || hive.isGod(agentId);
      const unattended = claudeProvider && isBypass && !isGod;
      // Read the AUTHORITATIVE projects/floater flag from the registry (ensureAgent
      // ran above and merged them) — opts.hive omits them on restore/revive paths
      // (Codex P1-2). Fall back to opts.hive for a brand-new agent not yet written.
      const rec = hive.getAgent(agentId);
      const pol = { projects: rec?.projects ?? opts.hive.projects, canWorkAnyProject: rec?.canWorkAnyProject ?? opts.hive.canWorkAnyProject };
      const tools = unattended ? projects.effectiveApprovalTools(pol) : [];
      gateRequired = unattended && tools.length > 0;
      const runtimeId = `rt_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
      opts.env = { ...(opts.env ?? {}), HIVE_RUNTIME_ID: runtimeId };
      // The shim reads HIVE_GATE_TOOLS to know which PreToolUse calls to hard-deny
      // if it can't reach the harness. Only set for a gated worker.
      if (gateRequired) opts.env.HIVE_GATE_TOOLS = JSON.stringify(tools);
      approvalSeed = { agentId, runtimeId, unattended, tools };
    } catch (e) { seedErr = e; }
    // Roll back resources provisioned BEFORE these pre-spawn refusals (worktree,
    // broker grants) so a refused spawn can't leak a git worktree or a live broker
    // capability keyed to this id (Codex R4 P2). No PTY exists yet, so we don't
    // archive the agent — just release what we allocated.
    const rollbackPreSpawn = (): void => {
      try { integrationBroker.revoke(opts.id); } catch { /* best-effort */ }
      try { gitBroker?.revoke(opts.id); } catch { /* best-effort */ }
      try { taskBroker?.revoke(opts.id); } catch { /* best-effort */ }
      try { mailBroker?.revoke(opts.id); } catch { /* best-effort */ }
      const wt = worktreePaths.get(opts.id);
      if (wt) {
        const origCwd = worktreeOrigins.get(opts.id) ?? opts.cwd;
        worktreePaths.delete(opts.id);
        worktreeOrigins.delete(opts.id);
        gitContexts.delete(opts.id);
        try { void removeWorktree(origCwd, wt); } catch { /* best-effort */ }
      }
    };
    if (seedErr && (gateRequired || couldBeGated)) {
      // A worker that SHOULD be gated but whose seed failed must not launch — it
      // would auto-allow the very tools we mean to hold for a human. When the
      // failure happened before we could classify, `couldBeGated` still forces the
      // safe refusal for any claude bypass worker.
      rollbackPreSpawn();
      return { ok: false, error: 'approval-gate seeding failed; refusing to spawn an ungated bypass worker' };
    }
    // The gate lives in the hook shim, which is wired ONLY when ensureAgent
    // provisioned the agent's --settings. If provisioning did not happen for a
    // gate-required (or possibly-gated) claude bypass worker, the shim never runs
    // and every tool auto-allows — refuse the spawn (Codex R3/R4 P1-3). This holds
    // even if the hive is disabled: a bypass worker with no gate must not launch.
    if (!hiveProvisioned && (gateRequired || couldBeGated)) {
      rollbackPreSpawn();
      return { ok: false, error: 'approval-gate hooks were not provisioned; refusing to spawn an ungated bypass worker' };
    }
  }
  // Pre-accept Claude Code's bypass-mode warning + folder-trust dialog so the
  // agent (spawned with --permission-mode bypassPermissions) doesn't stall on an
  // interactive prompt it can't answer and exit code 1. Best-effort, never blocks.
  // Claude-only — other CLIs handle their own permission UX.
  if (claudeProvider) {
    try { ensureClaudePermissionsAccepted(opts.cwd); } catch { /* never block spawn */ }
  }
  // Suppress first-run interactive prompts for providers that need it (e.g. Codex
  // directory-trust gate via CODEX_NON_INTERACTIVE). Merges into any env already
  // set on opts.
  const nonInteractiveEnv = nonInteractiveEnvForProvider(provider);
  if (Object.keys(nonInteractiveEnv).length > 0) {
    opts.env = { ...(opts.env ?? {}), ...nonInteractiveEnv };
  }
  // ── BYOK keys + per-provider config for the non-Claude CLI engines (v0.3.1) ──
  // OpenCode / Crush / pi / qwen read BYOK API keys from standard env vars and, for
  // the local-LLM path, a per-provider base URL. Keys are write-only in the broker
  // (read MAIN-ONLY here, never logged); base URLs ride HarnessConfig. Claude/codex
  // use their own login, so they skip this. Pam guardrails #3/#4/#5.
  if (opts.hive && (provider === 'opencode' || provider === 'crush' || provider === 'pi' || provider === 'qwen')) {
    const cfg = readConfig();
    const extra: Record<string, string> = {};
    // 1) BYOK keys — LEAST-PRIVILEGE (Pam/Jim NIT-2): inject ONLY the key for the
    //    spawned model's provider prefix when we can identify it; fall back to all
    //    stored keys when the model/prefix is unknown (default model, qwen slugs,
    //    custom). Reduces the blast radius vs handing every CLI all keys.
    const modelIdx = (opts.args ?? []).indexOf('--model');
    const modelSlug = modelIdx >= 0 ? (opts.args?.[modelIdx + 1] ?? '') : '';
    const prefix = modelSlug.includes('/') ? modelSlug.split('/')[0].toLowerCase() : '';
    const PREFIX_BACKEND: Record<string, string> = {
      anthropic: 'anthropic', openai: 'openai', google: 'google', gemini: 'google', groq: 'groq', openrouter: 'openrouter'
    };
    const scoped = PREFIX_BACKEND[prefix];
    const backends = scoped ? [scoped] : Object.keys(BACKEND_KEY_ENV);
    for (const backend of backends) {
      const key = integrations.getSecret(providerKeyRef(backend));
      if (!key) continue;
      extra[BACKEND_KEY_ENV[backend]] = key;
      // OpenCode/AI-SDK's Google provider reads GOOGLE_GENERATIVE_AI_API_KEY, not
      // GEMINI_API_KEY — inject both so google/* authenticates (Jim NIT #1).
      if (backend === 'google') extra.GOOGLE_GENERATIVE_AI_API_KEY = key;
    }
    // 2) Floor auto-state for pi's bundled extension auto-allow (guardrail #5): it
    //    only auto-approves tool calls when this is '1' (i.e. floor auto mode on).
    extra.HIVE_AUTO_APPROVE = cfg.autoMode ? '1' : '0';
    // 3) OpenCode's auto-approve + local provider live in its single config-injection
    //    env var, built dynamically so permission:allow is GATED on autoMode (#2).
    if (provider === 'opencode') {
      const oc: Record<string, unknown> = { autoupdate: false };
      if (cfg.autoMode) oc.permission = { edit: 'allow', bash: 'allow', webfetch: 'allow' };
      const baseUrl = cfg.providerBaseUrls?.opencode;
      if (baseUrl) {
        // Register the model id the user actually selects (the part after 'local/')
        // so `--model local/<id>` resolves; default to 'local'. Without this the
        // dropdown's `local/llama3` failed against a config that only declared model
        // 'local' (Jim verify-opencode MUST-FIX #2).
        const localModel = (prefix === 'local' && modelSlug.slice(6)) || 'local';
        oc.provider = {
          local: { npm: '@ai-sdk/openai-compatible', name: 'Local (self-hosted)', options: { baseURL: baseUrl }, models: { [localModel]: { name: localModel } } }
        };
      }
      extra.OPENCODE_CONFIG_CONTENT = JSON.stringify(oc);
    }
    opts.env = { ...(opts.env ?? {}), ...extra };
  }
  // Codex Remote is daemon-based (there is no `/remote-control` slash command).
  // Start/enable the daemon under this agent's isolated CODEX_HOME and connect
  // the TUI to it so the thread is visible in ChatGPT mobile. Best-effort: an
  // unavailable/older Codex install still gets a normal local terminal.
  if (provider === 'codex' && opts.hive?.id) {
    await enableCodexRemoteForSpawn(opts, opts.hive.id);
  }
  const res = ptyManager.spawn(opts, owner);
  if (res.ok) {
    analytics.track('agent_spawned', { provider });
    // Only NOW that the PTY is genuinely live: bind it to its agent and seed the
    // approval runtime with the SAME id we injected into the child env. A rejected
    // spawn (e.g. duplicate id) leaves the incumbent worker's gate untouched.
    if (opts.hive?.id) ptyToAgent.set(opts.id, opts.hive.id);
    if (approvalSeed) {
      const gateRequired = approvalSeed.unattended && approvalSeed.tools.length > 0;
      try {
        control.setRuntime(approvalSeed.agentId, approvalSeed.runtimeId, approvalSeed.unattended, approvalSeed.tools);
        ptyToRuntime.set(opts.id, approvalSeed.runtimeId);
      }
      catch (e) {
        // If we could NOT commit the gate for a gate-required worker, the live PTY
        // would run ungated (HookServer's approvalRequired returns false without a
        // seeded runtime). A graceful kill is only SIGHUP + a delayed SIGKILL, so
        // the worker could run a policy tool during the grace window. HARD-KILL the
        // whole process group IMMEDIATELY (SIGKILL) so it can execute nothing, then
        // tear down. (Codex R3/R4 P1-3.) Non-gated workers just proceed.
        if (gateRequired) {
          console.error('[control] setRuntime failed for a gated worker — hard-killing the ungated PTY:', e);
          try {
            const pid = ptyManager.list().find((p) => p.id === opts.id)?.pid;
            if (typeof pid === 'number') hardKillTree(pid); // synchronous SIGKILL to the group
          } catch { /* fall through to graceful teardown */ }
          try { ptyManager.kill(opts.id); } catch { /* best-effort */ }
          try { teardownPty(opts.id); } catch { /* best-effort */ }
          return { ok: false, error: 'approval-gate runtime commit failed; spawned PTY was terminated to avoid an ungated bypass worker' };
        }
        /* non-gated: never block spawn on approval-policy seeding */
      }
    }
  }
  syncKeepAwake(); // arm the power-save blocker while ≥1 agent PTY is alive (#18)
  // Hand the resolved worktree path back to the renderer so it can persist it on
  // the agent (only set when isolation actually provisioned a worktree above).
  // The restore flow re-enters this exact worktree (cwd = worktreePath) so a
  // restored isolated agent resumes in the CORRECT checkout, not the base repo.
  const worktreePath = worktreePaths.get(opts.id);
  // `cwd` echoes back the TILDE-EXPANDED absolute path so the renderer's agent
  // record matches what the registry and the PTY actually used.
  return { ...res, cwd: opts.cwd, ...(worktreePath ? { worktreePath } : {}), ...(resumeNotFound ? { resumeNotFound: true } : {}), ...(didResume ? { resumed: true } : {}), ...(seedPrompt ? { seedPrompt } : {}) };
}
ipcMain.handle('pty:write', (_evt, id: string, data: string) => {
  if (typeof id !== 'string' || typeof data !== 'string') return { ok: false, error: 'invalid args' };
  return ptyManager.write(id, data);
});
ipcMain.handle('pty:resize', (_evt, id: string, cols: number, rows: number) => {
  if (typeof id !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') return { ok: false, error: 'invalid args' };
  return ptyManager.resize(id, cols, rows);
});
ipcMain.handle('pty:redraw', (_evt, id: string) => {
  if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
  return ptyManager.redraw(id);
});
ipcMain.handle('pty:kill', (_evt, id: string) => {
  if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
  // Kill the process, then run the shared lifecycle teardown (archive the agent,
  // remove its isolated worktree, drop the maps). teardownPty is idempotent, so
  // node-pty firing onExit once the child actually dies is a harmless no-op.
  const res = ptyManager.kill(id);
  teardownPty(id);
  return res;
});
ipcMain.handle('pty:list', () => ptyManager.list());

// Resolve a pasted Claude session id to the cwd it originally ran in, so the Add
// Agent dialog can auto-fill the folder for a resume (#2 zero-step resume). Reads
// the cwd from a transcript record; null when the id is invalid/unknown.
ipcMain.handle('session:resolveCwd', (_evt, sessionId: unknown) =>
  (typeof sessionId === 'string' ? resolveSessionCwd(sessionId) : null));

// ─── IPC: clipboard ─────────────────────────────────────────────────────────
ipcMain.handle('app:copyToClipboard', (_evt, text: unknown) => {
  if (typeof text !== 'string') return { ok: false, error: 'invalid text' };
  try { clipboard.writeText(text); return { ok: true }; }
  catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});
ipcMain.handle('app:readClipboard', () => {
  try { return clipboard.readText(); } catch { return ''; }
});
// NOTE: the terminal theme is mirrored into each agent's per-session Claude
// settings at spawn (hive.ensureAgent theme option) — deliberately NOT via
// `claude config set -g theme`, which would also restyle the user's own
// Claude sessions outside the app.

// ─── IPC: git broker — PR panel reads + HUMAN-ONLY merge ────────────────────
// These are reachable ONLY from a validated app window (never the agent broker
// socket). Merge runs gh with the user's creds, bound to the exact head SHA.

/** Validate that an IPC event came from a real, live app window whose frame is
 *  the main frame — the guard for privileged (merge) operations. */
function senderIsTrustedWindow(evt: Electron.IpcMainInvokeEvent): boolean {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win || win.isDestroyed()) return false;
  if (!allWindows.has(win) && win !== mainWindow) return false;
  // Must be the window's MAIN frame, not a sub-frame/iframe (#11).
  try {
    const sf = evt.senderFrame;
    if (sf) {
      if (sf.parent) return false;
      if (sf !== evt.sender.mainFrame) return false;
      // Only the packaged app origin may drive privileged IPC. In dev the app is
      // served over http(s) from the vite dev server; in prod it's file://. We
      // reject anything that navigated to a remote http(s) origin in prod.
      const u = sf.url || '';
      const okScheme = u.startsWith('file:') || u.startsWith('app://')
        || (!app.isPackaged && (u.startsWith('http://localhost') || u.startsWith('http://127.0.0.1') || u.startsWith('http://[::1]')));
      if (!okScheme) return false;
    }
  } catch { /* older electron — fall back to window-membership check above */ }
  return true;
}

/** Build the GitMergeDeps (same runner + clean auth env as the broker). */
function gitMergeDeps(): import('./gitMerge').GitMergeDeps {
  return {
    resolveExe: (t) => ptyManager.commandPath(t),
    authEnv: buildGitBrokerAuthEnv,
    brokerWorkDir: ensureGitBrokerWorkDir,
    audit: (e) => {
      // Reuse the broker audit log; tag it as a human merge.
      appendGitBrokerAudit({ eventId: 'merge', at: e.at, agentId: 'human', op: e.op, repo: e.repo, prNumber: e.prNumber, oid: e.sha, ok: e.ok, error: e.error });
    }
  };
}

/** Resolve the repo (owner/repo) for a projectId, for the PR panel. */
function repoForProject(projectId: string): string | null {
  const p = (readConfig().projects ?? []).find((x) => x.id === projectId);
  return p?.githubRepo && /^[^/\s]+\/[^/\s]+$/.test(p.githubRepo) ? p.githubRepo : null;
}

ipcMain.handle('git:guardStatus', async () => {
  // Honest tiered label for the UI. "best-effort" is the ceiling without an OS
  // sandbox; we NEVER claim "Enforced".
  const suppressed = getLastCredSuppressed();
  return {
    brokerRunning: !!gitBroker && gitBroker.running(),
    credSuppressed: suppressed === true,
    // tier: 'active' once at least one agent spawned with full suppression;
    // 'unknown' before any isolated spawn; 'degraded' if a spawn ran without it.
    tier: suppressed === undefined ? 'unknown' : suppressed ? 'active' : 'degraded'
  };
});

ipcMain.handle('git:prList', async (_evt, projectId: string, state?: string) => {
  const repo = typeof projectId === 'string' ? repoForProject(projectId) : null;
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const { listPrsForPanel } = await import('./gitMerge');
  return listPrsForPanel(repo, gitMergeDeps(), typeof state === 'string' ? state : 'open');
});

ipcMain.handle('git:prView', async (_evt, projectId: string, number: number) => {
  const repo = typeof projectId === 'string' ? repoForProject(projectId) : null;
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const { viewPr } = await import('./gitMerge');
  return viewPr(repo, Number(number), gitMergeDeps());
});

ipcMain.handle('git:prMerge', async (evt, args: { projectId: string; number: number; sha: string; strategy: 'squash' | 'merge' | 'rebase'; deleteBranch?: boolean }) => {
  // HARD GATE: only a trusted app window can invoke merge.
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'merge must be initiated from the app window' };
  if (!args || typeof args.projectId !== 'string') return { ok: false as const, error: 'invalid merge request' };
  const repo = repoForProject(args.projectId);
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const win = BrowserWindow.fromWebContents(evt.sender);
  const { viewPr, mergePr } = await import('./gitMerge');
  const deps = gitMergeDeps();
  // Re-fetch for the native confirm dialog (show the user exactly what merges).
  const cur = await viewPr(repo, Number(args.number), deps);
  if (!cur.ok || !cur.pr) return { ok: false as const, error: cur.error || 'could not fetch PR' };
  if (cur.pr.headSha && args.sha && cur.pr.headSha !== args.sha) {
    return { ok: false as const, error: `head moved since you reviewed (now ${cur.pr.headSha.slice(0, 8)}) — refresh and re-review` };
  }
  const sha = cur.pr.headSha || args.sha;
  const base = cur.pr.baseRefName;
  const strategy = ['squash', 'merge', 'rebase'].includes(args.strategy) ? args.strategy : 'squash';
  // Bind the base to the project's configured default (#12): refuse to merge a PR
  // that targets anything other than the project's known base branch.
  const proj = (readConfig().projects ?? []).find((x) => x.id === args.projectId);
  const expectedBase = proj?.defaultBranch;
  if (expectedBase && base && base !== expectedBase) {
    return { ok: false as const, error: `PR targets '${base}', not the project base '${expectedBase}' — refusing to merge` };
  }
  // Native confirm dialog attached to the window — a real OS gesture, not a
  // renderer modal. Shows repo/#/title/base←head/SHA/strategy.
  const detail =
    `${repo} #${cur.pr.number}\n${cur.pr.title}\n${base} ← ${cur.pr.headRefName}\n` +
    `head ${sha.slice(0, 10)}\nstrategy: ${strategy}\n\nOnly you can merge. This runs with your GitHub credentials.`;
  const choice = await dialog.showMessageBox(win ?? undefined as unknown as BrowserWindow, {
    type: 'warning',
    buttons: ['Cancel', `Merge (${strategy})`],
    defaultId: 0,
    cancelId: 0,
    title: 'Confirm merge',
    message: `Merge PR #${cur.pr.number}?`,
    detail
  });
  if (choice.response !== 1) return { ok: false as const, error: 'cancelled' };
  return mergePr({ repo, number: Number(args.number), sha, base, strategy: strategy as 'squash' | 'merge' | 'rebase', deleteBranch: !!args.deleteBranch }, deps);
});

ipcMain.handle('git:prReady', async (evt, args: { projectId: string; number: number }) => {
  // HUMAN-ONLY: mark a draft PR ready. Only from a trusted app window (#16).
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  if (!args || typeof args.projectId !== 'string') return { ok: false as const, error: 'invalid request' };
  const repo = repoForProject(args.projectId);
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const win = BrowserWindow.fromWebContents(evt.sender);
  const choice = await dialog.showMessageBox(win ?? undefined as unknown as BrowserWindow, {
    type: 'question', buttons: ['Cancel', 'Mark ready'], defaultId: 0, cancelId: 0,
    title: 'Mark PR ready', message: `Mark PR #${args.number} ready for review?`,
    detail: `${repo} #${args.number}\n\nThis takes the PR out of draft so it can be merged.`
  });
  if (choice.response !== 1) return { ok: false as const, error: 'cancelled' };
  const { markReady } = await import('./gitMerge');
  return markReady({ repo, number: Number(args.number) }, gitMergeDeps());
});

// ─── IPC: folder picker ─────────────────────────────────────────────────────
ipcMain.handle('dialog:chooseFolder', async (evt) => {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win) return { ok: false as const, error: 'no window' };
  const res = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Pick a folder'
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
  return { ok: true as const, path: res.filePaths[0] };
});

// ─── IPC: Terminal.app at a folder ──────────────────────────────────────────
ipcMain.handle('terminal:openAtFolder', async (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'invalid cwd' };
  return new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const p = spawn('open', ['-a', 'Terminal', cwd]);
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => resolve({ ok: false, error: e.message }));
    p.on('close', (code) => {
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: err.trim() || `open exited ${code}` });
    });
  });
});

// ─── IPC: integrations (Phase 2 registry — backend for Ryan's Settings UI) ────
// Records are metadata only (config-backed); secrets are encrypted at rest and NEVER
// returned over IPC. `list` redacts secretRef to a `hasSecret` boolean.
ipcMain.handle('integrations:list', () => integrations.listRecordsRedacted());
ipcMain.handle('integrations:templates', () => INTEGRATION_TEMPLATES);
ipcMain.handle('integrations:upsert', (_evt, record: unknown) => integrations.upsertRecord(record));
ipcMain.handle('integrations:setSecret', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { id?: unknown; secret?: unknown };
  if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
  if (typeof p.secret !== 'string' || !p.secret) return { ok: false, error: 'secret required' };
  return integrations.setSecret(secretRefFor(p.id), p.secret);
});
ipcMain.handle('integrations:remove', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { id?: unknown };
  if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
  return integrations.removeRecord(p.id);
});
// ─── IPC: MCP library (import user's Cursor MCP servers) ─────────────────────
// Read-only PREVIEW of importable servers from ~/.cursor/mcp.json (secrets
// redacted to key names / host only), the import action (persists metadata to
// config + secret VALUES to safeStorage), and per-server enable/grant/remove. The
// office library is empty + ungranted by default; nothing is provisioned to an
// agent until the user enables a server AND grants it (by id/role).
ipcMain.handle('mcp:listImportable', () => mcpImport.listImportCandidates());
ipcMain.handle('mcp:import', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { keys?: unknown };
  const keys = Array.isArray(p.keys) ? p.keys.filter((k): k is string => typeof k === 'string') : [];
  if (!keys.length) return { ok: false, error: 'no servers selected' };
  return mcpImport.importServers(keys);
});
ipcMain.handle('mcp:listUser', () => mcpImport.listUserMcpServers());
ipcMain.handle('mcp:updateUser', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { id?: unknown; patch?: unknown };
  if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
  return mcpImport.updateUserMcpServer(p.id, (p.patch ?? {}) as Record<string, never>);
});
ipcMain.handle('mcp:removeUser', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { id?: unknown };
  if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
  return mcpImport.removeUserMcpServer(p.id);
});
// ─── IPC: per-CLI-provider BYOK keys (write-only) ────────────────────────────
// API keys for the backend model-providers the non-Claude CLIs use are stored
// WRITE-ONLY under `apikey:<backend>` in the same encrypted broker. The renderer
// can SET a key and ASK whether one is set (boolean) — it can never read the
// plaintext back. Keys are materialized MAIN-ONLY at spawn (spawnAgentCore). Base
// URLs are non-secret and ride HarnessConfig.providerBaseUrls (normal config save).
ipcMain.handle('providerKey:set', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { backend?: unknown; key?: unknown };
  if (typeof p.backend !== 'string' || !(p.backend in BACKEND_KEY_ENV)) return { ok: false, error: 'unknown backend' };
  if (typeof p.key !== 'string' || !p.key) return { ok: false, error: 'key required' };
  return integrations.setSecret(providerKeyRef(p.backend), p.key);
});
ipcMain.handle('providerKey:has', (_evt, backend: unknown) =>
  typeof backend === 'string' ? integrations.hasSecret(providerKeyRef(backend)) : false);
ipcMain.handle('providerKey:clear', (_evt, backend: unknown) => {
  if (typeof backend !== 'string' || !(backend in BACKEND_KEY_ENV)) return { ok: false, error: 'unknown backend' };
  try { integrations.deleteSecret(providerKeyRef(backend)); return { ok: true }; }
  catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});
// Probe an integration's reachability through the broker's own auth path (admin-only;
// runs in main, so the secret is used but never returned — only the upstream status).
ipcMain.handle('integrations:test', async (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { id?: unknown; path?: unknown };
  if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
  const rec = integrations.getRecord(p.id);
  if (!rec) return { ok: false, error: 'unknown integration' };
  const probe = validateBaseUrl(rec.baseUrl);
  if (!probe.ok) return { ok: false, error: probe.error };
  // Confine the probe path through the SAME gate as the worker forward() path, so an
  // absolute URL / backslash-host / traversal in p.path can't override the origin and
  // exfiltrate the secret to an attacker host. Resolve (and reject) BEFORE the secret
  // is ever materialized, so a bad path never even decrypts it.
  const target = resolveUpstreamUrl(rec.baseUrl, typeof p.path === 'string' ? p.path : '');
  if (!target) return { ok: false, error: 'path escapes the integration baseUrl', code: 'bad_request' };
  const secret = integrations.getSecret(rec.secretRef);
  const headers = buildAuthHeaders(rec.authType, rec.authHeader, secret);
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    const r = await fetch(target, { method: 'GET', headers, redirect: 'manual', signal: ac.signal });
    clearTimeout(timer);
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
});

// ─── IPC: config ────────────────────────────────────────────────────────────
ipcMain.handle('config:get', (): HarnessConfig => readConfig());
ipcMain.handle('config:update', (_evt, patch: Partial<HarnessConfig>) => {
  // Sanitize the GLOBAL approval-tool policy on the way in (same gate the
  // per-project path uses) so junk never persists. Contract-preserving: this
  // handler returns HarnessConfig, so a malformed list is COERCED to its valid
  // subset (blanks/dupes/malformed dropped, capped) rather than failing the
  // whole config write. `effectiveApprovalTools` also re-sanitizes at read time,
  // so even a hand-edited config on disk can never mis-gate a worker.
  let safePatch = patch;
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'approvalTools')) {
    // Coerce (drop bad entries individually) — a single malformed tool name must
    // not silently erase the whole valid list (Codex P1-5). The sanitized value
    // is returned in `next`, so the UI reconciles its text field to it.
    safePatch = { ...patch, approvalTools: projects.coerceToolList(patch.approvalTools) };
  }
  // PRIVILEGED-FIELD FIREWALL (verification bookends): projects[] carries the
  // per-project `verifyCommand` — intentional automatic code execution. It may be
  // written ONLY through `projects:upsert` (trusted-window + native confirm). Strip
  // any privileged keys that ride in on this generic bulk-config path so they can
  // never bypass those gates (an unvalidated blob would also skip the sanitizers).
  safePatch = projects.stripPrivilegedConfigFields(safePatch as Record<string, unknown>) as Partial<HarnessConfig>;
  // MEETING firewall (Codex review P1-4): `meeting` carries the auto-arm consent version
  // and the privileged auto-start toggles. Written raw here, a renderer could set
  // autoArmConsentVersion + autoArm + autoArmCountdownAccept together and BYPASS the
  // native consent confirmation (which only runs behind meeting:consentAutoArm). So on
  // this GENERIC path we (a) sanitize the meeting patch through the same validator
  // meeting:setSettings uses, and (b) STRIP the consent version entirely — consent is
  // main-owned and may ONLY be granted via meeting:consentAutoArm. A malformed meeting
  // blob drops silently rather than failing the whole config write.
  if (safePatch && Object.prototype.hasOwnProperty.call(safePatch, 'meeting')) {
    const rawMeeting = (safePatch as { meeting?: unknown }).meeting;
    const rest: Record<string, unknown> = { ...(safePatch as Record<string, unknown>) };
    delete rest.meeting;
    safePatch = rest as Partial<HarnessConfig>;
    if (rawMeeting && typeof rawMeeting === 'object') {
      const stripped: Record<string, unknown> = { ...(rawMeeting as Record<string, unknown>) };
      delete stripped.autoArmConsentVersion; // never grantable off the generic path
      const san = sanitizeMeetingSettings(stripped);
      if (san.ok) {
        const cur = readConfig().meeting ?? {};
        writeConfig({ meeting: { ...cur, ...san.value } });
        // Keep the poller / arm state consistent with the applied changes.
        try { syncCalendarPoller(); } catch { /* best-effort */ }
        if (readConfig().meeting?.autoArm !== true) autoArm.reset();
      }
    }
  }
  const next = writeConfig(safePatch);
  // Live opt-in/out from Settings → Privacy (TELEMETRY.md).
  if (typeof patch?.telemetryEnabled === 'boolean') analytics.setEnabled(patch.telemetryEnabled);
  return next;
});
ipcMain.handle('config:ensureHome', (_evt, path: unknown) => {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, error: 'invalid path' };
  return ensureHarnessHome(path);
});

// Change the harnessHome folder. Because every derived path (hive root, palace,
// sock, agent dirs) resolves lazily through getHome(), the only real work is
// optionally MOVING the existing hive + palace and relaunching so every service
// re-binds against the new root. mode: 'move' copies the data (old kept as a
// safety net), 'fresh' just re-points and bootstraps an empty home.
ipcMain.handle('config:changeHome', async (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { newHome?: unknown; mode?: unknown };
  if (typeof p.newHome !== 'string' || !p.newHome) return { ok: false, error: 'invalid newHome' };
  const mode: 'move' | 'fresh' = p.mode === 'fresh' ? 'fresh' : 'move';
  const newHome = resolve(p.newHome);
  const oldRaw = readConfig().harnessHome;
  const oldHome = oldRaw ? resolve(oldRaw) : null;

  // Guard against same-folder / nested-folder (a move would self-copy forever).
  if (oldHome) {
    if (newHome === oldHome) return { ok: false, error: 'That is already the current home folder.' };
    const a = newHome + sep, b = oldHome + sep;
    if (a.startsWith(b) || b.startsWith(a)) {
      return { ok: false, error: 'Pick a folder that is not inside (or a parent of) the current home.' };
    }
  }

  const ensured = ensureHarnessHome(newHome);
  if (!ensured.ok) return ensured;

  // Tear down everything bound to the OLD root before copying, so nothing writes
  // mid-copy — a live git commit into hive/.git would otherwise be copied as a
  // half-written object and corrupt the moved repo.
  try { clearMissionTimers(); } catch (e) { console.error('[changeHome] clearMissionTimers:', e); }
  try { clearContextTimers(); } catch (e) { console.error('[changeHome] clearContextTimers:', e); }
  try { stopWebhookDoneObserver(); } catch (e) { console.error('[changeHome] stopWebhookDoneObserver:', e); }
  try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[changeHome] stopWorkerWatcher:', e); }
  try { integrationBroker.stop(); } catch (e) { console.error('[changeHome] broker.stop:', e); }
  try { gitBroker?.stop(); gitBroker = null; } catch (e) { console.error('[changeHome] gitBroker.stop:', e); }
  try { taskBroker?.stop(); taskBroker = null; } catch (e) { console.error('[changeHome] taskBroker.stop:', e); }
  try { mailBroker?.stop(); mailBroker = null; } catch (e) { console.error('[changeHome] mailBroker.stop:', e); }
  try { hive.stopRouter(); } catch (e) { console.error('[changeHome] stopRouter:', e); }
  try { hookServer.stop(); } catch (e) { console.error('[changeHome] hookServer.stop:', e); }
  try { stopSlackServer(); } catch (e) { console.error('[changeHome] slack.stop:', e); }
  try { stopWebhookServer(); } catch (e) { console.error('[changeHome] webhook.stop:', e); }
  try { memory.stop(); } catch (e) { console.error('[changeHome] memory.stop:', e); }
  try { reflector.stop(); } catch (e) { console.error('[changeHome] reflector.stop:', e); }
  // Phase J: the calendar poller + auto-arm are home-independent, but a live poll writing
  // an 'armable' during a home switch could start a recording against the old home. Stop
  // them for the duration of the switch; syncCalendarPoller() restarts after relaunch.
  try { calendarPoller.stop(); } catch (e) { console.error('[changeHome] calendarPoller.stop:', e); }
  try { autoArm.reset(); } catch (e) { console.error('[changeHome] autoArm.reset:', e); }
  try { clearAutoRecordCeiling(); } catch (e) { console.error('[changeHome] clearAutoRecordCeiling:', e); }

  if (mode === 'move' && oldHome) {
    try {
      // roster.json + its backups ride along with hive/palace: the roster is the
      // renderer's half of the same state, and leaving it behind would move the
      // agents' sessions and memory to the new home while their names, notes and
      // worktree paths stayed at the old one.
      for (const sub of ['hive', 'palace', 'roster.json', 'roster-backups']) {
        const src = join(oldHome, sub);
        if (!existsSync(src)) continue;
        // cpSync copies the whole tree incl. .git and is cross-device safe (unlike
        // renameSync, which throws EXDEV across volumes). We COPY, never delete —
        // the old folder stays as a safety net the user removes manually.
        cpSync(src, join(newHome, sub), { recursive: true, force: true, dereference: false });
      }
    } catch (e) {
      // Copy failed: recover IN PLACE against the unchanged old home (config never
      // repointed) so the user loses nothing, and surface the error — no relaunch.
      bootstrapHiveServices();
      const cfg = readConfig();
      if (cfg.slackEnabled && cfg.slackSigningSecret) void startSlackServer();
      reconcileWebhookServer();
      // Restore the calendar poller we stopped above (this path does NOT relaunch), so a
      // read-only calendar isn't left permanently dead after an aborted home switch
      // (Codex review round-2 #16).
      try { syncCalendarPoller(); } catch { /* best-effort */ }
      return { ok: false, error: `Could not copy data: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  // Repoint config and relaunch so every service re-bootstraps against newHome.
  // (Identical recovery path to resetAll — relaunch is the clean re-bind.)
  allowQuit = true;
  writeConfig({ harnessHome: newHome });
  // app.exit() below skips will-quit, so stop the capture sidecar here (bounded,
  // synchronous) or we'd orphan it and leave a meeting stuck in CAPTURING.
  try { meeting.detector.stop(); meeting.capture.killSync(); } catch (e) { console.error('[changeHome] meeting.killSync:', e); }
  try { ptyManager.killAll(); } catch (e) { console.error('[changeHome] killAll:', e); }
  app.relaunch();
  app.exit(0);
  return { ok: true as const }; // unreachable (process exits) — typed for the renderer
});

// ─── IPC: filesystem (sandboxed to a root) ──────────────────────────────────
ipcMain.handle('fs:listDir', (_evt, root: unknown, rel: unknown) => {
  if (typeof root !== 'string' || typeof rel !== 'string') return { ok: false, error: 'invalid args' };
  return listDir(root, rel);
});
ipcMain.handle('fs:readFile', (_evt, root: unknown, rel: unknown) => {
  if (typeof root !== 'string' || typeof rel !== 'string') return { ok: false, error: 'invalid args' };
  return readFileText(root, rel);
});
ipcMain.handle('fs:writeFile', (_evt, root: unknown, rel: unknown, content: unknown) => {
  if (typeof root !== 'string' || typeof rel !== 'string' || typeof content !== 'string') {
    return { ok: false, error: 'invalid args' };
  }
  return writeFileText(root, rel, content);
});
// v0.3.4: existence check for the terminal ⌘-click markdown flow (metadata only).
ipcMain.handle('fs:statAbs', (_evt, p: unknown) => {
  if (typeof p !== 'string' || p.length > 4096 || p.includes('\0')) {
    return { exists: false, isFile: false, path: '' };
  }
  return statAbs(p);
});

// ─── IPC: git ───────────────────────────────────────────────────────────────
ipcMain.handle('git:isRepo', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return false;
  return isRepo(cwd);
});

// The repo a cwd belongs to, following a linked worktree back to its main
// checkout — the renderer groups the agent roster by this.
ipcMain.handle('git:mainRepo', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string' || !cwd) return null;
  return mainRepoRoot(cwd);
});
ipcMain.handle('git:branch', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid cwd' };
  return getBranch(cwd);
});
ipcMain.handle('git:status', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid cwd' };
  return getStatus(cwd);
});
ipcMain.handle('git:log', (_evt, cwd: unknown, n: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid cwd' };
  const count = typeof n === 'number' ? Math.min(500, Math.max(1, n)) : 50;
  return getLog(cwd, count);
});
ipcMain.handle('git:branches', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid cwd' };
  return getBranches(cwd);
});
ipcMain.handle('git:aheadBehind', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid cwd' };
  return getAheadBehind(cwd);
});
ipcMain.handle('git:diff', (_evt, cwd: unknown, relPath: unknown) => {
  if (typeof cwd !== 'string' || typeof relPath !== 'string') {
    return { ok: false, error: 'invalid args' };
  }
  return getDiff(cwd, relPath);
});
// ─── v0.3.4: history / compare / checkout (git visualization) ───────────────
ipcMain.handle('git:logGraph', (_evt, cwd: unknown, n: unknown, skip: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid args' };
  const count = Math.min(500, Math.max(1, typeof n === 'number' ? n : 200));
  const off = Math.max(0, typeof skip === 'number' ? skip : 0);
  return getLogGraph(cwd, count, off);
});
ipcMain.handle('git:commitFiles', (_evt, cwd: unknown, sha: unknown) => {
  if (typeof cwd !== 'string' || typeof sha !== 'string') return { error: 'invalid args' };
  return getCommitFiles(cwd, sha);
});
ipcMain.handle('git:showFile', (_evt, cwd: unknown, rev: unknown, relPath: unknown) => {
  if (typeof cwd !== 'string' || typeof rev !== 'string' || typeof relPath !== 'string') {
    return { ok: false, error: 'invalid args' };
  }
  return getFileAtRev(cwd, rev, relPath);
});
ipcMain.handle('git:compareRefs', (_evt, cwd: unknown, base: unknown, head: unknown, mode: unknown) => {
  if (typeof cwd !== 'string' || typeof base !== 'string' || typeof head !== 'string') {
    return { error: 'invalid args' };
  }
  return compareRefs(cwd, base, head, mode === 'two' ? 'two' : 'three');
});
ipcMain.handle('git:worktrees', (_evt, cwd: unknown) => {
  if (typeof cwd !== 'string') return { error: 'invalid args' };
  return listWorktrees(cwd);
});
ipcMain.handle('git:checkout', async (_evt, cwd: unknown, ref: unknown, detach: unknown) => {
  if (typeof cwd !== 'string' || typeof ref !== 'string') return { ok: false, error: 'invalid args' };
  // Guard: never swap files under an actively-working agent. Objective signal
  // owned by main — any live pty whose cwd sits in this tree and emitted output
  // in the last 10s is treated as mid-run. (Idle-but-open terminals are fine:
  // checkoutRef additionally requires a clean tree, and TUIs redraw on fs
  // changes gracefully.)
  const busy = ptyManager.list().find((p) =>
    (p.cwd === cwd || p.cwd.startsWith(cwd.endsWith('/') ? cwd : `${cwd}/`)) &&
    Date.now() - p.lastOutputAt < 10_000
  );
  if (busy) {
    return { ok: false, error: `an agent is actively working in this repo (${busy.id}) — try again when it goes quiet` };
  }
  return checkoutRef(cwd, ref, detach === true);
});

// ─── IPC: roster mirror (shared between dev and a packaged build) ───────────
// The renderer's store is built synchronously at module load, before any async
// IPC could resolve, so the read is `ipcMain.on` + `returnValue` — one blocking
// round trip at boot, in exchange for the roster being correct on first paint
// instead of flashing an empty floor and then filling in.
const roster = new RosterStore(() => readConfig().harnessHome);
ipcMain.on('roster:readSync', (evt) => { evt.returnValue = roster.read(); });
ipcMain.handle('roster:read', () => roster.read());
ipcMain.handle('roster:write', (_evt, snap: unknown) => roster.write(snap));

// ─── IPC: hive (multi-agent coordination) ───────────────────────────────────
ipcMain.handle('hive:registry', () => hive.registry());
ipcMain.handle('hive:board', () => hive.board());
ipcMain.handle('hive:tasks', () => hive.tasks());
ipcMain.handle('hive:log', (_evt, n: unknown) => hive.logTail(typeof n === 'number' ? n : 200));
ipcMain.handle('hive:memory', (_evt, id: unknown) => (typeof id === 'string' ? hive.memory(id) : ''));
ipcMain.handle('hive:inbox', (_evt, id: unknown) => (typeof id === 'string' ? hive.inbox(id) : []));
// Voice read-layer: recent message CONTENT (inbox/outbox bodies), REDACTED
// main-side by hive.voiceMessages(). The renderer/voice layer never sees a raw
// body — secrets are stripped here, before the result crosses IPC.
ipcMain.handle('hive:messages', (_evt, opts: unknown) =>
  hive.voiceMessages(opts && typeof opts === 'object' ? (opts as Parameters<typeof hive.voiceMessages>[0]) : {})
);
ipcMain.handle('hive:send', (_evt, partial: Partial<HiveMessage>, from: unknown) => {
  if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
  const msg = hive.send(partial ?? {}, typeof from === 'string' ? from : 'system');
  return { ok: true, message: msg };
});
// Transactional, single-card task mutations (replaces the old wholesale
// hive:writeTasks, which let the renderer persist a stale full-ledger snapshot).
// Each validates its payload and routes through a rev-checked / semantic-CAS
// primitive in hive.ts. A corrupt ledger makes the strict read THROW, which we
// turn into {ok:false} here rather than overwriting the board.
ipcMain.handle('hive:moveTask', (_evt, arg: unknown) => {
  if (!hive.enabled()) return { ok: false, reason: 'hive disabled (no harnessHome)' };
  const a = (arg ?? {}) as Record<string, unknown>;
  const id = a.id;
  const status = a.status;
  if (typeof id !== 'string') return { ok: false, reason: 'invalid id' };
  if (status !== 'todo' && status !== 'doing' && status !== 'blocked' && status !== 'done') {
    return { ok: false, reason: 'invalid status' };
  }
  const expectRev = typeof a.expectRev === 'number' ? a.expectRev : undefined;
  try {
    return hive.moveTask(id, status, { expectRev });
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'ledger error' };
  }
});
ipcMain.handle('hive:insertTask', (_evt, card: unknown) => {
  if (!hive.enabled()) return { ok: false, reason: 'hive disabled (no harnessHome)' };
  const c = (card ?? {}) as Record<string, unknown>;
  if (typeof c.id !== 'string' || typeof c.title !== 'string') return { ok: false, reason: 'invalid card (id+title required)' };
  // Normalize the minimum shape; ignore any client-sent rev (insert always rev:0).
  const clean: HiveTask = {
    id: c.id,
    title: c.title,
    description: typeof c.description === 'string' ? c.description : undefined,
    status: 'todo',
    dependsOn: Array.isArray(c.dependsOn) ? (c.dependsOn.filter((x) => typeof x === 'string') as string[]) : [],
    priority: typeof c.priority === 'number' ? c.priority : 1,
    createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
    ...(c.slack && typeof c.slack === 'object' ? { slack: c.slack as HiveTask['slack'] } : {})
  };
  try {
    return hive.insertTask(clean);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'ledger error' };
  }
});
ipcMain.handle('hive:deleteTask', (_evt, arg: unknown) => {
  if (!hive.enabled()) return { ok: false, reason: 'hive disabled (no harnessHome)' };
  const a = (arg ?? {}) as Record<string, unknown>;
  if (typeof a.id !== 'string') return { ok: false, reason: 'invalid id' };
  const expectRev = typeof a.expectRev === 'number' ? a.expectRev : undefined;
  try {
    return hive.deleteTask(a.id, { expectRev });
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'ledger error' };
  }
});
ipcMain.handle('hive:resolveHumanQuestion', (_evt, arg: unknown) => {
  if (!hive.enabled()) return { ok: false, reason: 'hive disabled (no harnessHome)' };
  const a = (arg ?? {}) as Record<string, unknown>;
  if (typeof a.id !== 'string') return { ok: false, reason: 'invalid id' };
  const t = (a.target ?? {}) as Record<string, unknown>;
  const target = {
    qaId: typeof t.qaId === 'string' ? t.qaId : undefined,
    q: typeof t.q === 'string' ? t.q : undefined,
    askedAt: typeof t.askedAt === 'string' ? t.askedAt : undefined
  };
  if (!target.qaId && target.q === undefined) return { ok: false, reason: 'no target (need qaId or q)' };
  const act = (a.action ?? {}) as Record<string, unknown>;
  let action: { kind: 'answer'; answer: string } | { kind: 'dismiss' };
  if (act.kind === 'answer') {
    if (typeof act.answer !== 'string' || !act.answer.trim()) return { ok: false, reason: 'empty answer' };
    action = { kind: 'answer', answer: act.answer };
  } else if (act.kind === 'dismiss') {
    action = { kind: 'dismiss' };
  } else {
    return { ok: false, reason: 'invalid action (answer|dismiss)' };
  }
  try {
    return hive.resolveHumanQuestion(a.id, target, action);
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : 'ledger error' };
  }
});
ipcMain.handle('hive:setArchived', (_evt, id: unknown, archived: unknown) => {
  if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
  if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
  hive.setArchived(id, archived === true);
  return { ok: true };
});
// Update an agent's org metadata (rank / report-chain / projects / model / floater).
// Validated + persisted in hive.updateAgentMeta (rejects cycles, protected god, etc.).
ipcMain.handle('hive:updateAgentMeta', (_evt, id: unknown, patch: unknown) => {
  if (typeof id !== 'string') return { ok: false, reason: 'invalid id' };
  if (!hive.enabled()) return { ok: false, reason: 'hive disabled (no harnessHome)' };
  const p = (patch ?? {}) as Record<string, unknown>;
  const clean: Parameters<typeof hive.updateAgentMeta>[1] = {};
  if (typeof p.orgRole === 'string') clean.orgRole = p.orgRole as import('./hive').OrgRole;
  if (p.reportsTo === null || typeof p.reportsTo === 'string') clean.reportsTo = p.reportsTo as string | null;
  if (Array.isArray(p.projects)) clean.projects = p.projects.filter((x): x is string => typeof x === 'string');
  if (p.model === null || typeof p.model === 'string') clean.model = p.model as string | null;
  if (typeof p.canWorkAnyProject === 'boolean') clean.canWorkAnyProject = p.canWorkAnyProject;
  return hive.updateAgentMeta(id, clean);
});
// ─── IPC: projects registry (validated CRUD over config.projects) ────────────
ipcMain.handle('projects:list', () => projects.listProjects());
ipcMain.handle('projects:upsert', async (evt, project: unknown) => {
  // TRUSTED-WINDOW ONLY: a project carries the verifyCommand — INTENTIONAL automatic
  // code execution on task completion. Writing it from anything but the app window is
  // refused so a compromised/renderer-injected path can't provision a payload.
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'projects can only be edited from the app window' };
  // Validate FIRST (so we compare a sanitized command, and reject junk up front).
  const validated = projects.validateProject(project);
  if (!validated.ok) return validated;
  // NATIVE CONFIRM on a verifyCommand CHANGE (add or edit). The command runs with
  // your privileges whenever a task on this project completes — a real OS gesture is
  // required to arm it, so it can never be enabled silently.
  const prev = projects.listProjects().find((p) => p.id === validated.value.id);
  const nextCmd = validated.value.verifyCommand ?? '';
  const prevCmd = prev?.verifyCommand ?? '';
  if (nextCmd && nextCmd !== prevCmd) {
    const win = BrowserWindow.fromWebContents(evt.sender);
    const choice = await dialog.showMessageBox(win ?? undefined as unknown as BrowserWindow, {
      type: 'warning',
      buttons: ['Cancel', 'Enable verification command'],
      defaultId: 0,
      cancelId: 0,
      title: 'Confirm verification command',
      message: `Run this command automatically when a task on "${validated.value.name}" completes?`,
      detail:
        `${nextCmd}\n\n` +
        'This is NOT a sandbox — it runs in the project worktree with YOUR privileges every time a task finishes, ' +
        'like a git hook you configured. Only enable a command you trust.'
    });
    if (choice.response !== 1) return { ok: false as const, error: 'cancelled' };
  }
  return projects.upsertProject(validated.value);
});
ipcMain.handle('projects:remove', (evt, id: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'projects can only be edited from the app window' };
  return typeof id === 'string' ? projects.removeProject(id) : { ok: false };
});

// ─── IPC: semantic memory (MemPalace CLI) ───────────────────────────────────
ipcMain.handle('hive:memoryStatus', () => { memory.resetBinCache(); return memory.status(); });
ipcMain.handle('hive:searchMemory', (_evt, query: unknown, wing: unknown) => {
  if (typeof query !== 'string' || !query.trim()) return { ok: false, output: '', error: 'empty query' };
  return memory.search(query, { wing: typeof wing === 'string' ? wing : undefined });
});
ipcMain.handle('hive:memoryWakeUp', (_evt, wing: unknown) =>
  memory.wakeUp(typeof wing === 'string' ? wing : undefined));
ipcMain.handle('hive:mineNow', () => { memory.mineNow(); return { ok: true }; });
// Condense memory.md on demand: an explicit id condenses that one agent (skips
// the size trigger — a "condense now" button); no id runs a full threshold scan.
ipcMain.handle('memory:reflectNow', (_evt, id: unknown) =>
  reflector.reflectNow(typeof id === 'string' && id ? id : undefined));

// ─── IPC: enterprise Knowledge Graph (multimodal context for agents) ─────────
ipcMain.handle('kg:status', () => knowledge.status());
ipcMain.handle('kg:list', () => knowledge.list());
ipcMain.handle('kg:search', (_evt, query: unknown, limit: unknown) => {
  if (typeof query !== 'string' || !query.trim()) return [];
  return knowledge.search(query, typeof limit === 'number' ? limit : undefined);
});
ipcMain.handle('kg:get', (_evt, id: unknown) =>
  (typeof id === 'string' && id ? knowledge.get(id) : null));
ipcMain.handle('kg:remove', (_evt, id: unknown) =>
  ({ ok: typeof id === 'string' && id ? knowledge.remove(id) : false }));
// Ingest one or more files from disk. Best-effort per file; returns per-file
// results so the UI can report partial success.
ipcMain.handle('kg:ingestFiles', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { paths?: unknown; tags?: unknown };
  const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [];
  const tags = Array.isArray(p.tags) ? p.tags.filter((x): x is string => typeof x === 'string') : undefined;
  const results = paths.map((srcPath) => {
    try {
      const r = knowledge.ingestFile(srcPath, { tags });
      return { ok: true as const, srcPath, docId: r.docId, chunkCount: r.chunkCount };
    } catch (e) {
      return { ok: false as const, srcPath, error: e instanceof Error ? e.message : String(e) };
    }
  });
  return { results };
});
// Open a multi-file picker and ingest the chosen artifacts in one round-trip.
ipcMain.handle('kg:addFiles', async (evt) => {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win) return { ok: false as const, error: 'no window' };
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    title: 'Add documents to the Knowledge Graph'
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
  const results = res.filePaths.map((srcPath) => {
    try {
      const r = knowledge.ingestFile(srcPath);
      return { ok: true as const, srcPath, docId: r.docId, chunkCount: r.chunkCount };
    } catch (e) {
      return { ok: false as const, srcPath, error: e instanceof Error ? e.message : String(e) };
    }
  });
  return { ok: true as const, results };
});

// ─── IPC: meeting recorder ──────────────────────────────────────────────────
// Latest auto-detect suggestions, kept so a window that opens/reloads after the
// event still sees the current suggestion via meeting:status. Cleared once acted
// on (recording started/stopped) or dismissed by the user. TTL guards staleness.
const SUGGEST_TTL_MS = 90_000;
let lastSuggestStart: { at: number; window: unknown } | null = null;
let lastSuggestEnd: { at: number } | null = null;

// A DEDICATED display-sleep blocker held ONLY while a meeting is recording — the
// screen must stay awake or ScreenCaptureKit stops producing frames. Independent
// of the agents keep-awake so stopping one never affects the other.
let meetingKeepAwakeId: number | null = null;
function setMeetingKeepAwake(on: boolean): void {
  try {
    if (on && meetingKeepAwakeId === null) {
      meetingKeepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
      console.log('[power] keep-awake ON (prevent-display-sleep) — meeting recording');
    } else if (!on && meetingKeepAwakeId !== null) {
      if (powerSaveBlocker.isStarted(meetingKeepAwakeId)) powerSaveBlocker.stop(meetingKeepAwakeId);
      meetingKeepAwakeId = null;
      console.log('[power] keep-awake off — meeting recording ended');
    }
  } catch (e) { console.error('[power] meeting keep-awake:', e); }
}
// Forward manager lifecycle events to every live window so the Meetings tab can
// react in real time (recording state, frame-health, progress, failures).
for (const ev of ['recording-started', 'recording-stopped', 'cancelled', 'progress', 'failed', 'warning', 'frames', 'stream_stopped', 'capture-error', 'suggest-start', 'suggest-end']) {
  meeting.on(ev, (payload: unknown) => {
    // Remember the latest auto-detect suggestion so a window opening AFTER the
    // event still sees it via meeting:status (events are fire-and-forget).
    if (ev === 'suggest-start') lastSuggestStart = { at: Date.now(), window: payload };
    else if (ev === 'recording-started' || ev === 'cancelled') lastSuggestStart = null;
    if (ev === 'suggest-end') lastSuggestEnd = { at: Date.now() };
    else if (ev === 'recording-stopped' || ev === 'recording-started') lastSuggestEnd = null;
    // Hold a display-sleep blocker for the lifetime of the capture only.
    if (ev === 'recording-started') setMeetingKeepAwake(true);
    else if (ev === 'recording-stopped' || ev === 'cancelled' || ev === 'failed' || ev === 'capture-error') setMeetingKeepAwake(false);
    // Broadcast to EVERY live window, not just the primary — any floor may have
    // the Meetings tab open.
    for (const w of allWindows) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      try { w.webContents.send('meeting:event', { event: ev, payload }); } catch { /* window gone */ }
    }
  });
}

// ─── Phase J: auto-arm + calendar wiring ────────────────────────────────────
// Broadcast an arbitrary meeting:event to every live window (used by the auto-arm
// banner + calendar upcoming list).
function broadcastMeeting(event: string, payload: unknown): void {
  for (const w of allWindows) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try { w.webContents.send('meeting:event', { event, payload }); } catch { /* window gone */ }
  }
}

/** Screen-Recording + Microphone both granted? macOS only; on other OSes the sidecar
 *  is unavailable anyway so auto-arm never fires. Fail-closed: any not-'granted' = no. */
function meetingPermissionsOk(): boolean {
  try {
    if (process.platform !== 'darwin') return false;
    const mic = systemPreferences.getMediaAccessStatus('microphone');
    const screenPerm = systemPreferences.getMediaAccessStatus('screen');
    return mic === 'granted' && screenPerm === 'granted';
  } catch {
    return false;
  }
}

// The consent version the current auto-arm copy corresponds to. Bumped if the consent
// explainer materially changes so a stale acceptance no longer auto-arms.
const AUTO_ARM_CONSENT_VERSION = 1;

const autoArm = new AutoArmController({
  cfg: () => {
    const m = readConfig().meeting ?? {};
    return {
      enabled: m.enabled === true,
      autoArm: m.autoArm === true,
      autoArmCountdownAccept: m.autoArmCountdownAccept === true,
      autoArmCountdownMs: typeof m.autoArmCountdownMs === 'number' ? m.autoArmCountdownMs : 5000,
      // Consent is only satisfied when the recorded version matches the CURRENT copy.
      consented: (m.autoArmConsentVersion ?? 0) >= AUTO_ARM_CONSENT_VERSION
    };
  },
  isRecording: () => !!meeting.status().recording,
  captureAvailable: () => meeting.status().captureAvailable === true,
  permissionsOk: meetingPermissionsOk,
  listWindows: async () => {
    const res = await meeting.listWindows().catch(() => ({ ok: false, windows: [] as unknown[] }));
    return (res.ok ? res.windows : []) as import('./meeting/capture').CaptureWindow[];
  },
  startRecording: async ({ windowId, title, app, origin }) => {
    const r = await meeting.startRecording({ windowId, title, app, bundleId: '', mic: true, system: true, origin });
    return !!r.ok;
  },
  notify: (prompt, onRecord, onDismiss): boolean => {
    // A countdown auto-accept must only run when the user CAN actually SEE the prompt. The
    // ONLY surface we can positively confirm from main is a posted OS notification (a merely
    // "visible" Tasks/Floor window does NOT show the meeting banner — that lives on the
    // Meetings tab only). So countdown-eligibility == "an OS notification was posted"
    // (Codex review round-2 #3). If notifications are unsupported/unavailable we return
    // false → the controller stays prompt-only and never silently records.
    try {
      if (!Notification.isSupported()) return false;
      const cd = prompt.countdownMs ? ` · auto-records in ${Math.round(prompt.countdownMs / 1000)}s` : '';
      const n = new Notification({
        title: 'Meeting detected — record it?',
        body: prompt.title ? `“${prompt.title}”${cd}` : `A meeting/call is on screen.${cd}`,
        actions: [{ type: 'button', text: 'Record' }, { type: 'button', text: 'Dismiss' }],
        closeButtonText: 'Dismiss'
      });
      // action index 0 = "Record", index 1 = "Dismiss". Never treat Dismiss as Record.
      n.on('action', (_e, index) => { if (index === 0) onRecord(); else onDismiss(); });
      // Clicking the notification BODY is ambiguous — do NOT auto-record from it; just
      // dismiss the OS toast (the in-app banner still lets the user click Record).
      n.on('close', () => onDismiss());
      n.show();
      return true;
    } catch { return false; }
  }
});
// Surface auto-arm lifecycle to every window (the in-app banner).
autoArm.on('arm', (p: ArmPrompt) => broadcastMeeting('auto-arm', p));
autoArm.on('disarm', (p) => broadcastMeeting('auto-disarm', p));
autoArm.on('armed-started', (p) => broadcastMeeting('auto-armed-started', p));
autoArm.on('needs-permission', (p) => broadcastMeeting('auto-arm-needs-permission', p));
// Feed the detector's suggest-start into the confidence-gated auto-arm path (the
// passive suggestion still fires for the confirm-first banner independently).
meeting.on('suggest-start', (p: unknown) => {
  const w = (p ?? {}) as { windowId?: number; title?: string; app?: string; bundleId?: string };
  if (typeof w.windowId === 'number') {
    void autoArm.onDetectorSuggest({ windowId: w.windowId, title: w.title ?? '', app: w.app ?? '', bundleId: w.bundleId ?? '' });
  }
});
// Reset transient arm state when a recording starts/stops (so a fresh call re-arms).
meeting.on('recording-started', () => autoArm.reset());
meeting.on('recording-stopped', () => autoArm.reset());
meeting.on('cancelled', () => autoArm.reset());

// ── Auto-recording DURATION CEILING (Codex review P1-7) ─────────────────────
// An AUTO-started recording (origin detector/calendar) must not run forever if the
// meeting window stays open and no end-suggestion fires. When such a recording starts we
// arm a single main-owned timer that stops it at meeting.autoRecordMaxMs; it is cleared on
// any stop/cancel/failure and on quit/changeHome (see teardownAndQuit / changeHome).
let autoRecordCeilingTimer: NodeJS.Timeout | null = null;
function clearAutoRecordCeiling(): void {
  if (autoRecordCeilingTimer) { clearTimeout(autoRecordCeilingTimer); autoRecordCeilingTimer = null; }
}
meeting.on('recording-started', (p: unknown) => {
  clearAutoRecordCeiling();
  const id = (p as { id?: unknown })?.id;
  if (typeof id !== 'string') return;
  // Only auto-origin recordings get a ceiling; a manual recording is the user's call.
  let origin: string | undefined;
  try { origin = meeting.store.read(id)?.startOrigin; } catch { origin = undefined; }
  if (origin !== 'detector' && origin !== 'calendar') return;
  const maxMs = readConfig().meeting?.autoRecordMaxMs;
  const ceiling = typeof maxMs === 'number' && Number.isFinite(maxMs) && maxMs >= 600_000
    ? Math.min(maxMs, 12 * 60 * 60_000) : 4 * 60 * 60_000;
  autoRecordCeilingTimer = setTimeout(() => {
    // Only stop if THIS auto recording is still the active one.
    try {
      if (meeting.status().recording === id) {
        console.log(`[meeting] auto-record ceiling reached (${Math.round(ceiling / 60_000)}m) — stopping ${id}`);
        void meeting.stopRecording().catch(() => undefined);
      }
    } catch { /* best-effort */ }
  }, ceiling);
  autoRecordCeilingTimer.unref?.();
});
meeting.on('recording-stopped', () => clearAutoRecordCeiling());
meeting.on('cancelled', () => clearAutoRecordCeiling());
meeting.on('failed', () => clearAutoRecordCeiling());
// NOTE: 'capture-error' does NOT clear the ceiling — the manager leaves activeId live on a
// capture error (it may be non-fatal), so we KEEP the cap armed to guarantee the recording
// is still stopped at the ceiling rather than running uncapped (Codex review round-2 #7).

// Calendar poller — reads upcoming events, emits the redacted list + armable signal.
const calendarPoller = new CalendarPoller({
  accounts: () => oauthAccounts.calendarAccounts(),
  getToken: (accountId) => oauthAccounts.accessTokenFor(accountId),
  forceToken: (accountId) => oauthAccounts.forceRefreshFor(accountId),
  leadMs: () => readConfig().meeting?.autoArmLeadMs ?? 60_000,
  enabled: () => readConfig().meeting?.calendarEnabled === true,
  autoArmFromCalendar: () => readConfig().meeting?.autoArmFromCalendar === true
});
calendarPoller.on('upcoming', (events) => broadcastMeeting('calendar-upcoming', events));
calendarPoller.on('armable', (ev) => { void autoArm.onCalendarArmable(ev); });
// Start polling when calendar is enabled; refresh on power resume / unlock.
if (readConfig().meeting?.calendarEnabled === true) calendarPoller.start();
try {
  powerMonitor.on('resume', () => { void calendarPoller.refreshNow(); });
  powerMonitor.on('unlock-screen', () => { void calendarPoller.refreshNow(); });
} catch { /* powerMonitor events best-effort */ }

ipcMain.handle('meeting:status', () => {
  const base = meeting.status();
  // Suggestions expire (TTL) and are meaningless once recording, so only surface
  // a suggest-start when idle and a suggest-end when recording.
  const now = Date.now();
  const freshStart = lastSuggestStart && now - lastSuggestStart.at < SUGGEST_TTL_MS ? lastSuggestStart.window : null;
  const freshEnd = lastSuggestEnd && now - lastSuggestEnd.at < SUGGEST_TTL_MS;
  return {
    ...base,
    suggestStart: !base.recording ? freshStart : null,
    suggestEnd: base.recording ? !!freshEnd : false
  };
});
// The user dismissed a suggestion in one window — clear it for all windows.
ipcMain.handle('meeting:dismissSuggestion', (_evt, which: unknown) => {
  if (which === 'start') lastSuggestStart = null;
  else if (which === 'end') lastSuggestEnd = null;
  else { lastSuggestStart = null; lastSuggestEnd = null; }
  return { ok: true };
});
ipcMain.handle('meeting:listWindows', () => meeting.listWindows());
ipcMain.handle('meeting:list', () => meeting.store.list());
// Meeting ids are randomUUID()s. Validate strictly before any of them reaches a
// filesystem path (defence against `..`/separators escaping <home>/meetings).
const isMeetingId = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
ipcMain.handle('meeting:get', (_evt, id: unknown) =>
  (isMeetingId(id) ? meeting.store.read(id) : null));
ipcMain.handle('meeting:start', (_evt, opts: unknown) => {
  const o = (opts ?? {}) as Record<string, unknown>;
  if (typeof o.windowId !== 'number') return { ok: false, error: 'windowId required' };
  return meeting.startRecording({
    windowId: o.windowId,
    title: typeof o.title === 'string' ? o.title : 'Meeting',
    app: typeof o.app === 'string' ? o.app : '',
    bundleId: typeof o.bundleId === 'string' ? o.bundleId : '',
    mic: o.mic !== false,
    system: o.system !== false,
    origin: 'manual'
  });
});
ipcMain.handle('meeting:stop', () => meeting.stopRecording());
ipcMain.handle('meeting:cancel', () => meeting.cancelRecording());
ipcMain.handle('meeting:purge', (_evt, id: unknown) => {
  if (!isMeetingId(id)) return Promise.resolve({ ok: false, error: 'invalid meeting id' });
  return meeting.requestPurge(id);
});
ipcMain.handle('meeting:getSettings', () => readConfig().meeting ?? {});
ipcMain.handle('meeting:setSettings', (_evt, patch: unknown) => {
  if (!patch || typeof patch !== 'object') return { ok: false, error: 'invalid settings' };
  const v = sanitizeMeetingSettings(patch as Record<string, unknown>);
  if (!v.ok) return { ok: false, error: v.error };
  const cur = readConfig().meeting ?? {};
  writeConfig({ meeting: { ...cur, ...v.value } });
  meeting.transcriber.resetCache();
  meeting.syncDetector(); // enable/disable the auto-detect poll loop on the fly
  // Phase J: start/stop + refresh the calendar poller to match the new settings.
  syncCalendarPoller();
  // If auto-arm was turned off, drop any pending arm immediately.
  if (readConfig().meeting?.autoArm !== true) autoArm.reset();
  return { ok: true, meeting: readConfig().meeting };
});

/** Bring the calendar poller in line with current config (enabled + selected accounts). */
function syncCalendarPoller(): void {
  const on = readConfig().meeting?.calendarEnabled === true;
  if (on) { calendarPoller.start(); void calendarPoller.refreshNow(); }
  else calendarPoller.stop();
}

// ─── IPC: OAuth accounts (Sign in with Google / Microsoft) ──────────────────
ipcMain.handle('oauth:list', () => oauthAccounts.listAccountsRedacted());
ipcMain.handle('oauth:providers', () => ({
  google: providerConfigured('google'),
  microsoft: providerConfigured('microsoft')
}));
ipcMain.handle('oauth:link', async (_evt, provider: unknown) => {
  if (provider !== 'google' && provider !== 'microsoft') return { ok: false, error: 'unknown provider' };
  const res = await oauthAccounts.linkAccount(provider as OAuthProviderId);
  if (res.ok) { syncCalendarPoller(); void calendarPoller.refreshNow(); }
  return res.ok ? { ok: true, account: res.account } : { ok: false, error: res.error };
});
ipcMain.handle('oauth:unlink', (_evt, id: unknown) => {
  if (typeof id !== 'string' || !id) return { ok: false, error: 'id required' };
  const r = oauthAccounts.unlinkAccount(id);
  syncCalendarPoller();
  return r;
});
// Toggle whether office worker agents may use this account's mail/calendar (default off).
ipcMain.handle('oauth:setExpose', (_evt, args: unknown) => {
  const a = (args ?? {}) as { id?: unknown; expose?: unknown };
  if (typeof a.id !== 'string' || !a.id) return { ok: false, error: 'id required' };
  const acc = oauthAccounts.getAccount(a.id);
  if (!acc) return { ok: false, error: 'no such account' };
  const next = oauthAccounts.listAccounts().map((x) => x.id === a.id ? { ...x, exposeToWorkers: a.expose === true, updatedAt: Date.now() } : x);
  writeConfig({ connectedAccounts: next });
  return { ok: true };
});

// ─── IPC: calendar ───────────────────────────────────────────────────────────
ipcMain.handle('calendar:upcoming', () => calendarPoller.upcoming());
ipcMain.handle('calendar:refresh', async () => { await calendarPoller.refreshNow(); return { ok: true }; });

// ─── IPC: auto-arm control ─────────────────────────────────────────────────
// Record automation consent (native confirmation happens in the renderer flow which
// calls this only after the user accepts the explainer). Sets the consent version so
// canArm() is satisfied.
ipcMain.handle('meeting:consentAutoArm', (_evt, accept: unknown) => {
  const cur = readConfig().meeting ?? {};
  writeConfig({ meeting: { ...cur, autoArmConsentVersion: accept === true ? AUTO_ARM_CONSENT_VERSION : 0 } });
  if (accept !== true) autoArm.reset();
  return { ok: true, version: accept === true ? AUTO_ARM_CONSENT_VERSION : 0, required: AUTO_ARM_CONSENT_VERSION };
});
ipcMain.handle('meeting:armStatus', () => ({
  armed: autoArm.armedPrompt(),
  consentVersion: readConfig().meeting?.autoArmConsentVersion ?? 0,
  requiredConsentVersion: AUTO_ARM_CONSENT_VERSION,
  permissionsOk: meetingPermissionsOk()
}));
// The user pressed Record on the in-app arm banner.
ipcMain.handle('meeting:armAccept', async () => autoArm.acceptNow('user'));
// The user dismissed the in-app arm banner.
ipcMain.handle('meeting:armDismiss', () => { autoArm.cancel('dismissed'); return { ok: true }; });

// Pick an Obsidian vault folder for filing meeting notes.
ipcMain.handle('meeting:pickVault', async (evt) => {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win) return { ok: false as const, error: 'no window' };
  const res = await dialog.showOpenDialog(win, {
    properties: ['openDirectory'],
    title: 'Choose your Obsidian vault (or any folder) for meeting notes'
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
  const cur = readConfig().meeting ?? {};
  writeConfig({ meeting: { ...cur, obsidianVaultPath: res.filePaths[0] } });
  return { ok: true as const, path: res.filePaths[0] };
});

// ─── IPC: composer attachments (images + arbitrary files, attached by PATH) ──
// The message queue pipes raw text into a Claude CLI PTY, so attachments travel
// as a file PATH the agent reads with its Read tool (same convention as Slack).
// Picker offers an Images group + All Files.
ipcMain.handle('dialog:attachFiles', async (evt) => {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win) return { ok: false as const, error: 'no window' };
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    title: 'Attach images or files',
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tiff', 'avif'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
  return { ok: true as const, files: res.filePaths.map((p) => ({ path: p, name: basename(p) })) };
});

// Persist the current native clipboard image to a temp PNG so a pasted
// screenshot can be attached by PATH. Returns an error result when the
// clipboard holds no image (e.g. a normal text paste).
ipcMain.handle('clipboard:saveImage', async () => {
  try {
    const img = clipboard.readImage();
    if (img.isEmpty()) return { ok: false as const, error: 'no image in clipboard' };
    const dir = join(app.getPath('temp'), 'cth-pastes');
    mkdirSync(dir, { recursive: true });
    const name = `paste-${Date.now()}.png`;
    const dest = join(dir, name);
    writeFileSync(dest, img.toPNG());
    return { ok: true as const, file: { path: dest, name } };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
});

// ─── IPC: command history (SQLite — every prompt submitted to an agent) ──────
ipcMain.handle('history:add', (_evt, payload: unknown) => {
  const p = (payload ?? {}) as { agentId?: unknown; cwd?: unknown; text?: unknown };
  if (typeof p.agentId !== 'string' || typeof p.text !== 'string') return { ok: false, error: 'invalid args' };
  try {
    persist.addHistory({ agentId: p.agentId, cwd: typeof p.cwd === 'string' ? p.cwd : null, text: p.text });
    return { ok: true };
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});
ipcMain.handle('history:list', (_evt, agentId: unknown, limit: unknown) =>
  persist.listHistory(
    typeof agentId === 'string' && agentId ? agentId : undefined,
    typeof limit === 'number' ? limit : undefined
  ));
ipcMain.handle('history:search', (_evt, query: unknown, limit: unknown) =>
  persist.searchHistory(typeof query === 'string' ? query : '', typeof limit === 'number' ? limit : undefined));

// ─── IPC: quit confirmation ─────────────────────────────────────────────────
/** Tear the harness down and quit. Shared by the hard "kill all & quit" path
 *  and the closing-time conclusion (after the god confirmed the floor saved). */
function teardownAndQuit(): void {
  allowQuit = true;
  // Each teardown step is best-effort: a throw here (e.g. a dying child or a
  // half-torn-down socket) must never abort the quit or pop a crash dialog.
  try { clearMissionTimers(); } catch (e) { console.error('[quit] clearMissionTimers:', e); }
  try { clearContextTimers(); } catch (e) { console.error('[quit] clearContextTimers:', e); }
  try { stopWebhookDoneObserver(); } catch (e) { console.error('[quit] stopWebhookDoneObserver:', e); }
  try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[quit] stopWorkerWatcher:', e); }
  try { integrationBroker.stop(); } catch (e) { console.error('[quit] broker.stop:', e); }
  try { gitBroker?.stop(); } catch (e) { console.error('[quit] gitBroker.stop:', e); }
  try { taskBroker?.stop(); } catch (e) { console.error('[quit] taskBroker.stop:', e); }
  try { mailBroker?.stop(); } catch (e) { console.error('[quit] mailBroker.stop:', e); }
  try { hive.stopRouter(); } catch (e) { console.error('[quit] stopRouter:', e); }
  try { hookServer.stop(); } catch (e) { console.error('[quit] hookServer.stop:', e); }
  try { telemetry.stop(); } catch (e) { console.error('[quit] telemetry.stop:', e); }
  try { stopSlackServer(); } catch (e) { console.error('[quit] slack.stop:', e); }
  try { stopWebhookServer(); } catch (e) { console.error('[quit] webhook.stop:', e); }
  try { memory.stop(); } catch (e) { console.error('[quit] memory.stop:', e); }
  try { reflector.stop(); } catch (e) { console.error('[quit] reflector.stop:', e); }
  try { persist.close(); } catch (e) { console.error('[quit] persist.close:', e); }
  try { hive.stopAllProxyBridges(); } catch (e) { console.error('[quit] stopAllProxyBridges:', e); }
  // Stop the meeting detector poll now; the capture sidecar itself is finalized
  // gracefully in the will-quit handler (which app.quit() below triggers), so we
  // don't SIGKILL it here and corrupt in-flight media.
  try { meeting.detector.stop(); } catch (e) { console.error('[quit] meeting.detector.stop:', e); }
  // Phase J: stop the calendar poller + any pending auto-arm + the auto-record ceiling.
  try { calendarPoller.stop(); } catch (e) { console.error('[quit] calendarPoller.stop:', e); }
  try { autoArm.reset(); } catch (e) { console.error('[quit] autoArm.reset:', e); }
  try { clearAutoRecordCeiling(); } catch (e) { console.error('[quit] clearAutoRecordCeiling:', e); }
  try { ptyManager.killAll(); } catch (e) { console.error('[quit] killAll:', e); }
  app.quit();
}
ipcMain.handle('app:confirmClose', () => {
  closingTime.cancel(); // a hard quit overrides a closing time in progress
  teardownAndQuit();
});
ipcMain.handle('app:cancelClose', () => {
  // no-op — modal will close on the renderer side
});

// Open a new floor (independent office window). Gated by the multiWindow flag
// inside openFloor(); returns whether a window opened so a renderer button can
// reflect availability. The app-menu "New Floor" item calls openFloor() directly.
ipcMain.handle('window:newFloor', () => {
  const win = openFloor();
  return { ok: win != null };
});

// ─── IPC: closing time (graceful, data-loss-free shutdown) ──────────────────
// The third quit-dialog button. The god broadcasts closing time, every worker
// saves its memory and ACKs, the god concludes with CLOSING-TIME-COMPLETE —
// only then does the harness tear down. See closingTime.ts for the protocol.
const closingTime = new ClosingTimeController(
  hive,
  // Roster source: agents with a live PTY right now (ptyToAgent is pruned on
  // every teardown). The registry alone would include ghost workers from
  // sessions that ended with a hard quit — never archived, never able to ACK.
  () => [...new Set(ptyToAgent.values())],
  () => liveWebContents(),
  () => teardownAndQuit(),
  // #7C.2 steering — the graceful interrupt that reaches deeply busy agents
  // at their next hook boundary instead of waiting for a Stop.
  control
);
hive.setRoutedObserver((msg, targets) => closingTime.onRouted(msg, targets));
// Escalation routing needs the live project→PM map. Provide it lazily from config
// so the Hive stays decoupled (it never imports config.ts). Absent/empty projects
// ⇒ escalation falls back to reportsTo then god (legacy flat behaviour).
hive.setProjectsProvider(() =>
  (readConfig().projects ?? []).map((p) => ({ id: p.id, primaryManagerId: p.primaryManagerId ?? null }))
);

// ─── Per-task REVIEW GATE ("Sentinel in the loop", ported from Homer) ─────────
// When a card whose project declares reviewerIds reaches 'done', an INDEPENDENT
// reviewer agent judges the pinned diff (fail-closed PASS/FAIL). See reviewGate.ts
// + docs/ORG_MODEL_HIERARCHY.md. This is an IN-APP org gate; it never touches
// GitHub mergeability (the human is still the only merger — docs/GIT_BROKER_GATE.md).
const REVIEW_DIFF_MAX_BYTES = 200_000; // hard cap on the patch we embed for a reviewer

/** Read-only main-side git — no creds needed, scoped to a worktree. Never throws. */
function readonlyGit(cwd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024
    });
    return { ok: r.status === 0, out: r.stdout ?? '' };
  } catch { return { ok: false, out: '' }; }
}

/** Compute the pinned diff for a done card's assignee, main-side + read-only,
 *  from the agent's authoritative git context (worktree + base branch). Diffs the
 *  merge-base of base..HEAD so only THIS branch's work is shown. Returns null when
 *  there is no live git context (⇒ the gate parks the card as an infra block). */
function computeReviewDiff(task: GateTask): DiffSnapshot | null {
  const assignee = task.assignee;
  if (!assignee) return null;
  const ctx = gitContexts.getByAgent(assignee);
  if (!ctx || !ctx.worktreePath || !existsSync(ctx.worktreePath)) return null;
  const cwd = ctx.worktreePath;
  const head = readonlyGit(cwd, ['rev-parse', 'HEAD']);
  if (!head.ok || !head.out.trim()) return null;
  const headSha = head.out.trim();
  // Base = merge-base(baseBranch, HEAD) so we show only this branch's commits.
  const baseRef = ctx.baseBranch || 'HEAD';
  const mb = readonlyGit(cwd, ['merge-base', baseRef, 'HEAD']);
  const baseSha = (mb.ok && mb.out.trim()) ? mb.out.trim() : baseRef;
  const nameStatusR = readonlyGit(cwd, ['diff', '--name-status', `${baseSha}..${headSha}`]);
  const patchR = readonlyGit(cwd, ['diff', `${baseSha}..${headSha}`]);
  // FAIL-CLOSED: if EITHER git read failed we cannot trust the review input — return
  // null so the gate parks the card as a diff_error (never review/accept a partial
  // or empty result that a failed command produced).
  if (!nameStatusR.ok || !patchR.ok) return null;
  const nameStatus = nameStatusR.out ?? '';
  let patch = patchR.out ?? '';
  const truncated = Buffer.byteLength(patch, 'utf8') > REVIEW_DIFF_MAX_BYTES;
  if (truncated) patch = patch.slice(0, REVIEW_DIFF_MAX_BYTES);
  const empty = !nameStatus.trim() && !patch.trim();
  const diffHash = createHash('sha256').update(`${baseSha}\n${headSha}\n${nameStatus}\n${patch}`).digest('hex').slice(0, 16);
  return { baseSha, headSha, diffHash, patch, nameStatus, truncated, empty };
}

/** Run the deterministic verification bookend for a task's worktree. Resolves the
 *  worktree from the AUTHORITATIVE git context (must match the task's project), runs
 *  the project's verifyCommand via the bounded, scrubbed-env, process-tree-killing
 *  runner, and classifies the facts. Returns null when verification isn't configured. */
async function computeVerification(task: GateTask, proj: GateProjectConfig): Promise<{
  result: ReturnType<typeof classifyVerification>;
  disposition: 'pass' | 'work-defect' | 'infra';
  headSha?: string; commandHash?: string; durationMs?: number; outputTail?: string; outputTruncated?: boolean;
} | null> {
  const command = (proj.verifyCommand ?? '').trim();
  if (!command) return null; // not configured
  const assignee = task.assignee;
  // Worktree IDENTITY guard (Codex plan review + review P1): resolve ONLY from the
  // authoritative git context, and require it to belong to the SAME project as the
  // task, with BOTH ids present and EXACTLY equal. A missing task.projectId or a
  // context with projectId:null (agent spawned/restored without a project) must
  // REFUSE — we never run a project's shell command in an unbound/unrelated worktree.
  const ctx = assignee ? gitContexts.getByAgent(assignee) : undefined;
  const projectBound = !!ctx && !!ctx.projectId && !!task.projectId && ctx.projectId === task.projectId;
  if (!ctx || !ctx.worktreePath || !existsSync(ctx.worktreePath) || !projectBound) {
    const facts = { hasCommand: true, cleanBefore: null as boolean | null };
    const result = classifyVerification(facts);
    return { result, disposition: verificationDisposition(result.outcome) };
  }
  const timeoutMs = projects.effectiveVerifyTimeout(proj.verifyTimeoutMs);
  // Login-shell PATH: a Finder-launched packaged app inherits a minimal PATH that
  // lacks node/npm/nvm etc, which would make `npm test` exit 127 and be misread as a
  // worker test failure. Seed the command with the same PATH the user's shell sees.
  const facts = await runVerification({
    cwd: ctx.worktreePath, expectedRoot: ctx.worktreePath, command, timeoutMs,
    resolvedPath: userShellPath()
  });
  const result = classifyVerification(facts);
  const commandHash = commandHashOf(command); // shared w/ the controller cache
  return {
    result,
    disposition: verificationDisposition(result.outcome),
    headSha: facts.headAfter ?? facts.headBefore ?? undefined,
    commandHash,
    durationMs: facts.durationMs,
    outputTail: facts.outputTail,
    outputTruncated: facts.outputTruncated
  };
}

/** Execution-free worktree-clean probe for reviewer-PASS finalization (review P1).
 *  Same authoritative worktree-identity guard as computeVerification, but reads only
 *  git status/HEAD — never runs the command. Returns null when verification isn't
 *  configured (nothing to re-check). */
async function computeRecheck(task: GateTask, proj: GateProjectConfig): Promise<{ kind: 'clean' | 'dirty' | 'infra'; headSha?: string | null; reason?: string } | null> {
  const command = (proj.verifyCommand ?? '').trim();
  if (!command) return null;
  const assignee = task.assignee;
  const ctx = assignee ? gitContexts.getByAgent(assignee) : undefined;
  const projectBound = !!ctx && !!ctx.projectId && !!task.projectId && ctx.projectId === task.projectId;
  if (!ctx || !ctx.worktreePath || !existsSync(ctx.worktreePath) || !projectBound) {
    return { kind: 'infra', reason: 'worktree_context_unavailable' };
  }
  return recheckWorktreeClean({ cwd: ctx.worktreePath, expectedRoot: ctx.worktreePath });
}

const reviewGate = new ReviewGateController({
  readTasks: () => {
    try { return ((hive.tasks() as { tasks?: GateTask[] }).tasks ?? []); } catch { return []; }
  },
  readProjects: () => (readConfig().projects ?? []).map((p) => ({
    id: p.id, reviewerIds: p.reviewerIds, reviewPolicy: p.reviewPolicy,
    reviewMaxRounds: p.reviewMaxRounds, primaryManagerId: p.primaryManagerId ?? null,
    verifyCommand: p.verifyCommand, verifyTimeoutMs: p.verifyTimeoutMs
  })),
  readAgents: () => hive.registry().agents,
  liveIds: () => new Set(ptyToAgent.values()),
  receivable: (provider) => canReceiveInbox(provider as AgentProvider | undefined),
  computeDiff: computeReviewDiff,
  currentHead: (task) => {
    const ctx = task.assignee ? gitContexts.getByAgent(task.assignee) : undefined;
    if (!ctx || !ctx.worktreePath || !existsSync(ctx.worktreePath)) return null;
    const head = readonlyGit(ctx.worktreePath, ['rev-parse', 'HEAD']);
    return head.ok && head.out.trim() ? head.out.trim() : null;
  },
  verify: computeVerification,
  recordVerification: (taskId, attemptId, payload, opts) => hive.recordVerificationResult(taskId, attemptId, payload, opts),
  recheckClean: computeRecheck,
  finalizeVerifiedPass: (taskId, binding, check, opts) => hive.finalizeVerifiedPass(taskId, binding, check, opts),
  openReview: (taskId, pin) => hive.openReview(taskId, pin),
  markPending: (taskId, attemptId, reviewerId, requestMessageId) => hive.markReviewPending(taskId, attemptId, reviewerId, requestMessageId),
  markSkipped: (taskId, pin, reason) => { hive.markReviewSkipped(taskId, pin, reason); },
  blockInfra: (taskId, classification) => { hive.blockReviewInfra(taskId, classification); },
  recordVerdict: (taskId, reply, opts) => hive.recordReviewVerdict(taskId, reply, opts),
  send: (partial, from) => hive.send(partial as Partial<HiveMessage>, from).id,
  log: (line) => { console.log('[reviewGate]', line); }
});
// Capture reviewer verdict replies as they route (additive subscriber — does not
// clobber the closing-time observer).
hive.subscribeRoutedObserver((msg) => reviewGate.onRouted(msg));
// Reconciliation tick: dispatches reviews for newly-done cards + recovers pending
// reviews after a restart. 5s cadence matches the Slack/webhook observers.
// tick() is async (a card may need a verification suite run). Guard against
// overlapping ticks with a re-entrancy flag, and never let a rejection break the
// loop. The controller itself single-flights per task and caps concurrency.
let reviewGateTickInFlight = false;
const reviewGateTimer = setInterval(() => {
  if (reviewGateTickInFlight) return;
  reviewGateTickInFlight = true;
  void reviewGate.tick()
    .catch((e) => console.error('[reviewGate] tick failed:', e))
    .finally(() => { reviewGateTickInFlight = false; });
}, 5000);
if (typeof reviewGateTimer.unref === 'function') reviewGateTimer.unref();

// ── #23 Auto-dispatch controller ──────────────────────────────────────────────
// Idle workers autonomously pull eligible, God-authored, project-scoped work.
// Ships OFF (config.dispatchMode defaults 'off'); 'observe' computes matches +
// audits WITHOUT mutating the ledger; 'on' claims → delivers → rolls back on
// failure, and maintains leases. All the safety guards live in DispatchController;
// index.ts just injects authoritative main-process state (never anything an agent
// sends). Merge stays human-only — this only routes WORK, never GitHub actions.

/** Content-free dispatch audit ring (last N events) for observe-mode inspection +
 *  the renderer's dispatch panel. No titles/bodies — ids + reasons only. */
const dispatchAudit: DispatchAuditEvent[] = [];
const DISPATCH_AUDIT_CAP = 500;
function pushDispatchAudit(e: DispatchAuditEvent): void {
  dispatchAudit.push(e);
  if (dispatchAudit.length > DISPATCH_AUDIT_CAP) dispatchAudit.splice(0, dispatchAudit.length - DISPATCH_AUDIT_CAP);
  try { liveWebContents()?.send('dispatch:audit', e); } catch { /* best-effort */ }
}

/** Is this worker paused / halted / awaiting a human approval per operator control? */
function isControlBlocked(agentId: string): boolean {
  try {
    const s = control.snapshot(agentId);
    return s.paused || s.halted || s.autoDeliveryPaused || s.pendingApprovals > 0;
  } catch { return true; } // fail-closed: if we can't read control state, don't dispatch
}

/** For a code project: does this worker's worktree have NO uncommitted changes AND
 *  no un-merged prior work (its agent branch is not ahead of base)? Returns null
 *  when there's no git context / repo (⇒ non-code card ⇒ fine to dispatch). Returns
 *  false when the tree is dirty or the branch is ahead of base (unmerged prior work),
 *  so we never stack a second card's diff on top of work awaiting a human merge. */
function dispatchWorktreeReady(agentId: string, proj: DispatchProjectConfig): boolean | null {
  // No repo configured for the project ⇒ not a code-project pull ⇒ nothing to guard.
  if (!proj.repoRoot || !proj.repoRoot.trim()) return null;
  const ctx = gitContexts.getByAgent(agentId);
  if (!ctx || !ctx.worktreePath || !existsSync(ctx.worktreePath)) {
    // The project IS a code repo (repoRoot set) but this worker has NO matching
    // isolated worktree/broker context — it was spawned without isolation or from a
    // non-repo cwd. Dispatching code work here would let it operate in the wrong /
    // shared cwd with no branch of its own. FAIL CLOSED: block the pull (false), never
    // treat missing context as ready (Codex review). A correctly-isolated worker gets
    // a fresh worktree at spawn, so a real code worker WILL have a context.
    return false;
  }
  // The worker's ACTIVE worktree belongs to a DIFFERENT project. Dispatching project B
  // to a worker whose live worktree/branch is checked out on project A would let it
  // scribble project B's work onto project A's branch (Codex review). A multi-project
  // worker must finish + hand off its current project's branch before taking another
  // project's card — treat as NOT ready (skip), never as n/a.
  if (ctx.projectId && ctx.projectId !== proj.id) return false;
  // Dirty tree? (any porcelain output = uncommitted changes)
  const status = readonlyGit(ctx.worktreePath, ['status', '--porcelain']);
  if (!status.ok) return false;                 // can't measure ⇒ fail-closed (skip)
  if (status.out.trim().length > 0) return false; // uncommitted changes present
  // Unmerged prior work? (commits on the agent branch not in base)
  const base = ctx.baseBranch || 'main';
  const ahead = readonlyGit(ctx.worktreePath, ['rev-list', '--count', `${base}..HEAD`]);
  if (!ahead.ok) return false;                  // can't measure ⇒ fail-closed (skip)
  const n = parseInt(ahead.out.trim() || '0', 10);
  if (!Number.isFinite(n)) return false;
  if (n === 0) return true;                      // nothing ahead ⇒ clean, ready
  // Ahead of base by commit COUNT — but a SQUASH or REBASE merge upstream rewrites
  // history so the branch is "ahead" yet its content is already merged. If HEAD's tree
  // is identical to base's tree, there is no un-merged content — treat as ready. This
  // stops a worker being permanently blocked after its PR was squash-merged (Codex
  // review). `git diff --quiet <base> HEAD` exits 0 when trees match, 1 when they differ.
  const treeDiff = readonlyGit(ctx.worktreePath, ['diff', '--quiet', base, 'HEAD']);
  if (treeDiff.ok) return true;                  // exit 0 ⇒ no content diff vs base ⇒ merged
  return false;                                  // real un-merged content awaits a human merge
}

/** Deliver a bounded work contract to a worker's inbox (durable). Returns the
 *  message id, or null when the provider can't receive durable inbox work (⇒ the
 *  dispatcher rolls the claim back). Never leaks secrets; carries only ids + a
 *  report-to-god instruction (a worker completes THROUGH god, which owns the
 *  ledger's md-task broker — see the readiness gate). */
  /** True iff mail to this provider lands in a DURABLE inbox file (Claude + bridged
   *  Antigravity/Codex), NOT the ephemeral terminal work-order handoff (proxy tier:
   *  qwen/crush). Used to gate autonomous dispatch so a claim is only made when the
   *  work can actually be delivered durably. */
  function hasDurableInbox(provider: AgentProvider | undefined): boolean {
    if (!canReceiveInbox(provider)) return false;
    const b = bridgeOf(provider);
    if (b && b.kind === 'proxy' && b.inboxDelivery === 'terminal') return false;
    return true;
  }

  function deliverDispatch(workerId: string, task: DispatchTask): string | null {
    const agent = hive.registry().agents[workerId];
    if (!agent) return null;
    // Auto-dispatch ONLY to providers with a DURABLE inbox (Claude + bridged
    // Antigravity/Codex). Proxy-terminal providers (qwen/crush) "canReceiveInbox"
    // but their mail actually rides the terminal work-order handoff, which bounces
    // to god when the renderer is unavailable — hive.send() still returns a message
    // id, so we'd report a false delivery success and never roll the claim back
    // (Codex review). God can still hand-dispatch to those providers; autonomous
    // pull won't. This also means eligible workers below are pre-filtered the same
    // way so we never *claim* a card we then can't durably deliver.
    if (!hasDurableInbox(agent.provider as AgentProvider | undefined)) return null;
  try {
    const msg = hive.send({
      to: workerId,
      act: 'request',
      subject: `[dispatch] ${task.title}`,
      body: `You've been auto-assigned kanban card ${task.id} (project ${task.projectId ?? 'n/a'}). It is yours (leased to you) — work it now.\n\nWhen you finish, report completion to god (do NOT edit the task board yourself); god moves the card to 'done' through the task broker so the review gate and your lease are handled correctly. If you get stuck or it needs a human decision, tell god.`,
      requires_reply: false,
      projectId: task.projectId
    }, 'dispatch');
    return msg.id;
  } catch { return null; }
}

const dispatchController = new DispatchController({
  mode: () => (readConfig().dispatchMode ?? 'off') as DispatchMode,
  readTasks: () => {
    // STRICT read (throws on corrupt/dup-id) — the controller catches + stands down.
    return hive.listTasksStrict() as unknown as DispatchTask[];
  },
  readProjects: () => (readConfig().projects ?? []).map((p) => ({
    id: p.id, dispatchPolicy: p.dispatchPolicy, repoRoot: p.repoRoot
  })),
  readAgents: () => hive.registry().agents as unknown as Record<string, DispatchAgent>,
  liveIds: () => new Set(ptyToAgent.values()),
  foreignLedgerWrite: () => !!hive.foreignLedgerWrite(),
  isAvailable: (agentId) => availability.isAvailable(agentId),
    inboxBacklog: (agentId) => { try { return hive.inboxBacklog(agentId); } catch { return 1; } },
    isControlBlocked,
    canDeliverTo: (agentId) => {
      const a = hive.registry().agents[agentId];
      return hasDurableInbox(a?.provider as AgentProvider | undefined);
    },
    worktreeReadyFor: dispatchWorktreeReady,
  isDepSatisfied: (depId, tasks) => {
    const dep = (tasks as unknown as HiveTask[]).find((t) => t.id === depId);
    if (!dep) return false; // missing dependency → not satisfied (blocks the card)
    return isAcceptedDone(dep, { gated: isGatedTask(dep) });
  },
  claimTask: (taskId, agentId, opts) => {
    const r = hive.claimTask(taskId, agentId, opts);
    return r.ok
      ? { ok: true, task: r.task as unknown as DispatchTask }
      : { ok: false, reason: r.reason, currentRev: r.currentRev };
  },
  releaseClaim: (taskId, agentId, opts) => { const r = hive.releaseClaim(taskId, agentId, opts); return r.ok ? { ok: true } : { ok: false, reason: r.reason }; },
  deliver: deliverDispatch,
  renewLease: (taskId, agentId) => { const r = hive.renewLease(taskId, agentId); return { ok: r.ok }; },
  reapExpiredLeases: () => hive.reapExpiredLeases(),
  audit: pushDispatchAudit,
  log: (line) => { console.log('[dispatch]', line); }
});
// Reconciliation tick: 5s cadence, re-entrancy-guarded, unref'd. When dispatchMode
// is 'off' the tick returns immediately (fully inert — no ledger read/write). The
// controller itself gates every mutation on mode + the foreign-write tripwire.
let dispatchTickInFlight = false;
const dispatchTimer = setInterval(() => {
  if (dispatchTickInFlight) return;
  dispatchTickInFlight = true;
  try { dispatchController.tick(); }
  catch (e) { console.error('[dispatch] tick failed:', e); }
  finally { dispatchTickInFlight = false; }
}, 5000);
if (typeof dispatchTimer.unref === 'function') dispatchTimer.unref();

// Real human endpoint: a message to 'human' parks a durable ASK-ME/approval record
// and surfaces it on the floor. This is what makes the human merge/deploy gate real
// (the god can no longer self-approve as "the human"). Best-effort renderer nudge.
hive.setHumanObserver((msg) => {
  try {
    const wc = liveWebContents();
    wc?.send('hive:humanAsk', {
      id: msg.id,
      from: msg.from,
      subject: msg.subject,
      body: msg.body,
      projectId: msg.projectId ?? null,
      at: msg.created_at
    });
  } catch { /* best-effort: the durable on-disk human-inbox record is the source of truth */ }
});
// Human ASK-ME endpoint: list + acknowledge parked human escalations. Durable
// source is hive/human-inbox on disk (survives restarts); these back the renderer
// board so an escalated decision is never silently lost on reload.
ipcMain.handle('hive:humanAskList', () => {
  if (!hive.enabled()) return [];
  return hive.listHumanAsks();
});
ipcMain.handle('hive:humanAskAck', (_e, id: unknown, answer: unknown) => {
  if (!hive.enabled()) return { ok: false, error: 'hive disabled' };
  if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid id' };
  return hive.ackHumanAsk(id, typeof answer === 'string' ? answer : undefined);
});
ipcMain.handle('app:startClosingTime', () => closingTime.start());
ipcMain.handle('app:cancelClosingTime', () => closingTime.cancel());

// ─── IPC: #23 auto-dispatch (observe/on) ─────────────────────────────────────
// Read the current mode + the content-free audit ring (what auto-dispatch has
// matched/dispatched). Setting the mode goes through the validated config path; a
// human confirm for switching to 'on' is left to the renderer settings UI.
ipcMain.handle('dispatch:status', () => ({
  mode: (readConfig().dispatchMode ?? 'off') as DispatchMode,
  audit: dispatchAudit.slice(-200)
}));
ipcMain.handle('dispatch:setMode', (_e, mode: unknown) => {
  if (mode !== 'off' && mode !== 'observe' && mode !== 'on') {
    return { ok: false, error: 'mode must be off|observe|on' };
  }
  try { writeConfig({ dispatchMode: mode }); return { ok: true, mode }; }
  catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
});

// ─── IPC: full reset (wipe data + config, relaunch into onboarding) ──────────
ipcMain.handle('app:resetAll', () => {
  allowQuit = true;
  // Tear everything down first so nothing writes back into the dirs we wipe.
  try { clearMissionTimers(); } catch (e) { console.error('[reset] clearMissionTimers:', e); }
  try { clearContextTimers(); } catch (e) { console.error('[reset] clearContextTimers:', e); }
  try { stopWebhookDoneObserver(); } catch (e) { console.error('[reset] stopWebhookDoneObserver:', e); }
  try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[reset] stopWorkerWatcher:', e); }
  try { integrationBroker.stop(); } catch (e) { console.error('[reset] broker.stop:', e); }
  try { gitBroker?.stop(); gitBroker = null; } catch (e) { console.error('[reset] gitBroker.stop:', e); }
  try { taskBroker?.stop(); taskBroker = null; } catch (e) { console.error('[reset] taskBroker.stop:', e); }
  try { mailBroker?.stop(); mailBroker = null; } catch (e) { console.error('[reset] mailBroker.stop:', e); }
  try { hive.stopRouter(); } catch (e) { console.error('[reset] stopRouter:', e); }
  try { hookServer.stop(); } catch (e) { console.error('[reset] hookServer.stop:', e); }
  try { telemetry.stop(); } catch (e) { console.error('[reset] telemetry.stop:', e); }
  try { stopSlackServer(); } catch (e) { console.error('[reset] slack.stop:', e); }
  try { memory.stop(); } catch (e) { console.error('[reset] memory.stop:', e); }
  try { reflector.stop(); } catch (e) { console.error('[reset] reflector.stop:', e); }
  try { persist.close(); } catch (e) { console.error('[reset] persist.close:', e); }
  try { ptyManager.killAll(); } catch (e) { console.error('[reset] killAll:', e); }
  // Erase the hive (Michael's + every agent's memory, inboxes, tasks, board,
  // git history) and the semantic-memory palace. Only these harness-created
  // subdirs are removed — never the user's whole harnessHome folder.
  for (const dir of [hive.root(), memory.palacePath()]) {
    if (!dir) continue;
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (e) { console.error('[reset] rm', dir, e); }
  }
  // The roster is the renderer's half of the same state, so it retires with the
  // hive — archived into roster-backups/ rather than deleted, and cleared as the
  // active file so re-selecting this folder later doesn't resurrect agents whose
  // sessions and memory are gone.
  try { roster.archive(); }
  catch (e) { console.error('[reset] roster.archive:', e); }
  // Stop the meeting capture sidecar before app.exit() (which skips will-quit),
  // so a reset while recording doesn't orphan the native recorder.
  try { meeting.detector.stop(); meeting.capture.killSync(); } catch (e) { console.error('[reset] meeting.killSync:', e); }
  // Back to first-run defaults, then relaunch clean so all in-memory services
  // re-bootstrap from scratch and the renderer lands on onboarding.
  resetConfig();
  app.relaunch();
  app.exit(0);
});

// ─── IPC: token telemetry (real usage + est. cost from CC transcripts) ───────
// Reconciler/fallback path: per-cwd transcript sum, now priced PER MODEL (cost
// bug #1 fixed in pricing.ts). Kept for back-compat with the existing UsageRow.
ipcMain.handle('hive:agentUsage', (_evt, cwd: unknown) =>
  typeof cwd === 'string' ? readAgentUsage(cwd) : null);
// Current context size (tokens) of an agent's LIVE session — the transcript
// path is learned from the agent's hook payloads (SessionStart fires right at
// spawn), so this works even when several agents share one cwd. Null until the
// first hook fires; a known-but-empty transcript reads as 0 so a freshly
// (re)started session zeroes the gauge instead of leaving a stale value up.
ipcMain.handle('hive:agentContext', (_evt, agentId: unknown) => {
  if (typeof agentId !== 'string') return null;
  const tp = hookServer.transcriptPath(agentId);
  if (!tp) return null;
  return readContextTokens(tp) ?? 0;
});

// A consolidated, NON-SENSITIVE per-agent directory for the voice read-layer
// (Realtime Michael's get_agent_detail / list_agents). One read that joins
// everything the office-floor sidebar + telemetry know per agent: the registry
// record (name/role/provider/cwd/status/archived/isGod/isAssistant/sessionId/
// cwdValid), live token + breaker + last-tool telemetry, and the current context
// window fill. Includes ARCHIVED agents (unlike the heartbeat's fleet.json, which
// is live-only) so Michael can speak to inactive agents — their cwd and memory
// stay reachable. PII-free: no secrets, env, or API keys ever leave main; cost is
// carried as tokens (+ a usd field the voice layer deliberately never speaks).
ipcMain.handle('hive:agentDirectory', () => {
  if (!hive.enabled()) return { godId: null, agents: [] };
  const reg = hive.registry();
  const snap = telemetry.snapshot();
  const usageById = new Map(snap.usage.map((u) => [u.agentId, u]));
  const now = Date.now();
  const agents = Object.entries(reg.agents).map(([id, a]) => {
    const u = usageById.get(id);
    const spans = snap.spans[id] ?? [];
    const tokens = u ? u.input + u.output + u.cacheRead + u.cacheCreation : 0;
    const ctx = hookServer.contextFor(id);
    return {
      id,
      name: a.name,
      role: a.role ?? (a.isGod ? 'orchestrator' : 'agent'),
      provider: a.provider ?? 'claude',
      model: u?.model ?? null,
      status: a.status ?? 'idle',
      cwd: a.cwd ?? null,
      cwdValid: a.cwdValid ?? null,
      archived: !!a.archived,
      isGod: !!a.isGod,
      isAssistant: !!a.isAssistant,
      sessionId: a.sessionId ?? null,
      hasMemory: hive.hasMemory(id),
      inboxBacklog: hive.inboxBacklog(id),
      breaker: breaker.levelFor(id),
      tokens,
      usd: u ? Number(u.usd.toFixed(4)) : 0,
      lastTool: spans.length ? spans[spans.length - 1].tool : null,
      lastActiveSecAgo: u ? Math.round((now - u.ts) / 1000) : null,
      contextTokens: ctx?.tokens ?? null,
      contextLimit: ctx?.limit ?? null,
      contextPct: ctx && ctx.limit > 0 ? Math.round((ctx.tokens / ctx.limit) * 100) : null
    };
  });
  return { godId: reg.godId, agents };
});

// ─── IPC: live telemetry (the OTel collector — the locked usage-provider seam) ─
// The fleet grid + span waterfall (#7B) read these; Lane A's breaker (#6)
// consumes getAgentUsage in-process via the provider, not over IPC.
ipcMain.handle('telemetry:usage', (_evt, agentId: unknown) =>
  typeof agentId === 'string' ? telemetry.getAgentUsage(agentId) : null);
ipcMain.handle('telemetry:spans', (_evt, agentId: unknown) =>
  typeof agentId === 'string' ? telemetry.getSpans(agentId) : []);
ipcMain.handle('telemetry:snapshot', () => telemetry.snapshot());

// ─── IPC: circuit-breaker state (Lane A #6 policy → this lane's avatars/meter) ─
// Lane A's breaker calls this with a BreakerState; we fan it out to the renderer
// on `control:breakerState`, where the avatar adapter gives it precedence over
// hook-derived status (#5C looping/zombie). Defined here so the channel exists
// before Jim's policy lands; he produces, this lane consumes.
ipcMain.handle('control:setBreakerState', (_evt, state: unknown) => {
  try { liveWebContents()?.send('control:breakerState', state); } catch { /* window tore down */ }
  return { ok: true };
});

// ─── IPC: operator control over agents (#7C.1–7C.3) ─────────────────────────
// All return the agent's fresh control snapshot so the UI can reflect state.
ipcMain.handle('control:pause', (_evt, agentId: unknown, on: unknown) => {
  if (typeof agentId !== 'string') return null;
  control.pause(agentId, on === true);
  return control.snapshot(agentId);
});
ipcMain.handle('control:autoDelivery', (_evt, agentId: unknown, paused: unknown) => {
  if (typeof agentId !== 'string') return null;
  const on = paused === true;
  control.pauseAutoDelivery(agentId, on);
  const current = new Set(readConfig().autoDeliveryPausedAgents ?? []);
  if (on) current.add(agentId); else current.delete(agentId);
  writeConfig({ autoDeliveryPausedAgents: Array.from(current).sort() });
  return control.snapshot(agentId);
});
ipcMain.handle('control:resume', (_evt, agentId: unknown) => {
  if (typeof agentId !== 'string') return null;
  control.resume(agentId);
  return control.snapshot(agentId);
});
ipcMain.handle('control:gateTool', (_evt, agentId: unknown, tool: unknown, on: unknown) => {
  if (typeof agentId !== 'string' || typeof tool !== 'string') return null;
  control.gateTool(agentId, tool, on === true);
  return control.snapshot(agentId);
});
ipcMain.handle('control:steer', (_evt, agentId: unknown, text: unknown) => {
  if (typeof agentId !== 'string' || typeof text !== 'string') return null;
  control.steer(agentId, text);
  return control.snapshot(agentId);
});
ipcMain.handle('control:halt', (_evt, agentId: unknown) => {
  if (typeof agentId !== 'string') return null;
  control.halt(agentId);
  return control.snapshot(agentId);
});
ipcMain.handle('control:snapshot', (_evt, agentId: unknown) =>
  typeof agentId === 'string' ? control.snapshot(agentId) : null);

// ─── IPC: tool-approval board (Feature A) — human approve/deny of a worker's ──
// designated-risky tool call. All three are trusted-window-only (they act on a
// worker's execution). Approve installs a one-shot grant for the EXACT call and
// wakes the worker (durable inbox + steer) to re-attempt it once; deny leaves a
// runtime tombstone and steers the worker to stop trying.
ipcMain.handle('control:listApprovals', (evt) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const pending = control.listPendingApprovals().map((r) => ({
    requestId: r.requestId,
    agentId: r.agentId,
    agentName: hive.agentName(r.agentId) ?? r.agentId,
    tool: r.tool,
    preview: r.preview,
    createdAt: r.createdAt
  }));
  return { ok: true as const, pending };
});
ipcMain.handle('control:approveApproval', async (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { agentId?: unknown; requestId?: unknown };
  if (typeof a.agentId !== 'string' || typeof a.requestId !== 'string') return { ok: false as const, error: 'invalid request' };
  // MAIN-OWNED NATIVE CONFIRMATION (Codex R3 P1-5 + full-input inspection). A
  // provenance check on the IPC sender proves the call came from our window, NOT
  // that a human actually intends to authorize THIS exact call. Granting a bypass
  // worker a risky tool is high-consequence, so require an OS-native confirm that
  // shows the FULL input and cannot be forged by a compromised renderer.
  const pend = control.getPendingApproval(a.agentId, a.requestId);
  if (!pend) return { ok: false as const, error: 'already-resolved' };
  const who = hive.agentName(a.agentId) ?? a.agentId;
  const win = BrowserWindow.fromWebContents(evt.sender) ?? mainWindow ?? undefined;
  const detail = pend.fullInputTruncated
    ? `${pend.fullInputJson}\n\n⚠️ Input too large to show in full — inspect the agent's transcript before approving.`
    : pend.fullInputJson;
  let choice = 1; // default to Cancel
  try {
    const r = await dialog.showMessageBox(win as BrowserWindow, {
      type: 'warning',
      buttons: ['Approve this exact call', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      message: `Approve ${who}'s ${pend.tool} call?`,
      detail: `This grants ONE run of exactly this ${pend.tool} input:\n\n${detail}`
    });
    choice = r.response;
  } catch { choice = 1; }
  if (choice !== 0) return { ok: false as const, error: 'cancelled' };
  // Re-fetch nothing: grantOnce is atomic on the requestId and refuses if the
  // request was resolved or the runtime changed while the dialog was open.
  const res = control.grantOnce(a.agentId, a.requestId);
  if (!res.ok) return { ok: false as const, error: res.reason };
  // Wake the worker: a durable inbox note (delivered on idle) + an in-turn steer.
  const msg = `HUMAN APPROVED your ${res.tool} request. Re-attempt that EXACT tool call ONCE now — changing its input will require another approval.`;
  try { hive.send({ to: res.agentId, act: 'inform', subject: `Approved: ${res.tool}`, body: msg }, 'human'); } catch { /* best-effort */ }
  try { control.steer(res.agentId, msg); } catch { /* best-effort */ }
  liveWebContents()?.send('control:approvalsChanged');
  return { ok: true as const };
});
ipcMain.handle('control:denyApproval', (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { agentId?: unknown; requestId?: unknown; reason?: unknown };
  if (typeof a.agentId !== 'string' || typeof a.requestId !== 'string') return { ok: false as const, error: 'invalid request' };
  const res = control.denyApproval(a.agentId, a.requestId);
  if (!res.ok) return { ok: false as const, error: res.reason };
  const extra = typeof a.reason === 'string' && a.reason.trim() ? ` Reason: ${a.reason.trim().slice(0, 300)}` : '';
  const msg = `HUMAN DECLINED your ${res.tool} request.${extra} Do NOT retry that call — find another approach or report that you're blocked.`;
  try { hive.send({ to: res.agentId, act: 'inform', subject: `Declined: ${res.tool}`, body: msg }, 'human'); } catch { /* best-effort */ }
  try { control.steer(res.agentId, msg); } catch { /* best-effort */ }
  liveWebContents()?.send('control:approvalsChanged');
  return { ok: true as const };
});

// ─── IPC: scheduled missions (recurring auto-dispatch) ──────────────────────
ipcMain.handle('missions:list', () => readConfig().missions ?? []);
ipcMain.handle('missions:save', (_evt, missions) => {
  // lastFiredAt is scheduler-owned. The renderer loads missions once and later
  // sends back a STALE array, so a wholesale write would clobber every
  // lastFiredAt the scheduler has stamped since. Merge by id and keep the newer
  // lastFiredAt (almost always the persisted one) so the UI can never erase it.
  const incoming = (Array.isArray(missions) ? missions : []) as ScheduledMission[];
  const persistedById = new Map(
    (readConfig().missions ?? []).map((m) => [m.id, m] as const)
  );
  const merged = incoming.map((m) => {
    const prevLastFired = persistedById.get(m.id)?.lastFiredAt ?? 0;
    const lastFiredAt = Math.max(m.lastFiredAt ?? 0, prevLastFired) || undefined;
    return { ...m, lastFiredAt };
  });
  writeConfig({ missions: merged });
  syncMissions();
  return { ok: true };
});

// ─── IPC: full-text search across hive files (board, tasks, memory) ──────────
ipcMain.handle('hive:textSearch', (_evt, query: unknown) => {
  if (typeof query !== 'string' || !query.trim()) return { ok: false, results: [] };
  const root = hive.root();
  if (!root) return { ok: false, results: [] };
  const q = query.toLowerCase();
  const results: Array<{ source: string; excerpt: string }> = [];
  // Each target file is (path, readable label). agents/<id>/memory.md is expanded below.
  const targets: Array<{ path: string; source: string }> = [
    { path: join(root, 'board.md'), source: 'board.md' },
    { path: join(root, 'tasks.json'), source: 'tasks.json' }
  ];
  const agentsDir = join(root, 'agents');
  if (existsSync(agentsDir)) {
    for (const id of readdirSync(agentsDir)) {
      targets.push({ path: join(agentsDir, id, 'memory.md'), source: `${id}/memory.md` });
    }
  }
  for (const { path, source } of targets) {
    if (!existsSync(path)) continue;
    let hits = 0;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (hits >= 3) break;
      const idx = line.toLowerCase().indexOf(q);
      if (idx === -1) continue;
      // ~40 chars of context on either side of the match.
      const excerpt = line.slice(Math.max(0, idx - 40), idx + q.length + 40).trim();
      results.push({ source, excerpt });
      hits++;
    }
  }
  return { ok: true, results };
});

// ─── IPC: GitHub issue ingestion + human-confirmed close/reopen (gh CLI) ─────
// Authority comes from a TRUSTED projectId resolved to owner/repo in MAIN
// (repoForProject) — never a renderer-supplied cwd. Reads are gated to a trusted
// window (private issue/CI metadata); mutations (close/reopen) ALSO require a
// native confirm dialog and are reachable ONLY from a trusted window, never from
// an agent capability. Every gh call goes through the hardened runner (runTool).

/** Auth env for the human-initiated GitHub ISSUE path. Starts from the hardened
 *  broker env (non-interactive pins, agent-deny/config-routing stripped) but
 *  RE-ADDS the user's GitHub host/config routing from the TRUSTED main-process
 *  env — GH_HOST (GitHub Enterprise) and GH_CONFIG_DIR (a custom auth profile) —
 *  which the broker strips to deny agent redirection. These are safe here: every
 *  issue call pins an explicit `--repo owner/repo`, so GH_REPO is deliberately
 *  NOT re-added (we never want an implicit repo override), only host/auth. */
function buildGitHubIssueAuthEnv(): Record<string, string> {
  const out = buildGitBrokerAuthEnv();
  for (const k of ['GH_HOST', 'GH_CONFIG_DIR']) {
    const v = process.env[k];
    if (typeof v === 'string' && v !== '') out[k] = v;
  }
  return out;
}

/** GitHubIssueDeps — same hardened runner as the merge path, with the issue auth
 *  env that preserves the user's GH host/config routing. */
function githubIssueDeps(): import('./githubIssues').GitHubIssueDeps {
  return {
    resolveExe: (t) => ptyManager.commandPath(t),
    authEnv: buildGitHubIssueAuthEnv,
    brokerWorkDir: ensureGitBrokerWorkDir,
    audit: (e) => appendGitBrokerAudit({
      eventId: `${e.op}-${Date.now().toString(36)}`, at: e.at, agentId: 'human',
      op: e.op, repo: e.repo, issueNumber: e.number, ok: e.ok, error: e.error
    })
  };
}

/** List issues (bounded metadata, no bodies) for a project's configured repo. */
ipcMain.handle('github:issuesForProject', async (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { projectId?: unknown; state?: unknown };
  const repo = typeof a.projectId === 'string' ? repoForProject(a.projectId) : null;
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const { listIssuesForPanel } = await import('./githubIssues');
  const state = a.state === 'closed' || a.state === 'all' ? a.state : 'open';
  return listIssuesForPanel(repo, githubIssueDeps(), { state });
});

/** Fetch one issue in full (body + node id) for the adopt/detail view. */
ipcMain.handle('github:viewIssue', async (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { projectId?: unknown; number?: unknown };
  const repo = typeof a.projectId === 'string' ? repoForProject(a.projectId) : null;
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  const { viewIssue } = await import('./githubIssues');
  return viewIssue(repo, Number(a.number), githubIssueDeps());
});

/** Adopt a GitHub issue into a real HiveTask: fetch it in MAIN, fence the body,
 *  mint a task carrying github provenance (repo/number/url/nodeId), and hand god
 *  a fenced DATA block referencing the new card. Trusted-window only. Dedups on
 *  the stable node id so re-adopting the same issue updates, never duplicates. */
ipcMain.handle('github:adoptIssue', async (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { projectId?: unknown; number?: unknown };
  if (typeof a.projectId !== 'string') return { ok: false as const, error: 'invalid request' };
  const repo = repoForProject(a.projectId);
  if (!repo) return { ok: false as const, error: 'project has no configured githubRepo' };
  if (!hive.enabled()) return { ok: false as const, error: 'hive not enabled' };
  const { viewIssue, fenceIssueForPrompt, safeTitleLine } = await import('./githubIssues');
  const cur = await viewIssue(repo, Number(a.number), githubIssueDeps());
  if (!cur.ok || !cur.issue) return { ok: false as const, error: cur.error || 'could not fetch issue' };
  const iss = cur.issue;
  // Dedup: reuse an existing card with the SAME github node id (or repo#number).
  const existing = hive.listTasksStrict().find((t) => {
    const s = t.source;
    return s?.kind === 'github' && ((iss.nodeId && s.nodeId === iss.nodeId) || (s.repo === repo && s.number === iss.number));
  });
  const title = `#${iss.number} ${safeTitleLine(iss.title, 120)}`.trim();
  const source = { kind: 'github' as const, repo, number: iss.number, url: iss.url, nodeId: iss.nodeId || undefined };
  let taskId: string;
  if (existing) {
    taskId = existing.id;
    // Reuse the existing card, but also re-home it to the CURRENT project: an
    // issue transferred to a repo owned by a different project must follow its
    // new provenance, or pull-work eligibility + escalation keep routing it to
    // the old project's agents.
    hive.patchTask(existing.id, { title, source, projectId: a.projectId }, { expectRev: existing.rev ?? 0 });
  } else {
    taskId = `gh_${randomBytes(6).toString('hex')}`;
    const ins = hive.insertTask({
      id: taskId,
      title,
      status: 'todo',
      dependsOn: [],
      priority: 0,
      createdAt: new Date().toISOString(),
      projectId: a.projectId,
      source,
      rev: 0
    });
    if (!ins.ok) return { ok: false as const, error: `could not create task (${ins.reason})` };
  }
  const fenced = fenceIssueForPrompt({ number: iss.number, title: iss.title, url: iss.url, body: iss.body });
  return { ok: true as const, taskId, title, fenced, state: iss.state };
});

/** Close/reopen an issue — HUMAN-ONLY (trusted window + native confirm). */
async function handleIssueStateChange(evt: Electron.IpcMainInvokeEvent, op: 'close' | 'reopen', args: unknown): Promise<{ ok: boolean; error?: string; state?: string }> {
  if (!senderIsTrustedWindow(evt)) return { ok: false, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { projectId?: unknown; number?: unknown };
  if (typeof a.projectId !== 'string') return { ok: false, error: 'invalid request' };
  const repo = repoForProject(a.projectId);
  if (!repo) return { ok: false, error: 'project has no configured githubRepo' };
  const number = Number(a.number);
  if (!Number.isInteger(number) || number <= 0) return { ok: false, error: 'invalid issue number' };
  const { viewIssue, setIssueState, safeTitleLine } = await import('./githubIssues');
  const win = BrowserWindow.fromWebContents(evt.sender);
  // Re-fetch for the confirm dialog so the human sees exactly what they act on.
  const cur = await viewIssue(repo, number, githubIssueDeps());
  if (!cur.ok || !cur.issue) return { ok: false, error: cur.error || 'could not fetch issue' };
  const verb = op === 'close' ? 'Close' : 'Reopen';
  const detail =
    `${repo} #${cur.issue.number}\n${safeTitleLine(cur.issue.title, 120)}\ncurrently ${cur.issue.state.toLowerCase()}\n\n` +
    `Only you can ${op} this issue. This runs with your GitHub credentials.`;
  const choice = await dialog.showMessageBox(win ?? undefined as unknown as BrowserWindow, {
    type: 'warning', buttons: ['Cancel', `${verb} issue`], defaultId: 0, cancelId: 0,
    title: `Confirm ${op}`, message: `${verb} issue #${cur.issue.number}?`, detail
  });
  if (choice.response !== 1) return { ok: false, error: 'cancelled' };
  return setIssueState(op, repo, number, githubIssueDeps());
}
ipcMain.handle('github:closeIssue', (evt, args: unknown) => handleIssueStateChange(evt, 'close', args));
ipcMain.handle('github:reopenIssue', (evt, args: unknown) => handleIssueStateChange(evt, 'reopen', args));

// ─── IPC: GitHub CI status watcher (gh CLI) ──────────────────────────────────
// Also projectId-based + trusted-window gated (private CI metadata; no renderer
// cwd authority). listCIRuns still takes a cwd, so we resolve the project's
// repoRoot in main and pass THAT (a trusted path), never a renderer string.
ipcMain.handle('github:ciRunsForProject', async (evt, args: unknown) => {
  if (!senderIsTrustedWindow(evt)) return { ok: false as const, error: 'must be initiated from the app window' };
  const a = (args ?? {}) as { projectId?: unknown };
  const proj = typeof a.projectId === 'string' ? (readConfig().projects ?? []).find((x) => x.id === a.projectId) : null;
  const root = proj?.repoRoot;
  if (!root) return { ok: false as const, error: 'project has no configured repoRoot' };
  return listCIRuns(root);
});

// ─── IPC: desktop notifications toggle ──────────────────────────────────────
ipcMain.handle('app:setNotifications', (_evt, val) => writeConfig({ notifications: val === true }));

// ─── IPC: onboarding reliability — open Settings deep-link + login-item toggle ─
/** Open a System Settings deep-link (or https URL) in the OS default handler.
 *  Restricted to Settings panes / https so the renderer can't shell arbitrary
 *  schemes. Used by the onboarding "Permissions & reliability" step. */
ipcMain.handle('app:openExternal', async (_evt, url: unknown) => {
  if (typeof url !== 'string' || !/^(x-apple\.systempreferences:|https:\/\/)/.test(url)) {
    return { ok: false, error: 'blocked url' };
  }
  await shell.openExternal(url);
  return { ok: true };
});
/** Toggle macOS "Open at Login" — fully programmatic, no permission prompt.
 *  Returns the resulting state so the renderer toggle reflects reality. */
ipcMain.handle('app:setLoginItem', (_evt, enabled: unknown) => {
  app.setLoginItemSettings({ openAtLogin: enabled === true });
  return app.getLoginItemSettings().openAtLogin;
});

// ─── IPC: Slack integration ─────────────────────────────────────────────────
ipcMain.handle('slack:start', () => startSlackServer());
ipcMain.handle('slack:stop', () => { stopSlackServer(); return { ok: true }; });
/** Current connection state + last Request URL — lets Settings hydrate the
 *  "Connected" badge and re-show the persisted tunnel URL on reopen. */
ipcMain.handle('slack:status', () => ({ running: slackServer != null, url: lastSlackUrl }));
/** Absolute path to the bundled reply helper, for the prompt the office worker
 *  runs to post its summary back in-thread. No secret crosses this boundary. */
ipcMain.handle('slack:replyScriptPath', () => slackReplyScriptPath());
/** Renderer's immediate "queued" ack into the triggering Slack thread. The bot
 *  token stays in main — only channel/thread/text cross IPC. */
ipcMain.handle('slack:reply', (_evt, arg: unknown) => {
  const p = (arg ?? {}) as { channel?: unknown; thread_ts?: unknown; text?: unknown };
  const cfg = readConfig();
  // CLAUSE-3 (human: "stop posting into Slack by default"): this is the ONLY
  // app/voice-INITIATED proactive Slack post (the renderer's "queued" ack). It is
  // OFF unless the user opts in via Settings → Slack. The Slack-ORIGIN done-reply
  // round-trip (done-poller) and an agent's own direct /reply are NOT routed
  // through here, so they are unaffected and always stay on.
  if (!cfg.slackProactivePosting) return { ok: false, error: 'app-initiated Slack posting disabled (enable in Settings → Slack)' };
  const botToken = cfg.slackBotToken;
  if (!botToken) return { ok: false, error: 'no bot token' };
  if (typeof p.channel !== 'string' || typeof p.thread_ts !== 'string' || typeof p.text !== 'string') {
    return { ok: false, error: 'channel, thread_ts, text required' };
  }
  // CLAUSE-1 (fix-slack-integration): an app-initiated send must target an
  // EXPLICIT thread — reject a blank/whitespace channel or thread rather than
  // letting it fall through to an implicit destination (the channel root).
  if (!p.channel.trim() || !p.thread_ts.trim()) {
    return { ok: false, error: 'explicit channel + thread_ts required' };
  }
  return postSlackReply({ botToken, channel: p.channel, thread_ts: p.thread_ts, text: p.text });
});
ipcMain.handle('slack:setConfig', (_evt, patch: unknown) => {
  const p = (patch ?? {}) as {
    signingSecret?: unknown; botToken?: unknown; channelId?: unknown; port?: unknown; enabled?: unknown;
    proactivePosting?: unknown;
  };
  const next: Partial<HarnessConfig> = {};
  // Trim string fields; an emptied field clears back to undefined.
  if (typeof p.signingSecret === 'string') next.slackSigningSecret = p.signingSecret.trim() || undefined;
  if (typeof p.botToken === 'string') next.slackBotToken = p.botToken.trim() || undefined;
  if (typeof p.channelId === 'string') next.slackChannelId = p.channelId.trim() || undefined;
  if (typeof p.port === 'number' && Number.isFinite(p.port)) next.slackPort = p.port;
  if (typeof p.enabled === 'boolean') next.slackEnabled = p.enabled;
  if (typeof p.proactivePosting === 'boolean') next.slackProactivePosting = p.proactivePosting;
  writeConfig(next);
  // Reconcile the running server: disabling (or clearing the secret) stops it. We
  // deliberately do NOT auto-(re)start here — the user presses Start in Settings
  // to fetch the fresh (ephemeral) tunnel URL.
  const cfg = readConfig();
  if (!cfg.slackEnabled || !cfg.slackSigningSecret) stopSlackServer();
  return { ok: true };
});

// ─── IPC: Triggers — context (auto-compact / auto-clear) ────────────────────
ipcMain.handle('triggers:getContext', () => readConfig().contextTrigger ?? DEFAULT_CONTEXT_TRIGGER);
ipcMain.handle('triggers:setContext', (_evt, arg: unknown) => {
  const current = readConfig().contextTrigger ?? DEFAULT_CONTEXT_TRIGGER;
  const p = (arg ?? {}) as Partial<ContextTriggerConfig>;
  const next: ContextTriggerConfig = {
    compact: sanitizeContextRule(p.compact, current.compact),
    clear: sanitizeContextRule(p.clear, current.clear)
  };
  writeConfig({ contextTrigger: next });
  // The timers ARE the setting — a cadence saved but not re-armed would keep
  // firing on the old rhythm until the next boot.
  syncContextTriggers();
  return next;
});

/** Clamp one half of the context trigger. The renderer is not trusted with the
 *  arming maths: a zero/negative/NaN `everyMs` would arm a runaway timer, and an
 *  out-of-range percentage would silently disable (or permanently trip) the
 *  pressure gate. */
function sanitizeContextRule(patch: Partial<ContextRule> | undefined, current: ContextRule): ContextRule {
  const p = (patch ?? {}) as Partial<ContextRule>;
  const num = (v: unknown, fallback: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
    everyMs: num(p.everyMs, current.everyMs, 60_000, 86_400_000),
    minContextPct: num(p.minContextPct, current.minContextPct, 0, 100),
    minContextPctLargeWindow: num(p.minContextPctLargeWindow, current.minContextPctLargeWindow, 0, 100),
    message: typeof p.message === 'string' ? p.message : current.message
  };
}

// ─── IPC: Triggers — webhooks (many endpoints, one server, one tunnel) ──────
ipcMain.handle('webhooks:list', () => readConfig().webhookTriggers ?? []);
ipcMain.handle('webhooks:save', (_evt, arg: unknown) => {
  const incoming = Array.isArray(arg) ? arg : [];
  const existing = readConfig().webhookTriggers ?? [];
  const list: WebhookTrigger[] = [];
  const seen = new Set<string>();
  for (const raw of incoming) {
    const t = sanitizeWebhookTrigger(raw, existing);
    if (!t || seen.has(t.id)) continue; // an id is a URL path segment — one owner each
    seen.add(t.id);
    list.push(t);
  }
  writeConfig({ webhookTriggers: list });
  reconcileWebhookServer();
  return list;
});
ipcMain.handle('webhooks:delete', (_evt, arg: unknown) => {
  const id = typeof arg === 'string' ? arg : '';
  const list = (readConfig().webhookTriggers ?? []).filter((t) => t.id !== id);
  writeConfig({ webhookTriggers: list });
  // Revoking one endpoint must not disturb the others: the live server is
  // re-pointed, not restarted, so every remaining caller's URL keeps working.
  reconcileWebhookServer();
  return list;
});
/** Mint a strong (256-bit) secret for the operator to paste into their caller.
 *  Not persisted here — it belongs to whichever endpoint the UI saves it onto. */
ipcMain.handle('webhooks:generateSecret', () => randomBytes(32).toString('hex'));
/** Server state + the tunnel root + one public URL per configured endpoint (the
 *  UI offers a copy button per webhook, so the root alone isn't enough). */
ipcMain.handle('webhooks:status', () => ({
  running: webhookServer != null,
  url: lastWebhookUrl,
  endpoints: webhookEndpointUrls()
}));

/** Normalise one endpoint coming back from the renderer. Unknown/blank fields
 *  fall back to what is already persisted, so a UI that round-trips a partially
 *  filled row can never blank a live secret or silently widen a mode. */
function sanitizeWebhookTrigger(raw: unknown, existing: WebhookTrigger[]): WebhookTrigger | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<WebhookTrigger>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  // The id is spliced into a public URL path. Restrict it to a boring charset
  // rather than escaping later: no slashes (which would forge a nested route),
  // no encoded traversal, nothing that could make two endpoints alias.
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return null;
  const prior = existing.find((t) => t.id === id);
  const secret = typeof r.secret === 'string' && r.secret.trim() ? r.secret.trim() : prior?.secret ?? '';
  const mode = isTriggerMode(r.mode) ? r.mode : prior?.mode ?? DEFAULT_TRIGGER_MODE;
  return {
    id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : prior?.name ?? id,
    secret,
    // A secretless endpoint can never be enabled — it would be an open door.
    enabled: secret ? (typeof r.enabled === 'boolean' ? r.enabled : prior?.enabled ?? false) : false,
    mode,
    schema: typeof r.schema === 'string' && r.schema.trim() ? r.schema : prior?.schema ?? DEFAULT_WEBHOOK_SCHEMA,
    createdAt: typeof r.createdAt === 'number' && r.createdAt > 0 ? r.createdAt : prior?.createdAt ?? Date.now()
  };
}

function isTriggerMode(v: unknown): v is TriggerMode {
  return v === 'strict' || v === 'allow-all' || v === 'communication-only';
}

// ─── IPC: Triggers — organisation (persistence only; no transport yet) ──────
ipcMain.handle('org:getTrigger', () => readConfig().orgTrigger ?? DEFAULT_ORG_TRIGGER);
ipcMain.handle('org:setTrigger', (_evt, arg: unknown) => {
  const current = readConfig().orgTrigger ?? DEFAULT_ORG_TRIGGER;
  const p = (arg ?? {}) as Partial<OrgTriggerConfig>;
  // PERSIST ONLY — the peer messaging service does not exist yet, so nothing
  // reads `apiKey` beyond the settings surface that shows it. Deliberately no
  // start/stop, no network, no side effect of any kind.
  const next: OrgTriggerConfig = {
    apiKey: typeof p.apiKey === 'string' ? p.apiKey.trim() : current.apiKey,
    enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
    mode: isTriggerMode(p.mode) ? p.mode : current.mode
  };
  writeConfig({ orgTrigger: next });
  return next;
});

// ─── IPC: Triggers — history ledger + the approval gate ─────────────────────
ipcMain.handle('triggerHistory:list', () => listTriggerHistory());
ipcMain.handle('triggerHistory:clear', (_evt, arg: unknown) => {
  const source = arg === 'webhook' || arg === 'org' ? arg : undefined;
  clearTriggerHistory(source);
  pruneHeldTokens();
  notifyTriggerHistoryUpdated();
  return { ok: true };
});
/**
 * The operator's verdict on a held message.
 *
 * 'approved' RELEASES it: it takes the identical path an auto-allowed message
 * would have taken (card + god request), then the entry flips. 'rejected' just
 * flips — nothing is ever dispatched.
 *
 * Idempotent by construction: only an entry still sitting at `pending` can be
 * decided, so a double-click (or two windows deciding at once) cannot dispatch
 * the same message twice.
 */
ipcMain.handle('triggerHistory:decide', (_evt, arg: unknown) => {
  const p = (arg ?? {}) as { id?: unknown; decision?: unknown };
  const id = typeof p.id === 'string' ? p.id : '';
  const decision = p.decision === 'approved' ? 'approved' : p.decision === 'rejected' ? 'rejected' : null;
  if (!id || !decision) return null;
  const entry: TriggerHistoryEntry | undefined = listTriggerHistory().find((e) => e.id === id);
  if (!entry) return null;
  if (entry.decision !== 'pending') return entry; // already decided → no-op, not a re-dispatch

  if (decision === 'rejected') {
    const next = updateTriggerHistory(id, { decision: 'rejected' });
    notifyTriggerHistoryUpdated();
    return next;
  }

  const taskId = `webhook-${randomBytes(8).toString('hex')}`;
  const tokenHash = heldTokenHashFor(id);
  const title = entry.title ?? (entry.body.length > 80 ? `${entry.body.slice(0, 79)}…` : entry.body);
  if (!dispatchWebhookWork({ taskId, title, message: entry.body, tokenHash, origin: entry.source })) {
    // The card is what the caller polls and what god works from. Leave the entry
    // pending so the operator can approve again once the hive is writable.
    return entry;
  }
  // The hash now lives on the card, so the caller's GET resolves through the
  // normal task lookup from here on.
  if (tokenHash) { heldTokens().delete(tokenHash); persistHeldTokens(); }
  const next = updateTriggerHistory(id, { decision: 'approved', taskId });
  pruneHeldTokens();
  notifyTriggerHistoryUpdated();
  return next;
});

// ─── IPC: Generic webhook (LEGACY single-endpoint channels) ─────────────────
// Kept alive for Settings → Webhook, which still speaks the one-secret shape.
// They are now THIN SHIMS over the multi-endpoint engine: the legacy secret and
// enabled flag map onto the `legacy` WebhookTrigger the config migration created,
// so the two surfaces can never disagree about whether the endpoint is live.
ipcMain.handle('webhook:start', () => startWebhookServer());
ipcMain.handle('webhook:stop', () => { stopWebhookServer(); return { ok: true }; });
/** Current state + last public endpoint URL, for the Settings badge/URL field. */
ipcMain.handle('webhook:status', () => ({ running: webhookServer != null, url: lastWebhookUrl }));
/** Mint a strong (256-bit) secret, persist it, and return it so Settings can show
 *  it for the user to copy into their client. The previous secret is replaced. */
ipcMain.handle('webhook:generateSecret', () => {
  const secret = randomBytes(32).toString('hex');
  writeConfig({ webhookSecret: secret });
  upsertLegacyWebhookTrigger({ secret });
  return { ok: true, secret };
});
ipcMain.handle('webhook:setConfig', (_evt, patch: unknown) => {
  const p = (patch ?? {}) as { secret?: unknown; port?: unknown; enabled?: unknown };
  const next: Partial<HarnessConfig> = {};
  if (typeof p.secret === 'string') next.webhookSecret = p.secret.trim() || undefined;
  if (typeof p.port === 'number' && Number.isFinite(p.port)) next.webhookPort = p.port;
  if (typeof p.enabled === 'boolean') next.webhookEnabled = p.enabled;
  writeConfig(next);
  upsertLegacyWebhookTrigger({
    secret: typeof p.secret === 'string' ? p.secret.trim() : undefined,
    enabled: typeof p.enabled === 'boolean' ? p.enabled : undefined
  });
  // Disabling (or clearing the secret) stops the public surface immediately; the
  // reconcile also picks up the case where OTHER endpoints are still enabled, in
  // which case the server stays up minus the legacy one.
  reconcileWebhookServer();
  return { ok: true };
});

/** Mirror a legacy `webhook:setConfig` / `webhook:generateSecret` edit onto the
 *  `legacy` WebhookTrigger. Creates the row only once a secret exists — an
 *  enabled endpoint without a secret would be an open door, so a bare "enable"
 *  against a never-configured webhook is deliberately a no-op. */
function upsertLegacyWebhookTrigger(patch: { secret?: string; enabled?: boolean }): void {
  const list = readConfig().webhookTriggers ?? [];
  const prior = list.find((t) => t.id === 'legacy');
  const secret = patch.secret !== undefined ? patch.secret : prior?.secret ?? '';
  if (!secret) return;
  const row: WebhookTrigger = {
    id: 'legacy',
    name: prior?.name ?? 'Default webhook',
    secret,
    enabled: patch.enabled !== undefined ? patch.enabled : prior?.enabled ?? false,
    mode: prior?.mode ?? DEFAULT_TRIGGER_MODE,
    schema: prior?.schema ?? DEFAULT_WEBHOOK_SCHEMA,
    createdAt: prior?.createdAt ?? Date.now()
  };
  writeConfig({
    webhookTriggers: prior ? list.map((t) => (t.id === 'legacy' ? row : t)) : [...list, row]
  });
}

// ─── IPC: Free Flow (voice dictation → message queue) ────────────────────────
// Entry point B is hold-Option-to-talk, handled entirely in the renderer
// (capture-phase key listeners) — no globalShortcut here. macOS doesn't deliver
// the Fn key to Electron (electron#16714) and a faithful native Fn helper
// (CGEventTap) is deferred; hold-Option is the human-chosen v1 activation.

/** Valid on-device whisper models for Free Flow (mirrors WhisperModel). Anything
 *  else is rejected so a bad config value can't reach the whisper CLI. */
const FREEFLOW_WHISPER_MODELS: readonly WhisperModel[] = ['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3'];

/** Dedicated Free Flow local transcriber — its OWN instance (never the meeting
 *  manager's), reading the Free Flow whisper model from config. Both instances
 *  share the process-wide whisper slot inside transcribe.ts, so a meeting and a
 *  dictation can't run whisper at the same time even though they're separate
 *  objects. Lazily created; cache reset when the model/config changes on save. */
let freeflowTranscriber: Transcriber | null = null;
function getFreeflowTranscriber(): Transcriber {
  if (!freeflowTranscriber) {
    freeflowTranscriber = new Transcriber(() => {
      const m = readConfig().freeflowWhisperModel;
      return { model: (m && FREEFLOW_WHISPER_MODELS.includes(m) ? m : 'tiny.en') as WhisperModel };
    });
  }
  return freeflowTranscriber;
}

ipcMain.handle('freeflow:setConfig', (_evt, patch: unknown) => {
  const p = (patch ?? {}) as { enabled?: unknown; apiKey?: unknown; model?: unknown; provider?: unknown; whisperModel?: unknown };
  const next: Partial<HarnessConfig> = {};
  if (typeof p.enabled === 'boolean') next.freeflowEnabled = p.enabled;
  // Trim string fields; an emptied key clears back to undefined.
  if (typeof p.apiKey === 'string') next.groqApiKey = p.apiKey.trim() || undefined;
  if (typeof p.model === 'string') next.freeflowModel = p.model.trim() || DEFAULT_GROQ_MODEL;
  if (p.provider === 'groq' || p.provider === 'local') next.freeflowProvider = p.provider;
  if (typeof p.whisperModel === 'string' && FREEFLOW_WHISPER_MODELS.includes(p.whisperModel as WhisperModel)) {
    next.freeflowWhisperModel = p.whisperModel as HarnessConfig['freeflowWhisperModel'];
  }
  writeConfig(next);
  // The model may have changed; drop the transcriber's cached bin resolution so a
  // freshly-installed whisper/ffmpeg is re-detected without an app restart.
  try { freeflowTranscriber?.resetCache(); } catch { /* best-effort */ }
  return { ok: true };
});

/** Report Free Flow readiness for the renderer's mic-button/hold-Option gates:
 *  the active provider, and whether it can actually transcribe right now (a Groq
 *  key is present for 'groq', or local whisper+ffmpeg are on PATH for 'local').
 *
 *  IMPORTANT (perf): resolving the local whisper/ffmpeg CLIs runs a login-shell
 *  `which`/`where` (a synchronous spawn with a 3s timeout each) whose result is
 *  cached. We therefore only probe locally when we actually need to:
 *    - provider === 'local' (the answer depends on it), OR
 *    - the caller explicitly asks (`probeLocal: true` — the Settings picker),
 *      which also FORCES a re-resolution so a whisper/ffmpeg installed after
 *      first launch is picked up without an app restart.
 *  For a default Groq user this makes startup status a pure key-presence read —
 *  no shell spawn, no multi-second stall. */
ipcMain.handle('freeflow:status', (_evt, arg?: unknown) => {
  const cfg = readConfig();
  const provider: 'groq' | 'local' = cfg.freeflowProvider === 'local' ? 'local' : 'groq';
  // An EXPLICIT probe (Settings toggled/opened) forces a fresh binary resolution so
  // a just-installed whisper CLI is seen. The IMPLICIT provider==='local' path (now
  // the default, hit on every startup status read) must NOT force a re-resolve —
  // otherwise startup runs two login-shell spawnSync lookups (up to 3s each) on the
  // main thread on EVERY read. The Transcriber caches its bin lookups, so the very
  // first local probe resolves once and every later read is a cached, cheap answer.
  const explicitProbe = (arg as { probeLocal?: boolean } | undefined)?.probeLocal === true;
  const probeLocal = provider === 'local' || explicitProbe;

  let localAvailable = false;
  let localModel = cfg.freeflowWhisperModel ?? 'tiny.en';
  if (probeLocal) {
    const tr = getFreeflowTranscriber();
    if (explicitProbe) tr.resetCache(); // only Settings pays for a fresh re-resolve
    const st = tr.status();
    localAvailable = st.available;
    localModel = st.model;
  }

  const available = provider === 'local' ? localAvailable : !!cfg.groqApiKey;
  return {
    enabled: !!cfg.freeflowEnabled,
    provider,
    available,
    hasGroqKey: !!cfg.groqApiKey,
    localAvailable,
    localModel
  };
});

/** Transcribe one captured audio clip. Gated on the flag; for the 'groq' provider
 *  a key must be present (so a keyless/disabled feature can NEVER reach the
 *  network), for 'local' whisper+ffmpeg must be on PATH. The Groq key stays in
 *  main; for local, the audio never leaves the machine — only the audio bytes
 *  cross IPC inbound and the transcript outbound either way. */
ipcMain.handle('freeflow:transcribe', async (_evt, arg: unknown) => {
  const cfg = readConfig();
  if (!cfg.freeflowEnabled) return { ok: false, error: 'Free Flow is disabled' };
  const a = (arg ?? {}) as { audio?: unknown; mimeType?: unknown; filename?: unknown; language?: unknown };
  if (!(a.audio instanceof ArrayBuffer) && !(a.audio instanceof Uint8Array)) {
    return { ok: false, error: 'no audio' };
  }
  const provider: 'groq' | 'local' = cfg.freeflowProvider === 'local' ? 'local' : 'groq';

  if (provider === 'local') {
    const bytes = a.audio instanceof ArrayBuffer ? new Uint8Array(a.audio) : a.audio;
    const out = await getFreeflowTranscriber().transcribeClip(
      bytes,
      typeof a.mimeType === 'string' ? a.mimeType : undefined
    );
    if (out.ok) analytics.trackFeature('voice_dictation');
    return out;
  }

  // provider === 'groq'
  if (!cfg.groqApiKey) return { ok: false, error: 'no Groq API key set' };
  const out = await transcribeWithGroq({
    apiKey: cfg.groqApiKey,
    audio: a.audio,
    mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
    filename: typeof a.filename === 'string' ? a.filename : undefined,
    model: cfg.freeflowModel || DEFAULT_GROQ_MODEL,
    language: typeof a.language === 'string' && a.language ? a.language : undefined
  });
  if (out.ok) analytics.trackFeature('voice_dictation');
  return out;
});

// ─── IPC: Realtime Michael (voice orchestrator — ephemeral token mint, rt-1) ──
// MAIN owns the BYOK OpenAI key (encrypted broker, apikey:openai) and mints a
// short-lived EPHEMERAL client secret; the real key never crosses IPC. All wiring
// lives in ./realtime so this stays a single registration line.
registerRealtimeIpc();

// ─── IPC: Realtime Michael voice ACTIONS (rt-5, Phase 2) ─────────────────────
// Thin adapters over the SAME main fns the god PTY already uses. ALL of the safety
// spine — soft-vs-destructive tiering, the two-step verbal echo-back confirm, the
// distinct-token rule, the hard allowlist (kill-god / mass-ops forbidden), and the
// michael-voice attribution — lives in ./realtimeActions. This site only injects
// the existing functions; it adds NO new orchestration logic.
// ─── IPC: Realtime Michael completion watcher (rt-12, Phase 2) ───────────────
// Jim's net-new engine (realtimeCompletionWatcher.ts) detects a voice-dispatched
// task finishing (card→done OR a done-reply in michael-voice's inbox) and EMITS it;
// I own the seam — inject the hive read deps, push completions to the live session
// (so Michael speaks them unprompted), and bridge waitFor / queue-drain over IPC.
const completionWatcher = initCompletionWatcher({
  readTasks: () => { const t = hive.tasks() as { tasks?: TaskCard[] }; return Array.isArray(t?.tasks) ? t.tasks : []; },
  // Close the pre-stamp window for the voice notifier: a gated project's bare `done`
  // (verifyCommand or reviewers) is PENDING until the gate controller stamps a review.
  isProjectGated: (projectId) => isGatedTask({ projectId }),
  // Voice dispatches go out as from:michael-voice, so assignee done-replies land here.
  readInbox: () => {
    // Voice dispatches go out from:michael-voice, so done-replies normally land in its
    // inbox — but an assignee may address god out of habit. Merge both inboxes (de-dupe
    // by id) so a god-addressed completion isn't missed; the detector filters by sender.
    try {
      const mv = hive.inbox('michael-voice') as unknown as InboxMessage[];
      const godId = hive.registry().godId;
      const god = godId ? (hive.inbox(godId) as unknown as InboxMessage[]) : [];
      const seen = new Set<string>();
      return [...mv, ...god].filter((m) => !!m?.id && !seen.has(m.id) && seen.add(m.id) !== undefined);
    } catch {
      return [];
    }
  },
  onNotify: (evt) => { try { if (Notification.isSupported()) new Notification({ title: 'Michael', body: evt.summary }).show(); } catch { /* best-effort */ } }
});

registerRealtimeActionIpc({
  hiveEnabled: () => hive.enabled(),
  hiveSend: (partial, from) => hive.send(partial, from),
  hiveTasks: () => hive.tasks(),
  hiveInsertTask: (card) => hive.insertTask(card),
  hivePatchTask: (id, patch, opts) => hive.patchTask(id, patch, opts),
  hiveMoveTask: (id, status, opts) => hive.moveTask(id, status, opts),
  hiveDeleteTask: (id, opts) => hive.deleteTask(id, opts),
  hiveRegistry: () => hive.registry(),
  hiveLog: (event) => hive.appendLog(event),
  controlPause: (id, on) => control.pause(id, on),
  controlSteer: (id, text) => control.steer(id, text),
  controlHalt: (id) => control.halt(id),
  controlSnapshot: (id) => control.snapshot(id),
  killAgent: (id) => {
    const r = ptyManager.kill(id);
    teardownPty(id);
    // A voice (MAIN-initiated) kill: the renderer never removed the card itself
    // (unlike a UI kill), so tell the floor to archive it. Mirrors hive:agentSpawned.
    try { liveWebContents()?.send('hive:agentArchived', { id }); } catch { /* window torn down */ }
    return r;
  },
  spawnAgent: async (opts) => {
    const o = opts as AgentSpawnOptions;
    const res = await spawnAgentCore(o, null);
    // The renderer roster is only mutated by renderer-initiated hires (AddAgentModal),
    // so a MAIN-initiated spawn is invisible on the floor until we broadcast it. The
    // renderer (useHive) builds the Agent card from this descriptor; addAgent is
    // idempotent so a renderer-initiated hire is never double-carded.
    if (res.ok) {
      try {
        liveWebContents()?.send('hive:agentSpawned', {
          id: o.id,
          name: o.hive?.name ?? o.id,
          provider: o.provider ?? o.hive?.provider ?? 'claude',
          cwd: res.worktreePath ?? o.cwd,
          command: o.command,
          role: o.hive?.role,
          worktreePath: res.worktreePath
        });
      } catch { /* window torn down */ }
    }
    return res;
  },
  listMissions: () => readConfig().missions ?? [],
  // The spec carries lastFiredAt through from listMissions(), so a wholesale write
  // preserves the scheduler's stamps; edit_schedule is deliberate + rare.
  saveMissions: (missions) => { writeConfig({ missions }); },
  // rt-12: register each voice dispatch so the watcher can detect its completion.
  trackDispatch: (d) => { try { completionWatcher.track({ ...d, kind: 'dispatch' }); } catch { /* watcher unavailable */ } },
  // ── v0.3.4 full-control extensions ──
  controlResume: (id) => control.resume(id),
  controlAutoDelivery: (id, paused) => control.pauseAutoDelivery(id, paused),
  controlGateTool: (id, toolName, on) => control.gateTool(id, toolName, on),
  setArchived: (id, archived) => {
    if (!hive.enabled()) return { ok: false, error: 'hive disabled' };
    hive.setArchived(id, archived);
    try { liveWebContents()?.send(archived ? 'hive:agentArchived' : 'hive:agentSpawned', { id }); } catch { /* window gone */ }
    return { ok: true };
  },
  // clear_context: hand the text to the renderer's queue so delivery rides every
  // existing gate (idle-only, boot grace, draft/picker safety).
  enqueueToAgent: (id, text) => {
    try { liveWebContents()?.send('realtime:enqueue', { agentId: id, text }); } catch { /* window gone */ }
  },
  getConfigValue: (key) => (readConfig() as unknown as Record<string, unknown>)[key],
  patchConfig: (patch) => { writeConfig(patch as Partial<HarnessConfig>); }
});

// rt-12 seam: push detected completions to the live floor; bridge live-flag, queue
// drain (closed-session warm-start), and wait_for over IPC. Then start polling.
completionWatcher.onCompletion((evt) => { try { liveWebContents()?.send('realtime:completion', evt); } catch { /* window gone */ } });
// v0.3.4: the floor delta watcher shares the session-live flag — while a voice
// session is open it pushes coalesced floor updates the renderer injects as
// silent conversation items (snapshot-at-connect + append-only deltas).
const floorWatcher = new RealtimeFloorWatcher({
  enabled: () => hive.enabled(),
  registry: () => hive.registry(),
  tasks: () => hive.tasks(),
  ptys: () => ptyManager.list().map((p) => ({ id: p.id, lastOutputAt: p.lastOutputAt })),
  push: (text) => { try { liveWebContents()?.send('realtime:floorDelta', { text }); } catch { /* window gone */ } }
});
floorWatcher.start();
ipcMain.handle('realtime:setSessionLive', (_e, live: unknown) => {
  completionWatcher.setSessionLive(live === true);
  floorWatcher.setSessionLive(live === true);
  return { ok: true };
});
// v0.3.4: app self-knowledge for the voice get_app_info tool — version + the
// newest CHANGELOG sections. Read-only; ships CHANGELOG.md with the app.
ipcMain.handle('app:info', () => {
  let changelog = '';
  for (const p of [join(app.getAppPath(), 'CHANGELOG.md'), join(process.cwd(), 'CHANGELOG.md')]) {
    try { changelog = readFileSync(p, 'utf8'); if (changelog) break; } catch { /* try next */ }
  }
  const top = changelog
    ? changelog.split(/\n## /).slice(1, 3).map((s) => `## ${s}`).join('\n').slice(0, 8000)
    : '';
  return { version: app.getVersion(), changelog: top };
});
ipcMain.handle('realtime:drainCompletions', () => completionWatcher.drainQueuedCompletions());
ipcMain.handle('realtime:waitFor', (_e, taskId: unknown, timeoutMs: unknown) =>
  typeof taskId === 'string'
    ? completionWatcher.waitFor(taskId, typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 120_000)
    : Promise.resolve({ timedOut: true as const, taskId: '' }));
completionWatcher.start();

// ─── god-triggered ephemeral Slack workers ──────────────────────────────────
// god drops a spawn-request JSON into HIVE_ROOT/spawn-requests/; MAIN polls that
// queue (same cadence + atomic-rename archival as the hive router — reliability
// over latency, no fs.watch/dedup needed), spins up a FRESH ISOLATED worker via
// the shared spawnAgentCore, dispatches the objective through the standard inbox
// path, then watches each worker for a terminal `act:"done"` (success → release)
// or excessive idleness (reap). All teardown flows through teardownPty's
// safety-gate, so a worker's worktree is never auto-removed while it holds
// unintegrated work. Every terminal failure informs god WITH the Slack coords so
// god closes the Slack loop; the success path is the worker replying in-thread.

/** A spawn-request god drops into HIVE_ROOT/spawn-requests/<id>.json. god authors
 *  these directly; `objective` and `cwd` are the only required fields. */
interface SpawnRequest {
  id?: string;
  objective?: string;
  command?: string;                                   // engine CLI; default = config.defaultCommand
  provider?: AgentProvider;                           // optional explicit provider
  model?: string;                                     // optional --model override (Claude)
  cwd?: string;                                        // repo the worker (and its worktree) runs in
  name?: string;                                       // display name
  slack?: { channel: string; thread_ts: string };     // reply target + where failures surface
  isolate?: boolean;                                   // default true (fresh worktree)
  tokenCap?: number;                                   // optional per-worker token cap (advisory P1)
}

/** Polling cadence — matches the hive router. */
const WORKER_TICK_MS = 1500;
let workerWatchTimer: ReturnType<typeof setInterval> | null = null;
/** Re-entrancy guard so a slow tick (await spawn / git checks) never overlaps. */
let workerTickRunning = false;

/** HIVE_ROOT/spawn-requests — the queue dir god drops requests into. */
function spawnRequestsDir(): string | null {
  const root = hive.root();
  return root ? join(root, 'spawn-requests') : null;
}

/** Move a processed request out of the queue so it's never reprocessed. */
function archiveRequest(filePath: string, sub: '.done' | '.failed'): void {
  const queue = spawnRequestsDir();
  try {
    if (!queue) throw new Error('no hive root');
    const dir = join(queue, sub);
    mkdirSync(dir, { recursive: true });
    renameSync(filePath, join(dir, basename(filePath)));
  } catch (e) {
    // Last resort: delete it so a poison file can't loop forever.
    try { unlinkSync(filePath); } catch { /* noop */ }
    console.error('[worker] archiveRequest failed:', e);
  }
}

/** Did this worker post a terminal `act:"done"` yet? Scans its own outbox AND
 *  outbox/.sent (the router archives delivered mail there ~every 1.5s), so the
 *  signal is caught whether or not it's been routed out yet.
 *
 *  Stale-done guard: agent dirs persist after teardown, so REUSING a reqId would
 *  leave a PRIOR worker's `done` sitting in this same dir. Without a guard that
 *  stale signal would release the new worker on its very first tick — before it
 *  does anything or replies — causing a silent Slack hang. So we only count a
 *  `done` authored AFTER this worker spawned: by its `created_at` (the message's
 *  own timestamp), falling back to the file's mtime when `created_at` is missing
 *  or unparseable. When neither yields a usable timestamp we DON'T count it
 *  (fail toward keeping the worker alive — the idle reaper is the backstop). */
function workerSignaledDone(workerId: string, spawnedAt: number): boolean {
  const root = hive.root();
  if (!root) return false;
  const base = join(root, 'agents', workerId, 'outbox');
  for (const dir of [base, join(base, '.sent')]) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const fp = join(dir, f);
      try {
        const msg = JSON.parse(readFileSync(fp, 'utf8')) as { act?: string; created_at?: string };
        if (msg.act !== 'done') continue;
        let ts = Date.parse(msg.created_at ?? '');
        if (!Number.isFinite(ts)) {
          try { ts = statSync(fp).mtimeMs; } catch { ts = NaN; }
        }
        if (Number.isFinite(ts) && ts > spawnedAt) return true;
      } catch { /* skip unreadable/partial */ }
    }
  }
  return false;
}

/** Spin up one ephemeral worker from a spawn-request. Terminal failures (bad
 *  request, missing CLI, spawn error) archive to .failed and inform god WITH the
 *  Slack coords so god can post a 'couldn't start' reply. On success the worker is
 *  registered (for done-scan / reaping / safe teardown) and dispatched its
 *  objective via the standard inbox path. */
async function processSpawnRequest(filePath: string): Promise<void> {
  let raw: SpawnRequest;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8')) as SpawnRequest;
  } catch (e) {
    console.error('[worker] unparseable spawn-request:', filePath, e);
    informGod('[worker spawn rejected] unparseable request', `Could not parse spawn-request ${basename(filePath)} — ${String(e)}`);
    archiveRequest(filePath, '.failed');
    return;
  }
  const slack = raw.slack && typeof raw.slack.channel === 'string' && typeof raw.slack.thread_ts === 'string'
    ? { channel: raw.slack.channel, thread_ts: raw.slack.thread_ts } : undefined;
  const fail = (reason: string): void => {
    informGod(`[worker spawn rejected] ${reason}`, `Spawn-request ${basename(filePath)} rejected: ${reason}.`, slack);
    archiveRequest(filePath, '.failed');
  };

  const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
  if (!objective) { fail('missing "objective"'); return; }

  const reqId = (typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : basename(filePath).replace(/\.json$/i, ''))
    .replace(/[^A-Za-z0-9._-]/g, '-');
  const workerId = `worker-${reqId}`;
  if (liveWorkers.has(workerId)) { fail(`worker "${workerId}" already running`); return; }

  // Worker request files are hand/LLM-authored, so `~/…` shows up here too — expand
  // before the existence check (Node reads `~` literally).
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? expandTilde(raw.cwd) : '';
  if (!cwd || !existsSync(cwd)) { fail(`"cwd" missing or not found (${cwd || 'unset'})`); return; }

  const command = typeof raw.command === 'string' && raw.command.trim() ? raw.command.trim() : (readConfig().defaultCommand ?? 'claude');
  const bin = command.split(/\s+/)[0] || command;
  // Missing-CLI → FAIL FAST. A headless worker has no human to watch an installer,
  // so we never run the cc49e1e install banner here — we reject and tell god.
  if (!ptyManager.isCommandAvailable(bin)) { fail(`engine CLI "${bin}" is not installed`); return; }

  const isolate = raw.isolate !== false; // default true
  // Base branch the worktree will be cut from (for the ahead-of-base safety check).
  let baseBranch = 'main';
  try { const br = await getBranch(cwd); if ('current' in br && br.current) baseBranch = br.current; } catch { /* keep default */ }

  const meta: AgentMeta = {
    id: workerId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Worker ${reqId.slice(0, 12)}`,
    provider: raw.provider,
    role: 'worker',
    cwd
  };
  // Phase 2: grant this worker a broker capability over the currently-enabled
  // integrations and inject the broker URL + a per-worker capability TOKEN (a handle,
  // never a secret) into its env, so it can reach registered REST integrations through
  // the loopback secret broker without ever seeing a credential. Only when the broker
  // is up; the grant is revoked in teardownPty (and below if the spawn fails).
  const brokerEnv: Record<string, string> = {};
  if (integrationBroker.running()) {
    const token = integrationBroker.grant(workerId, integrations.enabledIds());
    brokerEnv.MD_BROKER_URL = integrationBroker.url();
    brokerEnv.MD_BROKER_TOKEN = token;
  }
  const spawnOpts: AgentSpawnOptions = {
    id: workerId, cwd, command, cols: 120, rows: 32,
    args: raw.model ? ['--model', raw.model] : [],
    hive: meta, isolate, provider: raw.provider, env: brokerEnv
  };

  let res: { ok: boolean; error?: string };
  try {
    // Output routes to the primary window (no renderer evt here). Workers are
    // headless-by-design — they reply to Slack + report to god, not a watching human.
    res = await spawnAgentCore(spawnOpts, liveWebContents());
  } catch (e) {
    res = { ok: false, error: String(e) };
  }
  if (!res.ok) { integrationBroker.revoke(workerId); fail(`spawn failed — ${res.error ?? 'unknown error'}`); return; }

  // Register for done-scan / idle-reap / token-cap / safe teardown (pty id == workerId).
  // tokenCap is optional plumbing (default unlimited) — only a positive finite cap is kept.
  const tokenCap = typeof raw.tokenCap === 'number' && Number.isFinite(raw.tokenCap) && raw.tokenCap > 0
    ? raw.tokenCap : undefined;
  liveWorkers.set(workerId, { workerId, reqId, name: meta.name, slack, baseBranch, spawnedAt: Date.now(), tokenCap });

  // Dispatch the objective via the standard inbox path (zero new transport),
  // reusing the autonomous-request preamble so the worker gets the exact Slack
  // reply command + autonomy policy. `from: god` so the worker treats it as a god
  // dispatch per its protocol.
  try {
    const prefix = slack
      ? buildAutonomousRequestProtocol(slack.channel, slack.thread_ts, slackReplyScriptPath())
      : '[AUTONOMOUS WORKER TASK — no interactive human is watching. Work autonomously; do not ask interactive questions.] The task starts now: ';
    const suffix = `\n\n[CAPABILITIES] Before you start, consult your capability catalog — run the \`/capabilities\` skill (or read \`$AGENT_DIR/.claude/skills/capabilities/SKILL.md\`). It lists your temporal date-range skills (\`/today\`, \`/last30Days\`, \`/lastQuarter\`, …) and the integrations available to you (reached via the loopback broker) and how to call each. For any time-scoped work, resolve the dates with those skills instead of computing them by hand.\n\n[WORKER COMPLETION] When finished, signal done by sending ONE outbox message to god with "act":"done" and a short result summary — that releases this ephemeral worker (terminal closed; your branch is handed to god). Do NOT push to any remote; god is the sole integrator.`;
    hive.send({ to: workerId, conversation: `worker-${reqId}`, act: 'request', subject: meta.name, body: `${prefix}${objective}${suffix}` }, 'god');
  } catch (e) {
    console.error('[worker] dispatch send failed:', e);
  }

  console.log(`[worker] spawned ${workerId} (cwd=${cwd}, base=${baseBranch}${slack ? ', slack' : ''})`);
  archiveRequest(filePath, '.done');
}

/** Total tokens (input+output+cache) a worker has burned so far, from the usage
 *  provider — 0 when unknown. Mirrors the breaker's `tokensOf`. Used only by the
 *  (default-off) per-worker token cap. */
function workerTokensUsed(workerId: string): number {
  const s = usageProvider.getAgentUsage(workerId);
  return s ? s.input + s.output + s.cacheRead + s.cacheCreation : 0;
}

/** Throttle for the GC sweep — git checks are cheap but pointless every 1.5s tick. */
const GC_SWEEP_MS = 60_000;
let lastGcSweepAt = 0;
let gcSweepRunning = false;

/** Reclaim preserved worker worktrees (+ their scratch dirs) whose work is now
 *  integrated, or whose worktree was already removed by hand. Fail-safe: a worktree
 *  is removed ONLY when `worktreeIsGcSafe` proves it clean AND integrated; any doubt
 *  KEEPS it (never discards un-integrated work — god is the sole integrator). Runs
 *  inside the worker tick, throttled to GC_SWEEP_MS, and is a no-op when nothing is
 *  preserved (the common case → zero cost). */
async function gcPreservedWorktrees(): Promise<void> {
  if (gcSweepRunning || preservedWorktrees.size === 0) return;
  gcSweepRunning = true;
  try {
    for (const [key, e] of [...preservedWorktrees]) {
      // A worker id that is live again (reqId reuse) → never GC its worktree or
      // scratch out from under the new run; leave the stale entry for a later sweep.
      if (liveWorkers.has(e.workerId)) continue;
      // (a) Worktree already gone (removed at clean teardown, or god removed it by
      //     hand per the preserve note) → just reclaim the scratch dir + drop tracking.
      if (!existsSync(e.wtPath)) {
        removeWorkerScratch(e.workerId);
        preservedWorktrees.delete(key);
        console.log(`[worker gc] ${e.workerId}: worktree already gone — reclaimed scratch`);
        continue;
      }
      // (b) Still on disk → reclaim ONLY when provably integrated + clean.
      let safe: { gc: boolean; detail: string };
      try { safe = await worktreeIsGcSafe(e.wtPath, e.baseBranch); }
      catch (err) { console.error('[worker gc] gc-safe check threw (keeping):', err); continue; }
      if (!safe.gc) continue; // keep — fail-safe
      const r = await removeWorktree(e.origCwd, e.wtPath);
      if (!r.ok) { console.error(`[worker gc] removeWorktree failed (keeping ${e.workerId}):`, r.error); continue; }
      removeWorkerScratch(e.workerId);
      preservedWorktrees.delete(key);
      console.log(`[worker gc] reclaimed ${e.workerId} (${safe.detail})`);
      informGod(
        `[worker worktree reclaimed] ${e.workerId}`,
        `The preserved worktree for ${e.workerId} is now integrated (${safe.detail}), so it and its scratch dir were garbage-collected.\nWorktree: ${e.wtPath}`,
        e.slack
      );
    }
  } finally {
    gcSweepRunning = false;
  }
}

/** One controller tick: (1) finish/reap live workers (frees slots), then (2) pull
 *  new requests up to the concurrency cap. Order matters so a freed slot is reused
 *  the same tick. */
async function ephemeralWorkerTick(): Promise<void> {
  if (workerTickRunning) return;
  workerTickRunning = true;
  try {
    const cfg = readConfig();
    const maxWorkers = Math.max(1, cfg.maxConcurrentWorkers ?? 4);
    const idleTimeoutMs = Math.max(1, cfg.workerIdleTimeoutMinutes ?? 20) * 60_000;
    // Per-worker token cap. 0 = UNLIMITED (the default — wired but never throttles
    // unless a positive cap is set per-request or via defaultWorkerTokenCap).
    const defaultTokenCap = typeof cfg.defaultWorkerTokenCap === 'number' && cfg.defaultWorkerTokenCap > 0
      ? cfg.defaultWorkerTokenCap : 0;

    // (1) Finish or reap. ptyManager.kill → teardownPty → gated worktree + archive
    //     + liveWorkers.delete. `releasing` guards the gap before onExit fires.
    for (const [workerId, rec] of [...liveWorkers]) {
      if (rec.releasing) continue;
      if (workerSignaledDone(workerId, rec.spawnedAt)) {
        // Success: the worker already replied in-thread; just release it.
        rec.releasing = true;
        console.log(`[worker] ${workerId} signaled done — releasing`);
        ptyManager.kill(workerId);
        continue;
      }
      // Token-cap reap (default-off plumbing). An effective cap > 0 → reap when the
      // worker's cumulative token use exceeds it; its committed work is preserved.
      const tokenCap = (rec.tokenCap && rec.tokenCap > 0) ? rec.tokenCap : defaultTokenCap;
      if (tokenCap > 0) {
        const used = workerTokensUsed(workerId);
        if (used > tokenCap) {
          rec.releasing = true;
          console.warn(`[worker] reaping ${workerId} — token cap (${used.toLocaleString()} > ${tokenCap.toLocaleString()})`);
          informGod(
            `[worker reaped — token cap] ${workerId}`,
            `Worker ${workerId} used ${used.toLocaleString()} tokens (> its cap of ${tokenCap.toLocaleString()}) and was reaped. Any committed work on its branch is preserved for you.`,
            rec.slack
          );
          ptyManager.kill(workerId);
          continue;
        }
      }
      const idleMs = ptyManager.idleFor(workerId);
      if (idleMs === undefined) continue; // PTY already gone; teardownPty cleans up
      if (idleMs > idleTimeoutMs) {
        rec.releasing = true;
        console.warn(`[worker] reaping idle ${workerId} (${Math.round(idleMs / 60000)}min idle)`);
        informGod(
          `[worker reaped — idle] ${workerId}`,
          `Worker ${workerId} produced no output for ${Math.round(idleMs / 60000)} min (> the ${Math.round(idleTimeoutMs / 60000)} min cap) and never signaled done, so it was reaped. Any committed work on its branch is preserved for you.`,
          rec.slack
        );
        ptyManager.kill(workerId);
      }
    }

    // (2) Process new requests, honoring the concurrency cap (backpressure: leave
    //     the rest in the queue for a later tick).
    const dir = spawnRequestsDir();
    if (dir && existsSync(dir)) {
      let files: string[] = [];
      try { files = readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { /* dir vanished */ }
      for (const f of files) {
        if (liveWorkers.size >= maxWorkers) break;
        await processSpawnRequest(join(dir, f));
      }
    }

    // (3) GC preserved worktrees whose work has since integrated. Throttled to
    //     GC_SWEEP_MS and a no-op when nothing is preserved (the common case).
    const now = Date.now();
    if (preservedWorktrees.size > 0 && now - lastGcSweepAt >= GC_SWEEP_MS) {
      lastGcSweepAt = now;
      await gcPreservedWorktrees();
    }
  } catch (e) {
    console.error('[worker] tick error:', e);
  } finally {
    workerTickRunning = false;
  }
}

function startEphemeralWorkerWatcher(): void {
  if (workerWatchTimer || !hive.enabled()) return;
  const dir = spawnRequestsDir();
  if (dir) { try { mkdirSync(dir, { recursive: true }); } catch { /* noop */ } }
  workerWatchTimer = setInterval(() => { void ephemeralWorkerTick(); }, WORKER_TICK_MS);
}

function stopEphemeralWorkerWatcher(): void {
  if (workerWatchTimer) { clearInterval(workerWatchTimer); workerWatchTimer = null; }
}

/** Snapshot of one live ephemeral worker for the renderer Workers tab. */
interface WorkerSnapshot {
  workerId: string;
  reqId: string;
  name: string;
  baseBranch: string;
  spawnedAt: number;
  ageMs: number;
  idleMs: number | null;        // null = PTY already gone
  tokensUsed: number;
  tokenCap: number | null;      // effective cap (per-request or config default); null = unlimited
  hasSlack: boolean;
  releasing: boolean;
  status: 'releasing' | 'working';
}
/** Snapshot of a preserved-but-not-yet-GC'd worktree for the tab. */
interface PreservedSnapshot {
  workerId: string;
  wtPath: string;
  baseBranch: string;
  preservedAt: number;
}

/** List live ephemeral workers (+ preserved worktrees awaiting GC) for the tab. */
ipcMain.handle('workers:list', (): { live: WorkerSnapshot[]; preserved: PreservedSnapshot[]; maxWorkers: number } => {
  const cfg = readConfig();
  const defaultCap = typeof cfg.defaultWorkerTokenCap === 'number' && cfg.defaultWorkerTokenCap > 0
    ? cfg.defaultWorkerTokenCap : 0;
  const now = Date.now();
  const live: WorkerSnapshot[] = [...liveWorkers.values()].map((rec) => {
    const idle = ptyManager.idleFor(rec.workerId);
    const effCap = (rec.tokenCap && rec.tokenCap > 0) ? rec.tokenCap : (defaultCap > 0 ? defaultCap : 0);
    return {
      workerId: rec.workerId,
      reqId: rec.reqId,
      name: rec.name ?? rec.workerId,
      baseBranch: rec.baseBranch,
      spawnedAt: rec.spawnedAt,
      ageMs: Math.max(0, now - rec.spawnedAt),
      idleMs: idle === undefined ? null : idle,
      tokensUsed: workerTokensUsed(rec.workerId),
      tokenCap: effCap > 0 ? effCap : null,
      hasSlack: !!rec.slack,
      releasing: !!rec.releasing,
      status: rec.releasing ? 'releasing' : 'working'
    };
  });
  const preserved: PreservedSnapshot[] = [...preservedWorktrees.values()].map((e) => ({
    workerId: e.workerId, wtPath: e.wtPath, baseBranch: e.baseBranch, preservedAt: e.preservedAt
  }));
  return { live, preserved, maxWorkers: Math.max(1, cfg.maxConcurrentWorkers ?? 4) };
});

/** Manually stop a live ephemeral worker. Mirrors the done-release path: mark
 *  releasing, then kill → teardownPty runs the SAFETY-GATED worktree teardown
 *  (committed work is preserved, never force-discarded). Idempotent. */
ipcMain.handle('workers:stop', (_evt, workerId: string): { ok: boolean; error?: string } => {
  if (typeof workerId !== 'string' || !workerId) return { ok: false, error: 'invalid worker id' };
  const rec = liveWorkers.get(workerId);
  if (!rec) return { ok: false, error: 'no such live worker' };
  if (rec.releasing) return { ok: true }; // already stopping
  rec.releasing = true;
  console.log(`[worker] manual stop requested for ${workerId}`);
  try { ptyManager.kill(workerId); } catch (e) { return { ok: false, error: String(e) }; }
  return { ok: true };
});

/** Start every hive-bound background service against the current harnessHome.
 *  Called on boot, and again to recover in place if a folder-change copy fails
 *  (config:changeHome tears these down before copying). No-op without a home. */
function bootstrapHiveServices(): void {
  if (!hive.enabled()) return;
  hive.ensureHive();
  control.replaceAutoDeliveryPauses(readConfig().autoDeliveryPausedAgents ?? []);
  archiveOrphanedAgents(); // #57/#58: archive stale archived:false entries with no live PTY
  hive.startRouter();
  startEphemeralWorkerWatcher(); // poll HIVE_ROOT/spawn-requests → ephemeral workers
  // Phase 2: the loopback secret broker. Bind it BEFORE workers spawn so each spawn can
  // be granted a capability token + the broker URL in its env. Loopback-only, idempotent.
  void integrationBroker.start().then((r) => {
    if (r.ok) console.log('[broker] integration broker listening on', integrationBroker.url());
    else console.error('[broker] failed to start:', r.error);
  });
  // The git broker — the ONLY path an isolated agent uses to touch GitHub (it has
  // no creds). Runs real git/gh with the USER's creds (authEnv preserves the
  // main process's real environment, which carries the user's gh/git auth) in a
  // dedicated cwd. Bound before workers spawn so each isolated spawn can be
  // granted a capability token + MD_GIT_BROKER_* env.
  if (!gitBroker) {
    gitBroker = new GitBroker({
      contexts: gitContexts,
      resolveExe: (tool) => ptyManager.commandPath(tool),
      authEnv: buildGitBrokerAuthEnv,
      getProject: resolveBrokerProject,
      brokerWorkDir: ensureGitBrokerWorkDir,
      audit: appendGitBrokerAudit
    });
  }
  void gitBroker.start().then((r) => {
    if (r.ok) {
      console.log('[gitBroker] listening on', gitBroker?.url());
      // Confirm the main process actually has gh auth (never logs the token).
      void runGhAuthStatus();
    } else {
      console.error('[gitBroker] failed to start:', r.error);
    }
  });
  // The TASK broker — the ONLY path the GOD agent uses to mutate the task ledger
  // (tasks.json is broker-owned; a direct file edit is denied at the hook boundary).
  // Every op routes to main's transactional, rev-checked HiveManager primitives.
  // Bound before the god spawns so its session can be granted a token + MD_TASK_* env.
  if (!taskBroker) {
    taskBroker = new TaskBroker({
      isAuthorizedGodSession,
      createTask: (input) => hive.createGodTask(input),
      moveTask: (id, status, opts) => hive.moveTask(id, status, opts),
      patchTask: (id, patch, opts) => hive.patchTask(id, patch, opts),
      deleteTask: (id, opts) => hive.deleteTask(id, opts),
      askHumanQuestion: (id, q, opts) => hive.askHumanQuestion(id, q, opts),
      getTask: (id) => hive.getTaskStrict(id),
      listTasks: () => hive.listTasksStrict(),
      audit: appendTaskBrokerAudit
    });
  }
  void taskBroker.start().then((r) => {
    if (r.ok) console.log('[taskBroker] listening on', taskBroker?.url());
    else console.error('[taskBroker] failed to start:', r.error);
  });
  // The MAIL broker — lets office agents SEARCH the user's connected Gmail/Outlook
  // (read-only, subject/from/snippet) on demand, so a worker can reference relevant
  // email itself. Access is consent-gated: a token is granted only to sessions when
  // ≥1 account is marked "share with workers", and the broker re-checks consent per
  // op. Bound before workers spawn so a consented session can be granted MD_MAIL_* env.
  if (!mailBroker) {
    mailBroker = new MailBroker({
      isAuthorizedMailSession,
      listConsentedAccounts: listConsentedMailAccounts,
      searchAccount: mailSearchAccount,
      audit: appendMailBrokerAudit
    });
  }
  void mailBroker.start().then((r) => {
    if (r.ok) console.log('[mailBroker] listening on', mailBroker?.url());
    else console.error('[mailBroker] failed to start:', r.error);
  });
  ensureDefaultMissions(); // one-time: seed the built-in hourly ops standup
  syncMissions(); // arm recurring auto-dispatch missions now the router is live
  syncContextTriggers(); // …and the context trigger's own compact/clear cadences
  // Pair replies to inbound webhook messages in the ledger. Tied to the FEATURE
  // (any endpoint configured), not to the server: an approved message's card can
  // finish long after the operator switched the public surface back off, and its
  // reply still belongs in the history.
  if ((readConfig().webhookTriggers ?? []).length > 0) startWebhookDoneObserver();
  hookServer.start();
  // Bind the telemetry collector BEFORE the renderer spawns any agent, then point
  // the hive at it so every subsequent spawn is instrumented. Best-effort — a bind
  // failure just leaves telemetry off (transcript reconciler stays). No breaker.start():
  // the breaker is POLICY-only, ticked by the heartbeat beat (#1, ships disabled).
  void telemetry.start().then((r) => {
    if (r.ok && r.endpoint) { hive.setOtelEndpoint(r.endpoint); console.log('[telemetry] collector listening', r.endpoint); }
    else console.error('[telemetry] collector failed to start:', r.error);
  });
  memory.start(); // init shared palace + mine loop (no-op without mempalace)
  reflector.start(); // bound oversized memory.md files on a timer (no-op until threshold)

  armAlwaysOnBeats();
}

/** (Re)arm the always-on beats (decoupled from the optional heartbeat): the live
 *  fleet snapshot Michael reads (~8s) + the breaker/cost-ledger beat (~30s).
 *  Guarded (clear-then-set) so a re-bootstrap (changeHome recovery) OR a
 *  powerMonitor resume can't stack duplicate timers — these are setInterval
 *  handles that freeze during true system sleep and must be re-armed on wake. */
function armAlwaysOnBeats(): void {
  if (fleetTimer) clearInterval(fleetTimer);
  writeFleetSnapshot();
  fleetTimer = setInterval(writeFleetSnapshot, 8_000);
  if (breakerBeatTimer) clearInterval(breakerBeatTimer);
  breakerBeatTimer = setInterval(() => { try { runBreakerBeat(300_000); } catch (e) { console.error('[breaker beat]', e); } }, 30_000);
}

/** Wall-clock instant we last observed the machine suspend or lock, so a resume
 *  can report how long we were out. Best-effort context for the renderer follow-on
 *  (auto-revive); null until the first suspend/lock of the session. */
let lastSuspendAt: number | null = null;
/** Single pending post-resume PTY health check, so overlapping resume+unlock
 *  events collapse to ONE check (the latest) instead of stacking. */
let resumeHealthTimer: NodeJS.Timeout | null = null;

/** After the machine wakes, probe each live PTY for liveness and surface any that
 *  didn't survive. macOS can wedge a child `claude` process/socket across a long
 *  sleep while node-pty still holds the fd (its exit event never fired) — so a
 *  dead PTY can linger in our list. `process.kill(pid, 0)` is a pure existence
 *  probe (signal 0 never touches the process); ESRCH means the process is gone.
 *  We only LOG + NOTIFY here (no auto-kill/respawn — true revive is renderer-owned
 *  via pty:spawn) and emit `power:resume` as the integration point for the
 *  follow-on renderer auto-revive card. */
function healthCheckPtys(reason: string, awayMs: number | null): void {
  const ptys = ptyManager.list();
  const dead: string[] = [];
  for (const p of ptys) {
    if (typeof p.pid === 'number' && p.pid > 0) {
      try { process.kill(p.pid, 0); }   // liveness probe only — never kills
      catch { dead.push(p.id); }        // ESRCH: process gone but PTY still registered
    }
  }
  const away = awayMs != null ? ` (away ~${Math.round(awayMs / 1000)}s)` : '';
  if (dead.length) {
    console.warn(`[power] ${reason}${away}: ${dead.length}/${ptys.length} PTY(s) look wedged (process gone):`, dead.join(', '));
    breakerToast('Agents need a restart', `${dead.length} agent terminal(s) didn't survive sleep — re-open them to resume.`);
  } else {
    console.log(`[power] ${reason}${away}: ${ptys.length} PTY(s) healthy`);
  }
  // Single integration point for the (separate) renderer auto-revive card: it can
  // listen for 'power:resume' and respawn the `dead` PTYs with --resume.
  try { liveWebContents()?.send('power:resume', { reason, awayMs, dead, total: ptys.length }); } catch { /* window gone */ }
}

/** Re-arm everything that runs on a frozen libuv timer after the machine slept,
 *  and surface any PTY that didn't survive. macOS pauses setTimeout/setInterval
 *  during true system sleep (the monotonic clock halts) — on wake they resume
 *  where they paused, shifted by the whole sleep, so missions due during sleep
 *  never fired and never replay. We rebuild the scheduler (syncMissions reuses its
 *  remaining=max(0,…) semantics → each overdue mission fires exactly ONCE then
 *  re-settles, never N replays), re-arm the always-on beats, re-evaluate the
 *  power blocker, then — after a short grace for PTYs to wake their pipes —
 *  health-check the terminals. Idempotent: overlapping resume+unlock events
 *  collapse safely (clear-then-arm everywhere; at most one catch-up fire). */
function onSystemResume(reason: string): void {
  console.log(`[power] ${reason} — re-arming scheduler, beats, router, keep-awake`);
  try { syncMissions(); } catch (e) { console.error('[power] syncMissions on resume', e); }
  // Same freeze, same catch-up: the context timers honour elapsed-time-since-last-
  // run, so a compact/clear that came due while the machine slept fires ONCE here
  // rather than being lost or replayed N times.
  try { syncContextTriggers(); } catch (e) { console.error('[power] syncContextTriggers on resume', e); }
  try { armAlwaysOnBeats(); } catch (e) { console.error('[power] armAlwaysOnBeats on resume', e); }
  // The hive message router (outbox→inbox drain) is a setInterval that freezes
  // during true system sleep exactly like the beats above — but it was the one
  // always-on timer never re-armed on wake. Symptom: after a long sleep the
  // scheduler→god path recovered (it injects straight into god's inbox), while
  // every agent's outbox silently stopped draining, so god→worker and
  // worker↔worker mail piled up undelivered. Re-arm the poll loop (clear-then-set,
  // idempotent) and immediately drain the backlog that accrued while we were out
  // instead of waiting for the first post-wake tick. The renderer's idle inbox-wake
  // nudge (useHive.ts) then wakes each parked recipient once its mail lands.
  try {
    hive.stopRouter();
    hive.startRouter();
    const drained = hive.routeOnce();
    if (drained > 0) console.log(`[power] ${reason} — flushed ${drained} queued hive message(s)`);
  } catch (e) { console.error('[power] router re-arm on resume', e); }
  try { syncKeepAwake(); } catch (e) { console.error('[power] syncKeepAwake on resume', e); }
  const awayMs = lastSuspendAt != null ? Date.now() - lastSuspendAt : null;
  // Give PTYs a beat to resume their pipes before judging them wedged; reset any
  // pending check so a resume quickly followed by unlock runs the probe just once.
  if (resumeHealthTimer) clearTimeout(resumeHealthTimer);
  resumeHealthTimer = setTimeout(() => {
    resumeHealthTimer = null;
    healthCheckPtys(reason, awayMs);
  }, 15_000);
}

app.whenReady().then(() => {
  // Realtime Michael mic-gate hygiene (rt-8 / Pam rt-10 nit): the voice session
  // opens the mic permission gate by persisting realtimeVoiceEnabled=true and
  // closes it on disconnect — but a hard crash/reload mid-session skips that
  // teardown, leaving the flag stuck true so the gate would boot PRE-OPEN with no
  // live session. Force it closed at startup (a real session re-opens it via
  // setMicGate(true)); macOS TCC stays a second gate regardless.
  if (readConfig().realtimeVoiceEnabled) writeConfig({ realtimeVoiceEnabled: false });

  // Free Flow local-transcription crash recovery: a dictation that died mid-run
  // (hard crash before its `finally` swept the temp dir) can leave a md-freeflow-*
  // dir in the OS temp. Sweep any orphans at startup. Best-effort; only touches
  // our own prefix.
  void Transcriber.sweepStaleClipDirs();

  // Anonymous product analytics (PostHog) — the full contract lives in
  // TELEMETRY.md. No-op unless a build-time key was injected (official releases
  // only), and gated on DO_NOT_TRACK + the telemetryEnabled config (opt-out).
  analytics.init({
    stateDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    enabled: readConfig().telemetryEnabled !== false
  });

  // A cold-start deep link (Windows/Linux) rides in on OUR argv.
  const startupHireLink = process.argv.find((a) => a.startsWith('munderdifflin://'));
  if (startupHireLink) void handleHireLink(startupHireLink);

  // Hand every spawned agent the path to the Slack reply discovery file via the
  // inherited env (pty merges process.env). The path is stable whether or not the
  // server is running; the FILE only exists while it is, so the helper degrades
  // to "endpoint not running" cleanly. NO secret is in the env — only the path.
  process.env.MD_SLACK_REPLY_CONFIG = slackReplyConfigPath();
  // Open the durable store first — createWindow() reads the saved window bounds.
  // Guarded: a DB failure (e.g. a bad native build) must degrade to defaults,
  // never block app startup.
  try { persist.open(); } catch (e) { console.error('[db] open failed:', e); }
  // Auto-update from GitHub releases (packaged builds only; gated on the
  // `autoUpdate` config flag). Download-in-background + restart-to-apply toast;
  // never restarts on its own. Falls back to a notify-only releases/latest
  // check where native updating isn't possible (win-portable, dev-ish builds).
  initAutoUpdater(() => liveWebContents());
  // Bootstrap the hive (if harnessHome is configured) and start the message router.
  bootstrapHiveServices();
  // Survive sleep/lock. macOS freezes libuv timers during true system sleep, so a
  // locked/idle/slept Mac stops firing schedules and can wedge PTYs. On wake we
  // re-arm the scheduler (catching up missed missions ONCE) + beats + keep-awake,
  // then health-check terminals. App-lifetime listeners — powerMonitor outlives
  // every window, so there is nothing to tear down on quit.
  powerMonitor.on('resume', () => onSystemResume('resume'));
  powerMonitor.on('unlock-screen', () => onSystemResume('unlock-screen'));
  powerMonitor.on('suspend', () => { lastSuspendAt = Date.now(); console.log('[power] suspend — system sleeping'); });
  powerMonitor.on('lock-screen', () => { lastSuspendAt = Date.now(); console.log('[power] lock-screen'); });
  // Multi-window floors (opt-in): install the menu carrying "New Floor". When
  // off, the app keeps Electron's default menu — zero behavior change.
  if (readConfig().multiWindow) installAppMenu();
  createWindow();
  // Auto-start the Slack webhook server when configured. Best-effort: a tunnel
  // failure (offline) is logged, not fatal. The tunnel URL is ephemeral and
  // changes per restart, so the user re-pastes it via Settings → Start.
  const slackCfg = readConfig();
  if (slackCfg.slackEnabled && slackCfg.slackSigningSecret) {
    void startSlackServer().then((r) => {
      if (!r.ok) console.error('[slack] auto-start failed:', r.error);
      else console.log('[slack] webhook listening', r.url ? `(tunnel: ${r.url})` : '(no tunnel)');
    });
  }
  // Auto-start the generic webhook only for endpoints the user has explicitly
  // enabled (each with its own secret) — never a default-on public surface.
  // Opt-in, like Slack; an install with no enabled endpoint opens no tunnel.
  if (enabledWebhookEndpoints().length > 0) {
    void startWebhookServer().then((r) => {
      if (!r.ok) console.error('[webhook] auto-start failed:', r.error);
      else console.log('[webhook] listening', r.url ? `(tunnel: ${r.url})` : '(no tunnel)');
    });
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// before-quit covers Cmd-Q / dock-quit; the per-window close handler covers
// the red close button. Both routes hit the same warning UX.
app.on('before-quit', (e) => {
  if (allowQuit) return;
  const count = ptyManager.list().length;
  if (count === 0) return;
  e.preventDefault();
  if (mainWindow) {
    mainWindow.focus();
    mainWindow.webContents.send('app:closeRequested', { ptyCount: count });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    ptyManager.killAll();
    app.quit();
  }
});

// Final analytics flush (session_ended + drain the send queue), bounded so a
// hung network can never wedge quit: preventDefault ONCE, race the flush
// against a short timeout, then re-enter quit with the latch set.
let analyticsFlushed = false;
app.on('will-quit', (e) => {
  if (analyticsFlushed) return;
  analyticsFlushed = true;
  e.preventDefault();
  const finish = (): void => app.quit();
  // will-quit fires on EVERY real quit path (Cmd-Q, dock-quit, teardownAndQuit's
  // app.quit()) except app.exit() — so this is the one place to guarantee the
  // meeting capture sidecar is finalized/stopped before the process dies, no
  // matter how quit was triggered. Bounded so a stuck sidecar can't wedge quit.
  try { setMeetingKeepAwake(false); } catch { /* noop */ }
  // Phase J: will-quit is the ONE universal quit path (Cmd-Q, dock-quit, teardownAndQuit).
  // Stop the calendar poller + pending auto-arm + auto-record ceiling HERE too, so nothing
  // can start a new recording during the up-to-9s shutdown window after meeting.shutdown()
  // has already observed no active recording (Codex review round-2 #16). Idempotent — safe
  // even when teardownAndQuit() already stopped them.
  try { calendarPoller.stop(); } catch { /* noop */ }
  try { autoArm.reset(); } catch { /* noop */ }
  try { clearAutoRecordCeiling(); } catch { /* noop */ }
  Promise.race([
    Promise.allSettled([analytics.endSession(), meeting.shutdown()]).then(() => undefined),
    new Promise<void>((r) => setTimeout(r, 9000))
  ]).then(finish, finish);
});
