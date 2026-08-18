/**
 * HookServer — the bridge between `claude` lifecycle hooks and the harness.
 *
 * Each spawned agent is launched with `--settings` pointing its hooks at a tiny
 * shim (see HOOK_SHIM in hive.ts) that forwards the hook payload to the Unix
 * domain socket this server listens on. We then:
 *   - drive avatar state from PreToolUse/PostToolUse/Notification/etc., and
 *   - report lifecycle boundaries while renderer-side guarded queues deliver
 *     inbox work only after the session reaches a safe idle prompt.
 *
 * Runs in the Electron main process.
 */
import { createServer, type Server } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { Notification, type WebContents } from 'electron';
import type { HiveManager } from './hive';
import type { HarnessConfig } from './config';
import type { ControlRegistry } from './control';
import { canonicalInputHash } from './control';
import type { CircuitBreaker } from './breaker';
import { estimateCostUsd } from './pricing';

/**
 * A short, control-stripped, tool-aware preview of a tool's input for the human
 * approval board. Bounded + escaped so an attacker-controlled input can't flood
 * or spoof the UI. Never the full input — the exact call is bound by its hash.
 */
export function approvalPreview(tool: string, input: unknown): string {
  const strip = (s: string): string =>
    s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
     .replace(/\s+/g, ' ')
     .trim();
  const cap = (s: string, n = 300): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const rec = (input ?? {}) as Record<string, unknown>;
  // Tool-aware: surface the most meaningful field per common Claude Code tool.
  const pick = (k: string): string => (typeof rec[k] === 'string' ? strip(rec[k] as string) : '');
  let body = '';
  if (tool === 'Bash') body = pick('command');
  else if (tool === 'WebFetch' || tool === 'WebSearch') body = pick('url') || pick('query') || pick('prompt');
  else if (tool === 'Edit' || tool === 'Write' || tool === 'Read' || tool === 'NotebookEdit') body = pick('file_path') || pick('path');
  if (!body) {
    try { body = strip(JSON.stringify(input)); } catch { body = String(input); }
  }
  return cap(body);
}

/** The FULL tool input, pretty-printed as JSON and bounded, for the main-process
 *  native confirmation. The 300-char preview can hide a dangerous suffix, so the
 *  human must be able to see EXACTLY what the grant authorizes (Codex R3). Returns
 *  `truncated:true` when the input is too large to render verbatim — the confirm
 *  dialog then warns and the operator inspects the transcript instead. */
export function fullInputForApproval(input: unknown, cap = 8000): { json: string; truncated: boolean } {
  const MARK = '\n… [truncated]';
  const budget = Math.max(0, cap - MARK.length); // reserve room for the marker
  // JSON.stringify can (a) throw (cycles/BigInt), or (b) LOSE information that the
  // exact-input hash preserves (-0, NaN, undefined all render as null/absent). The
  // grant is bound to the hash, but the human must not be shown a MISLEADING exact
  // input. Detect an unfaithful render and flag it truncated so the confirm dialog
  // tells the operator to inspect the transcript rather than trust the preview.
  let json: string | undefined;
  try { json = JSON.stringify(input, null, 2); }
  catch { json = undefined; }
  if (json === undefined) {
    // Cycles / BigInt at the top level, or a non-serializable root.
    let s: string;
    try { s = String(input); } catch { s = '(unrenderable input)'; }
    return { json: `⚠️ Could not render this input faithfully as JSON. Best-effort:\n${s.slice(0, budget)}`, truncated: true };
  }
  if (json.length > budget) return { json: json.slice(0, budget) + MARK, truncated: true };
  // JSON rendered, but it may have LOST info the exact-input hash keeps (-0/NaN/
  // Infinity/undefined/bigint). Flag it so the human is warned, not misled.
  if (containsUnrenderable(input)) return { json, truncated: true };
  return { json, truncated: false };
}

/** True if the value tree contains a scalar JSON can't faithfully represent
 *  (-0 / NaN / ±Infinity / undefined / bigint / function / symbol). Bounded walk. */
function containsUnrenderable(v: unknown, depth = 0): boolean {
  if (depth > 200) return true; // too deep to vouch for — treat as unfaithful
  if (v === undefined) return true;
  const t = typeof v;
  if (t === 'bigint' || t === 'function' || t === 'symbol') return true;
  if (t === 'number') return Object.is(v, -0) || !Number.isFinite(v as number);
  if (v && t === 'object') {
    if (Array.isArray(v)) return v.some((x) => containsUnrenderable(x, depth + 1));
    for (const k of Object.keys(v as Record<string, unknown>)) {
      if (containsUnrenderable((v as Record<string, unknown>)[k], depth + 1)) return true;
    }
  }
  return false;
}

interface HookPayload {
  hook_event_name?: string;
  agent_id?: string | null;
  /** AUTHORITATIVE hive agent id, stamped by the shim from the env (AGENT_ID).
   *  Claude may put a unique subagent id in `agent_id`; the approval gate MUST
   *  key off this env-derived id so a subagent can't bypass the parent's policy
   *  (Codex R2 P1-2). */
  hive_agent_id?: string | null;
  /** Diagnostics only: the id Claude sent when it differs from the hive id (i.e.
   *  a Task-tool subagent). Never used for authorization. */
  subagent_id?: string | null;
  /** The spawn-bound runtime id (from HIVE_RUNTIME_ID, injected by main and
   *  echoed by the shim). Binds a hook to the exact process that fired it so a
   *  delayed old shim can't act on a newer runtime's approval state (Feature A). */
  runtime_id?: string | null;
  session_id?: string;
  transcript_path?: string;
  /** Status-line payloads only: the session's live context accounting. */
  context_window?: { total_input_tokens?: number; context_window_size?: number };
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  stop_hook_active?: boolean;
  prompt?: string;
  source?: string;
  notification_type?: string;
  /** Notification hook text, e.g. "Claude is waiting for your input" (idle) vs a
   *  permission request. Used to tell "needs you" from "just done / lingering". */
  message?: string;
  /** CostSample payloads only (synthesized by the proxy-bridge sidecar for
   *  qwen). Raw token counts for one response, fed to the cost ledger. */
  model?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_creation?: number;
}

export class HookServer {
  private server: Server | null = null;
  /** agentId → the live session's transcript file, learned from hook payloads.
   *  Lets the harness read per-agent telemetry (e.g. current context size)
   *  even when several agents share one cwd. */
  private transcriptPaths = new Map<string, string>();
  /** agentId → the latest context-window accounting from the statusLine shim
   *  (current tokens + the REAL window size — 200k vs 1M, which nothing else
   *  exposes). The renderer already gets this pushed live on `hive:contextUpdate`;
   *  we also retain the last value here so a main-side read (the voice read-layer's
   *  get_agent_detail / list_agents) can report "how full is each agent's context"
   *  without depending on a renderer round-trip. */
  private contextById = new Map<string, { tokens: number; limit: number; ts: number }>();

  constructor(
    private hive: HiveManager,
    private getWebContents: () => WebContents | null,
    private getConfig: () => HarnessConfig,
    /** #7C — operator control state. Optional so tests can omit it. */
    private control?: ControlRegistry,
    /** Circuit breaker (Lane A #6.6b) — fed the hook-derived signals (session id,
     *  repeated identical tool calls). Optional so the server still runs without it. */
    private breaker?: CircuitBreaker,
    /** Mutation-stall tracker seam (Homer port): a PostToolUse that ran a
     *  file-mutating tool or a mutating shell command in the agent's cwd. The tracker
     *  diffs the worktree fingerprint across beats; a mutation attempt that leaves the
     *  tree unchanged is stall evidence. Optional so the server runs without it. */
    private onMutationAttempt?: (agentId: string, toolName: string | undefined, toolInput: unknown, cwd: string | undefined, runtimeId: string | undefined) => void,
    /** Availability seam (#23 auto-dispatch): every hook boundary is forwarded here
     *  so the AvailabilityTracker can derive a trusted safe-idle signal from the raw
     *  lifecycle events (Stop ⇒ idle; any working event ⇒ busy). The Notification
     *  subtype (message/notificationType) is included so an "idle prompt" is treated
     *  as idle, not busy. Telemetry events (Status/CostSample) ARE forwarded — the
     *  tracker ignores them itself. Optional so the server runs without it.
     *  Best-effort; a throw here never breaks a hook. */
    private onBoundary?: (agentId: string | undefined, event: string, runtimeId: string | undefined, detail?: { message?: string; notificationType?: string }) => void
  ) {}

  start(): void {
    const sock = this.hive.sockPath();
    if (!sock || this.server) return;
    // Clear a stale socket file left by a previous run.
    try { if (existsSync(sock)) rmSync(sock); } catch { /* noop */ }

    this.server = createServer((conn) => {
      let buf = '';
      conn.on('data', (d) => {
        buf += d.toString();
        const nl = buf.indexOf('\n');
        if (nl === -1) return; // wait for the full line
        let payload: HookPayload = {};
        try { payload = JSON.parse(buf.slice(0, nl)); } catch { /* ignore */ }
        let res: unknown = {};
        try { res = this.handle(payload); }
        catch {
          // FAIL CLOSED: never let a handler exception downgrade a gated
          // PreToolUse to an implicit allow. If this payload is an approval-gated
          // tool call, deny it; otherwise the empty (no-op) response is safe
          // (non-gated hooks never block) (Codex R2 P1-3).
          res = this.failClosedFor(payload);
        }
        conn.end(JSON.stringify(res ?? {}));
      });
      conn.on('error', () => { /* shim hung up — ignore */ });
    });
    this.server.on('error', (e) => console.error('[hive] hook server error:', e));
    this.server.listen(sock);
  }

  stop(): void {
    try { this.server?.close(); } catch { /* noop */ }
    this.server = null;
    const sock = this.hive.sockPath();
    try { if (sock && existsSync(sock)) rmSync(sock); } catch { /* noop */ }
  }

  /** The transcript file of an agent's CURRENT session, if any hook has fired. */
  transcriptPath(agentId: string): string | undefined {
    return this.transcriptPaths.get(agentId);
  }

  /** The latest context-window accounting for an agent (current tokens + the real
   *  window size), or undefined if no statusLine tick has fired for it yet. */
  contextFor(agentId: string): { tokens: number; limit: number; ts: number } | undefined {
    return this.contextById.get(agentId);
  }

  private handle(p: HookPayload): unknown {
    // Authorize by the env-stamped hive id, NEVER the agent-supplied agent_id
    // (which Claude sets to a unique subagent id for Task-tool calls). Falling
    // back to agent_id only when the shim didn't stamp hive_agent_id (older shim)
    // keeps non-gate telemetry working; the approval branch additionally requires
    // an unattended runtime so a stale/foreign id can't be gated incorrectly.
    const agentId = (p.hive_agent_id ?? p.agent_id) ?? undefined;
    const event = p.hook_event_name ?? 'Unknown';
    if (agentId && typeof p.transcript_path === 'string' && p.transcript_path) {
      this.transcriptPaths.set(agentId, p.transcript_path);
    }
    // Feed the availability tracker on EVERY hook boundary (before any early return)
    // so the auto-dispatcher's idle signal reflects the true, latest lifecycle state.
    // Pass the Notification subtype so an idle prompt reads as idle, not busy.
    // Best-effort — a throw here must never affect hook handling.
    try { this.onBoundary?.(agentId, event, p.runtime_id ?? undefined, { message: p.message, notificationType: p.notification_type }); } catch { /* best-effort */ }

    // Status-line payloads carry the session's EXACT context accounting —
    // current tokens AND the real window size (200k vs 1M, which nothing else
    // exposes). Forward to the renderer for the agent-card context gauge.
    // Handled FIRST and returned early: this is pure telemetry from the
    // statusLine shim, not a real hook boundary — it must never trip the
    // HALT gate or feed the breaker's loop detector below. The early return
    // also (deliberately) skips recordSession for status ticks: a statusLine
    // payload's session_id adds nothing the real hooks don't already record,
    // and telemetry should never write to the registry. transcript_path IS
    // still captured above, where every payload shape benefits from it.
    if (event === 'Status') {
      const cw = p.context_window;
      if (agentId && cw && typeof cw.total_input_tokens === 'number'
        && typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
        // Retain for main-side reads (voice get_agent_detail / list_agents) …
        this.contextById.set(agentId, {
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size,
          ts: Date.now()
        });
        // … and forward live to the renderer's agent-card context gauge.
        this.getWebContents()?.send('hive:contextUpdate', {
          agentId,
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size
        });
      }
      return {};
    }

    // 7C.3 — a graceful operator HALT overrides everything (incl. the inbox
    // drain below): stop the agent CLEANLY at this hook boundary rather than
    // killing the PTY. session_id is in the payload for a later --resume.
    if (agentId && this.control?.shouldHalt(agentId)) {
      this.emit(agentId, event, p);
      return { continue: false, stopReason: 'Halted by the operator from the floor.' };
    }

    // Capture the Claude Code session id for idempotent --resume + cost dedup
    // (Lane A #6.6a). Cheap: recordSession writes only when it changes.
    if (agentId && p.session_id) this.hive.recordSession(agentId, p.session_id);

    // CostSample — synthesized by the proxy-bridge sidecar (qwen) on every
    // response with usage. Persist it to the SAME cost ledger as Claude's OTel
    // path, keyed by the synthesized session_id, then return early so cost stays
    // OUT of the Claude-only OTel/breaker/drain paths below. `usd` is the fallback
    // per-model estimate (a local model normally costs ~$0, but the row keeps the
    // accounting schema uniform). Pure telemetry — never feeds the loop detector.
    if (event === 'CostSample') {
      if (agentId && p.session_id) {
        const input = p.input ?? 0;
        const output = p.output ?? 0;
        const cacheRead = p.cache_read ?? 0;
        const cacheCreation = p.cache_creation ?? 0;
        this.hive.appendCostLedger({
          agentId,
          sessionId: p.session_id,
          ts: Date.now(),
          input,
          output,
          cacheRead,
          cacheCreation,
          model: p.model ?? '',
          usd: estimateCostUsd(p.model, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheCreation
          })
        });
      }
      return {};
    }

    // Feed the breaker its hook-derived loop signal: a tool that actually ran.
    // A repeated identical (name+input) PostToolUse is the runaway-loop tell.
    if (event === 'PostToolUse' && agentId) {
      this.breaker?.recordToolUse(agentId, p.tool_name, p.tool_input);
      // Feed the mutation-stall tracker: repo-scoped classification happens in the
      // tracker (it knows each agent's worktree root); we just forward the raw event.
      try { this.onMutationAttempt?.(agentId, p.tool_name, p.tool_input, p.cwd ?? undefined, p.runtime_id ?? undefined); } catch { /* best-effort */ }
    }

    // Compaction exemption (issue #109): PreCompact opens it so the compaction
    // token burst can't trip the Δoutput arms; PostCompact — or any SessionStart,
    // since a fresh session makes in-flight compaction state moot — closes it
    // down to the trailing grace (a no-op when nothing was compacting).
    if (event === 'PreCompact' && agentId) this.breaker?.recordCompactStart(agentId);
    if ((event === 'PostCompact' || event === 'SessionStart') && agentId) {
      this.breaker?.recordCompactEnd(agentId);
    }

    if ((event === 'Stop' || event === 'SubagentStop') && agentId) {
      // Respect any upstream Stop hook that already re-entered this boundary.
      if (p.stop_hook_active) { this.emit(agentId, event, p); return {}; }
      // Never turn unread hive mail into a forced continuation at Stop. That old
      // path bypassed terminal-draft/HITL safety and could spend credits while a
      // user was answering a question. Inbox files remain durable; the renderer
      // wakes the agent later through its guarded idle-only delivery path.
      this.notify(agentId ?? 'Agent', 'finished — idle');
      this.emit(agentId, event, p);
      return {};
    }

    // 7C.0 — LEDGER GUARD: deny any file-mutating tool (Edit/Write/…) that targets
    // hive/tasks.json. The task ledger is broker-owned — agents (including god)
    // mutate it ONLY through `md-task`, which routes to main's transactional,
    // rev-checked primitives. A direct file edit would bypass CAS and trip the
    // foreign-write tripwire; deny it up front with a pointer to md-task. Best-effort
    // (a same-UID shell can still `echo > tasks.json`), matching the repo's posture.
    if (event === 'PreToolUse' && agentId && this.hive.isProtectedLedgerEdit(p.tool_name, p.tool_input, p.cwd)) {
      this.emitControl(agentId, p.tool_name, 'ledger is broker-owned');
      this.emit(agentId, event, p);
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'tasks.json is the broker-owned task ledger — do NOT edit it directly. Use the `md-task` CLI (create / move / patch / delete / ask / get / list) so the change goes through the app\'s transactional, revision-checked ledger. Run `md-task` with no args for usage.'
        }
      };
    }

    // 7C.1 — HITL gate: deny a tool call at the PreToolUse boundary when the
    // agent is paused or this tool is gated. Race-free (immediate return, no
    // renderer round-trip → can't hit the shim timeout). Slow human APPROVAL is
    // deliberately left to Claude's native permission prompt.
    if (event === 'PreToolUse' && agentId && this.control) {
      const d = this.control.toolDecision(agentId, p.tool_name ?? '');
      if (d.deny) {
        this.emitControl(agentId, p.tool_name, d.reason);
        this.emit(agentId, event, p);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: d.reason ?? 'Denied by operator.'
          }
        };
      }
    }

    // Feature A — HUMAN APPROVAL gate for designated risky tools. Runs AFTER the
    // ledger guard + pause/tool gate (those always win — an approval can never
    // override a hard deny). Applies only to an UNATTENDED worker (bypass mode)
    // whose effective policy lists this tool. Because such a worker auto-allows
    // everything natively, this is the only place a human can be put in the loop
    // without stalling the 5s hook. The flow is deny-and-resteer + one-shot grant:
    //   - a prior human APPROVAL of THIS exact call → consume the grant, allow.
    //   - a prior human DENY of this exact call → return the standing denial (no
    //     reopen, no re-notify).
    //   - otherwise → park/refresh a pending request, notify once, and DENY with a
    //     resteer reason telling the worker to do other work (not tight-loop).
    if (event === 'PreToolUse' && agentId && this.control && p.tool_name
        && this.control.approvalRequired(agentId, p.tool_name)) {
      const tool = p.tool_name;
      // Bind to the spawn: a hook whose runtime id doesn't match the agent's
      // CURRENT runtime (a delayed old shim, or a second PTY sharing the id) must
      // NOT open/consume approvals against the newer runtime. Fail closed — deny,
      // touch no state (Codex P1-4).
      if (!this.control.runtimeMatches(agentId, p.runtime_id)) {
        this.emit(agentId, event, p, true);
        return this.denyForApproval(tool, false);
      }
      // Fail CLOSED if we can't fingerprint the exact call: a tool that requires
      // approval must never fall through to allow because hashing threw (Codex P1-1).
      let inputHash: string;
      try { inputHash = canonicalInputHash(p.tool_input); }
      catch {
        this.emit(agentId, event, p, true);
        return this.denyForApproval(tool, false);
      }
      // 1) Already approved this exact call? Consume the one-shot grant → allow.
      if (this.control.takeGrant(agentId, tool, inputHash)) {
        this.emit(agentId, event, p);
        return {};
      }
      // 2) Already denied this exact call this runtime? Standing denial, quiet.
      if (this.control.isDenied(agentId, tool, inputHash)) {
        // Feed the breaker so a worker tight-looping on a denied tool trips the
        // loop signal (a BLOCKED call never reaches PostToolUse, and must NOT
        // count as forward progress — see recordBlockedAttempt, Codex P2-2).
        try { this.breaker?.recordBlockedAttempt(agentId, tool, p.tool_input); } catch { /* best-effort */ }
        this.emit(agentId, event, p, true);
        return this.denyForApproval(tool, false);
      }
      // 3) Park (or refresh) a pending human decision.
      const preview = approvalPreview(tool, p.tool_input);
      const full = fullInputForApproval(p.tool_input);
      const opened = this.control.openApproval(agentId, tool, inputHash, preview, full);
      // Feed the breaker regardless (a repeated identical ask is still a loop) —
      // a blocked attempt, never progress.
      try { this.breaker?.recordBlockedAttempt(agentId, tool, p.tool_input); } catch { /* best-effort */ }
      if (opened?.created) {
        // NEW request: tell the renderer (board refresh + blocked avatar) and
        // notify once. Never put raw tool input in an OS toast. All of these are
        // BEST-EFFORT side effects — a throw here must never skip the deny return
        // below (that would leave the gated call un-denied) (Codex R2 P1-3).
        try { this.getWebContents()?.send('control:approvalsChanged'); } catch { /* best-effort */ }
        try { this.emitControl(agentId, tool, `needs human approval to run ${tool}`); } catch { /* best-effort */ }
        try { this.emit(agentId, event, p, true); } catch { /* best-effort */ }
        try { this.notify(this.hive.agentName(agentId) ?? agentId, `needs your approval to run ${tool}`); } catch { /* best-effort */ }
      } else {
        // Already pending (or cap hit) — deny quietly, no second notification.
        this.emit(agentId, event, p, true);
      }
      return this.denyForApproval(tool, !!opened?.created);
    }

    // 7C.2 — mid-run steering: inject queued operator guidance as context on the
    // next eligible hook (no fragile typing into the TUI). Delivered once.
    // Merged with the roster line below so the two injections never displace each
    // other (only ONE additionalContext can be returned per hook).
    let steer: string | null = null;
    if ((event === 'UserPromptSubmit' || event === 'PostToolUse') && agentId && this.control) {
      steer = this.control.takeSteer(agentId) ?? null;
    }

    // Keep god's roster CURRENT. fleet.json is always fresh on disk, but god's
    // context is not: after a restart it resumes a transcript describing the old
    // floor and messages agents that are long gone. Push the live roster in as
    // additionalContext at the start of each session and on every prompt, so god
    // knows the floor all the time instead of only when it remembers to Read.
    // God-only and one line — every other agent is unaffected.
    const wantsRoster = (event === 'SessionStart' || event === 'UserPromptSubmit')
      && !!agentId && this.hive.isGod(agentId);
    const roster = wantsRoster ? this.hive.rosterContext() : null;

    if (steer || roster) {
      this.emit(agentId, event, p);
      return {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: [roster, steer].filter(Boolean).join('\n\n')
        }
      };
    }

    // A Notification hook that means "the agent is blocked waiting for the user"
    // (idle prompt) deserves a desktop toast too — distinct from a permission
    // request, which surfaces natively in the agent's own Claude Code session
    // (approvable remotely via /remote-control).
    if (
      event === 'Notification' &&
      (p.notification_type === 'idle' ||
        (p.message ?? '').toLowerCase().includes('waiting for your input'))
    ) {
      this.notify(agentId ?? 'Agent', p.message ?? 'needs your attention');
    }

    // Forward everything else to the renderer so avatars reflect real activity.
    this.emit(agentId, event, p);
    return {};
  }

  /** Fire a native desktop notification — gated on the user's `notifications`
   *  setting. Only the OS toast is gated; the hive:hookEvent emit is always sent
   *  so avatars/UI stay live regardless. Best-effort: never throw into the hook. */
  private notify(title: string, body: string): void {
    if (!this.getConfig().notifications) return;
    try {
      if (!Notification.isSupported()) return;
      new Notification({ title, body }).show();
    } catch { /* notifications unsupported on this platform — ignore */ }
  }

  /** Tell the renderer a tool call was gated/denied (#7C.1) so it can surface it
   *  (toast / control strip) — distinct from the avatar hook stream. */
  private emitControl(agentId: string, tool: string | undefined, reason: string | undefined): void {
    this.getWebContents()?.send('control:approvalRequest', { agentId, tool, reason });
  }

  /** The PreToolUse deny returned by the approval gate. The reason RESTEERS the
   *  worker: it explains the block, that a human was asked (or already decided),
   *  and to do OTHER work rather than tight-loop on the same call. */
  private denyForApproval(tool: string, firstTime: boolean): unknown {
    const reason = firstTime
      ? `This action (${tool}) needs HUMAN APPROVAL and cannot run unattended. I've asked the human to approve or deny it — it is now on their Tool-approvals board. Do NOT retry it in a loop: work on something else, or if this is the only path forward, report that you're blocked awaiting human approval for ${tool}. When the human approves, you'll be told to re-attempt this exact call once.`
      : `This action (${tool}) is still awaiting the human's approval (or was declined). Do not retry it repeatedly — either continue with other work or report that you're blocked on human approval for ${tool}.`;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason
      }
    };
  }

  /** Compute the fail-closed response for a payload whose normal handling threw.
   *  Denies ONLY an approval-gated PreToolUse (so an exception can't leak a gated
   *  tool through as an implicit allow); everything else gets the safe no-op.
   *  Must never throw. (Codex R2 P1-3.) */
  private failClosedFor(p: HookPayload): unknown {
    try {
      const agentId = (p?.hive_agent_id ?? p?.agent_id) ?? undefined;
      if (
        p?.hook_event_name === 'PreToolUse' && agentId && this.control && p.tool_name
        && this.control.approvalRequired(agentId, p.tool_name)
      ) {
        return this.denyForApproval(p.tool_name, false);
      }
    } catch { /* fall through to no-op */ }
    return {};
  }

  private emit(agentId: string | undefined, event: string, p: HookPayload, blocked = false): void {
    this.getWebContents()?.send('hive:hookEvent', {
      agentId,
      event,
      tool: p.tool_name,
      notificationType: p.notification_type,
      source: p.source,
      message: p.message,
      blocked
    });
  }
}
