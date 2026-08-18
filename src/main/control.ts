/**
 * ControlRegistry — operator control over running agents (#7C.1–7C.3).
 *
 * Holds per-agent control state that the HookServer reads when deciding what to
 * return from a hook. This is how the floor exerts control WITHOUT typing into
 * the PTY: the decision rides Claude Code's own hook-return protocol.
 *
 *   - pause / gateTool (#7C.1) → PreToolUse returns permissionDecision:'deny'
 *     (race-free, immediate — no renderer round-trip, so it can't hit the shim
 *     timeout).
 *   - steer (#7C.2) → the next UserPromptSubmit/PostToolUse returns
 *     additionalContext, injecting guidance into the agent's context once.
 *   - halt (#7C.3) → the next hook boundary returns { continue:false } so the
 *     agent stops CLEANLY (vs killing the PTY). Overrides the inbox-drain.
 *   - APPROVAL GATE (Feature A) → an unattended worker that calls a tool the
 *     human designated "requires approval" is DENIED immediately at PreToolUse
 *     (fits the 5s shim budget) with a resteer reason, and a pending human
 *     decision is parked. When the human APPROVES, a one-shot grant lets that
 *     EXACT call through once; on DENY a runtime-scoped tombstone keeps the
 *     exact call denied without re-notifying. Because bypassPermissions workers
 *     auto-allow every tool natively, this deny-and-resteer gate is the only way
 *     to put a human in the loop without stalling a hook. (See HookServer.)
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */

import { createHash } from 'node:crypto';

/**
 * A stable fingerprint of a tool's full input: canonicalize (object keys sorted,
 * arrays keep order, primitives kept as-is), stream into sha256. Two calls with
 * the same input in a different key order hash IDENTICALLY; any value/array
 * change differs. Used to bind an approval grant to the EXACT call the human saw.
 *
 * ITERATIVE (explicit stack) so deeply-nested input can't overflow the call
 * stack, and there is NO lossy fallback: a huge/pathological input still yields a
 * DISTINCT, faithful digest (not "[object Object]" collisions). Cycles are broken
 * with a marker (should never occur for JSON tool input). The only way this
 * throws is an out-of-memory-class failure — the caller treats a throw as
 * fail-closed (hard deny), never allow. (Codex P1-1.)
 */
export function canonicalInputHash(input: unknown): string {
  const h = createHash('sha256');
  const seen = new WeakSet<object>();
  // LENGTH-PREFIXED, TYPE-TAGGED encoding. Every scalar/string/key is framed as
  // `<tag><byteLen>:<bytes>` so no byte inside a value can be confused with a
  // structural boundary (fixes the delimiter-shift collisions, Codex R2 P1-1).
  // Strings/keys are encoded UTF-16LE — LOSSLESS for lone surrogates, unlike
  // UTF-8/Buffer which folds "\uD800" and "\uD801" onto the same U+FFFD bytes and
  // collides (Codex R3 P1-1). Each JS type gets a DISTINCT tag so 1 / 1n / "1"
  // never share an encoding.
  const feedText = (tag: string, s: string): void => {
    const buf = Buffer.from(s, 'utf16le'); // 2 bytes per UTF-16 code unit, lossless
    h.update(tag);
    h.update(String(buf.length));
    h.update(':');
    h.update(buf);
  };
  // Explicit work stack. Each frame is either a value to encode, or a literal
  // string token to feed the hash (used to emit closing brackets in order).
  type Frame = { v: unknown } | { t: string };
  const stack: Frame[] = [{ v: input }];
  while (stack.length) {
    const f = stack.pop() as Frame;
    if ('t' in f) { h.update(f.t); continue; }
    const v = f.v;
    if (v === null) { h.update('Z;'); continue; }
    if (v === undefined) { h.update('U;'); continue; }
    const ty = typeof v;
    if (ty === 'number') {
      // Distinguish +0 / -0 (Object.is), and give NaN/±Infinity stable tags.
      const n = v as number;
      if (n === 0) { h.update(Object.is(n, -0) ? 'n-0;' : 'n+0;'); continue; }
      feedText('N', String(n)); continue;
    }
    if (ty === 'boolean') { h.update(v ? 'b1;' : 'b0;'); continue; }
    if (ty === 'bigint') { feedText('G', (v as bigint).toString()); continue; }
    if (ty === 'string') { feedText('S', v as string); continue; }
    if (ty !== 'object') { feedText('X', `${ty}:${String(v)}`); continue; } // symbol/function — best-effort, type-tagged
    const obj = v as object;
    if (seen.has(obj)) { h.update('C;'); continue; }
    seen.add(obj);
    if (Array.isArray(v)) {
      h.update(`A${v.length};[`);
      // Push a close token, then children in REVERSE so they pop in array order.
      stack.push({ t: ']' });
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i] });
      continue;
    }
    const keys = Object.keys(v as Record<string, unknown>).sort();
    h.update(`O${keys.length};{`);
    stack.push({ t: '}' });
    // Push in REVERSE so the first sorted key is processed first. For each entry
    // we emit a KEY marker, then the key STRING (encoded losslessly via the same
    // surrogate-safe string path), then its value. Keys and string values can
    // never be confused: a key is always preceded by the `k;` marker.
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      stack.push({ v: (v as Record<string, unknown>)[k] });
      stack.push({ v: k });
      stack.push({ t: 'k;' });
    }
  }
  return h.digest('hex');
}

export interface AgentControlSnapshot {
  paused: boolean;
  halted: boolean;
  autoDeliveryPaused: boolean;
  gatedTools: string[];
  pendingSteers: number;
  approvalTools: string[];
  pendingApprovals: number;
}

/** A parked tool-approval request the human must resolve. Public shape returned
 *  to the renderer for the "Tool approvals" board — bounded + escaped upstream. */
export interface PendingApproval {
  /** Opaque, unique per pending lifecycle (NOT derived from input — avoids ABA
   *  where a delayed second-window approval resolves a reused id). */
  requestId: string;
  agentId: string;
  /** The runtime generation this request belongs to; a respawn invalidates it. */
  runtimeId: string;
  tool: string;
  /** sha256 of the canonical tool input — the grant is bound to THIS exact call. */
  inputHash: string;
  /** A bounded, already-escaped preview of the input (built by the caller). */
  preview: string;
  /** A bounded pretty-printed JSON of the FULL tool input, so the main-process
   *  native confirmation can show the human EXACTLY what they're authorizing (the
   *  grant is bound to this exact input; a 300-char preview could hide a dangerous
   *  suffix). Bounded to keep memory/dialog sane; the caller sets a truncation
   *  marker when it exceeds the cap (Codex R3 P1/P1-5). */
  fullInputJson: string;
  /** True when fullInputJson was truncated (input too large to show verbatim) —
   *  the confirm dialog then warns and the operator should inspect the transcript. */
  fullInputTruncated: boolean;
  createdAt: number;
}

type ApprovalOutcome =
  | { ok: true; agentId: string; runtimeId: string; tool: string }
  | { ok: false; reason: 'not-found' | 'already-resolved' | 'runtime-ended' | 'grants-full' };

interface ApprovalState {
  request: PendingApproval;
  status: 'pending' | 'granted' | 'consumed' | 'denied';
}

interface AgentControl {
  paused: boolean;
  halted: boolean;
  autoDeliveryPaused: boolean;
  gatedTools: Set<string>;
  steerQueue: string[];
  /** Tools that require human approval for THIS agent (effective policy = global
   *  ∪ this agent's projects, seeded at spawn). */
  approvalTools: Set<string>;
  /** The current runtime generation id for this agent. A respawn re-seeds a fresh
   *  id so stale grants/tombstones from a prior process can never apply. */
  runtimeId: string;
  /** Whether the CURRENT runtime was actually spawned unattended (bypass mode).
   *  Recorded from the real spawn — NOT read from live config, which can drift. */
  unattended: boolean;
  /** Pending/resolved approvals keyed by opaque requestId. */
  approvals: Map<string, ApprovalState>;
  /** Dedupe: (runtimeId|tool|inputHash) → requestId, so the same exact call
   *  doesn't open a second request while one is pending. */
  approvalKeyToId: Map<string, string>;
  /** One-shot grants (runtimeId|tool|inputHash) → expiry epoch-ms. Consumed once. */
  grants: Map<string, number>;
  /** Runtime-scoped denial tombstones (runtimeId|tool|inputHash) → true, so a
   *  denied exact call stays denied (no reopen / re-notify) for this runtime. */
  denials: Set<string>;
  /** Once the denials set hits its cap we stop growing it and set this flag: any
   *  approval-required call in a saturated runtime is treated as denied (fail
   *  closed) instead of opening new requests unboundedly. Reset on setRuntime. */
  deniedSaturated: boolean;
}

/** Unconsumed grants expire so a never-retried approval can't linger. */
const GRANT_TTL_MS = 10 * 60 * 1000; // 10 min
/** Hard caps so a worker minting endless distinct inputs can't grow memory. */
const MAX_PENDING_PER_AGENT = 50;
/** Cap on RESOLVED (granted/consumed/denied) approval records retained per agent
 *  — oldest are pruned once exceeded, so a long-lived worker's map can't grow
 *  without bound (Codex P2-1). Pending records are never pruned (they're the
 *  live work) and are separately capped by MAX_PENDING_PER_AGENT. */
const MAX_RESOLVED_PER_AGENT = 100;
/** Cap on runtime-scoped denial tombstones per agent. Beyond this we set a
 *  fail-closed saturation flag so the exact-call denials stay effective without
 *  the set growing forever. */
const MAX_DENIALS_PER_AGENT = 500;
/** Cap on LIVE one-shot grants per agent. A grant is a short-lived (GRANT_TTL_MS)
 *  authorization; it should be consumed almost immediately by the resteered
 *  worker. We sweep expired grants before every install, and if the live set is
 *  still at the cap we refuse to grant (the human's approve is reported as failed
 *  and the request stays pending) rather than evict an unexpired grant. This
 *  bounds total retained approval memory — grants were previously uncapped
 *  (Codex R2 P2-1). */
const MAX_GRANTS_PER_AGENT = 100;

export class ControlRegistry {
  private readonly map = new Map<string, AgentControl>();
  private reqSeq = 0;

  private ensure(id: string): AgentControl {
    let c = this.map.get(id);
    if (!c) {
      c = {
        paused: false,
        halted: false,
        autoDeliveryPaused: false,
        gatedTools: new Set(),
        steerQueue: [],
        approvalTools: new Set(),
        runtimeId: '',
        unattended: false,
        approvals: new Map(),
        approvalKeyToId: new Map(),
        grants: new Map(),
        denials: new Set(),
        deniedSaturated: false
      };
      this.map.set(id, c);
    }
    return c;
  }

  private newRequestId(): string {
    // Opaque + unique: monotonic seq + time + random. Never derived from input.
    return `apr_${(++this.reqSeq).toString(36)}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  private static approvalKey(runtimeId: string, tool: string, inputHash: string): string {
    return `${runtimeId}|${tool}|${inputHash}`;
  }

  // ─── Operator actions (wired to IPC) ───────────────────────────────────────

  pause(id: string, on: boolean): void { this.ensure(id).paused = on; }
  pauseAutoDelivery(id: string, on: boolean): void {
    this.ensure(id).autoDeliveryPaused = on;
  }
  replaceAutoDeliveryPauses(ids: Iterable<string>): void {
    const paused = new Set(ids);
    for (const [id, control] of this.map) {
      control.autoDeliveryPaused = paused.has(id);
    }
    for (const id of paused) this.ensure(id).autoDeliveryPaused = true;
  }
  gateTool(id: string, tool: string, on: boolean): void {
    const c = this.ensure(id);
    if (on) c.gatedTools.add(tool); else c.gatedTools.delete(tool);
  }
  steer(id: string, text: string): void {
    const t = text.trim();
    if (t) this.ensure(id).steerQueue.push(t.slice(0, 10000)); // hook additionalContext cap
  }
  /** Request a graceful stop at the next hook boundary. */
  halt(id: string): void { this.ensure(id).halted = true; }
  /** Drop all queued-but-undelivered steer notes (e.g. closing time cancelled
   *  before a busy agent's next hook boundary consumed the instruction). */
  clearSteers(id: string): void { const c = this.map.get(id); if (c) c.steerQueue.length = 0; }
  /** Clear pause + halt (lets a paused/halted agent run again). Keeps gates. */
  resume(id: string): void { const c = this.ensure(id); c.paused = false; c.halted = false; }

  // ─── Approval gate (Feature A) ─────────────────────────────────────────────

  /**
   * (Re)seed an agent's runtime for the approval gate — called at spawn/respawn.
   * A NEW runtimeId invalidates every prior grant/tombstone/pending request for
   * this agent (a fresh process can't inherit a stale decision). `unattended`
   * records whether THIS spawn ran in bypass/auto mode (the gate only applies to
   * unattended runs). `tools` is the effective approval policy (global ∪ project).
   */
  setRuntime(id: string, runtimeId: string, unattended: boolean, tools: Iterable<string>): void {
    const c = this.ensure(id);
    c.runtimeId = runtimeId;
    c.unattended = unattended;
    c.approvalTools = new Set(Array.from(tools).map((t) => t.trim()).filter(Boolean));
    // A new runtime starts clean — no carried-over decisions.
    c.approvals.clear();
    c.approvalKeyToId.clear();
    c.grants.clear();
    c.denials.clear();
    c.deniedSaturated = false;
  }

  /** Sweep expired one-shot grants (called opportunistically on the hot paths so
   *  a never-retried approval can't linger past its TTL). A grant is expired the
   *  instant it reaches its expiry epoch (`<= now`) — conventional TTL semantics. */
  private sweepGrants(c: AgentControl, now: number): void {
    for (const [k, exp] of c.grants) if (exp <= now) c.grants.delete(k);
  }

  /** Bound retained RESOLVED (granted/consumed/denied) records: prune the oldest
   *  resolved entries once past the cap. Pending records are always kept. */
  private pruneResolved(c: AgentControl): void {
    let resolved = 0;
    for (const st of c.approvals.values()) if (st.status !== 'pending') resolved++;
    if (resolved <= MAX_RESOLVED_PER_AGENT) return;
    // Iteration order is insertion order → oldest resolved first.
    let toDrop = resolved - MAX_RESOLVED_PER_AGENT;
    for (const [rid, st] of c.approvals) {
      if (toDrop <= 0) break;
      if (st.status === 'pending') continue;
      c.approvals.delete(rid);
      toDrop--;
    }
  }

  /** True when this tool currently requires human approval for this agent AND the
   *  agent is an unattended run (the only case the gate applies to). */
  approvalRequired(id: string, tool: string): boolean {
    const c = this.map.get(id);
    if (!c || !c.unattended || !c.runtimeId) return false;
    return !!tool && c.approvalTools.has(tool);
  }

  /** Whether a hook payload's runtime id matches the agent's CURRENT runtime. A
   *  hook that carries no runtime id, or a STALE one (a delayed shim from a prior
   *  spawn, or a second PTY sharing the agent id), does NOT match — the caller
   *  fails closed (deny) rather than acting on the wrong runtime (Codex P1-4). */
  runtimeMatches(id: string, runtimeId: string | null | undefined): boolean {
    const c = this.map.get(id);
    if (!c || !c.runtimeId) return false;
    return typeof runtimeId === 'string' && runtimeId === c.runtimeId;
  }

  /**
   * Try to CONSUME a one-shot grant for this exact call. Returns true (and the
   * grant is spent) only if a non-expired grant exists for (runtime,tool,hash).
   * Expired grants are swept. Never consumes across a runtime change.
   */
  takeGrant(id: string, tool: string, inputHash: string, now = Date.now()): boolean {
    const c = this.map.get(id);
    if (!c || !c.runtimeId) return false;
    this.sweepGrants(c, now); // opportunistic global expiry sweep
    const key = ControlRegistry.approvalKey(c.runtimeId, tool, inputHash);
    const exp = c.grants.get(key);
    if (exp === undefined) return false;
    c.grants.delete(key);
    if (exp <= now) return false; // expired — treated as no grant
    return true;
  }

  /** True when this agent's denial set is saturated (too many distinct denied
   *  calls this runtime). The hook treats an approval-required call as denied
   *  without opening a new request — fail closed, bounded memory (Codex P2-1). */
  isDenialSaturated(id: string): boolean {
    return this.map.get(id)?.deniedSaturated ?? false;
  }

  /** Whether this exact call was already denied for the current runtime (so the
   *  hook returns the standing denial WITHOUT reopening a request or notifying). */
  isDenied(id: string, tool: string, inputHash: string): boolean {
    const c = this.map.get(id);
    if (!c || !c.runtimeId) return false;
    // A saturated runtime fails closed for EVERY approval-required call.
    if (c.deniedSaturated) return true;
    return c.denials.has(ControlRegistry.approvalKey(c.runtimeId, tool, inputHash));
  }

  /**
   * Open (or find the existing) pending approval for an exact call. Idempotent on
   * the (runtime,tool,hash) dedupe key: a repeat of the same pending call returns
   * the same request with `created:false` (so the caller can skip re-notifying).
   * Returns null when the per-agent pending cap is hit (caller should still deny).
   */
  openApproval(
    id: string,
    tool: string,
    inputHash: string,
    preview: string,
    fullInput: { json: string; truncated: boolean } = { json: preview, truncated: false },
    now = Date.now()
  ): { request: PendingApproval; created: boolean } | null {
    const c = this.ensure(id);
    if (!c.runtimeId) return null;
    const key = ControlRegistry.approvalKey(c.runtimeId, tool, inputHash);
    const existingId = c.approvalKeyToId.get(key);
    if (existingId) {
      const st = c.approvals.get(existingId);
      if (st && st.status === 'pending') return { request: st.request, created: false };
    }
    // Count only still-pending requests toward the cap.
    let pending = 0;
    for (const st of c.approvals.values()) if (st.status === 'pending') pending++;
    if (pending >= MAX_PENDING_PER_AGENT) return null;
    const request: PendingApproval = {
      requestId: this.newRequestId(),
      agentId: id,
      runtimeId: c.runtimeId,
      tool,
      inputHash,
      preview: preview.slice(0, 4000),
      fullInputJson: fullInput.json,
      fullInputTruncated: fullInput.truncated,
      createdAt: now
    };
    c.approvals.set(request.requestId, { request, status: 'pending' });
    c.approvalKeyToId.set(key, request.requestId);
    return { request, created: true };
  }

  /**
   * APPROVE a pending request (atomic pending→granted). Installs a one-shot grant
   * for the exact call bound to the request's runtime. Only succeeds from
   * `pending` (a second window gets already-resolved and no grant is installed).
   * Refuses if the agent's runtime has since changed.
   */
  grantOnce(id: string, requestId: string, now = Date.now()): ApprovalOutcome {
    const c = this.map.get(id);
    if (!c) return { ok: false, reason: 'not-found' };
    const st = c.approvals.get(requestId);
    if (!st) return { ok: false, reason: 'not-found' };
    if (st.status !== 'pending') return { ok: false, reason: 'already-resolved' };
    if (st.request.runtimeId !== c.runtimeId) return { ok: false, reason: 'runtime-ended' };
    const key = ControlRegistry.approvalKey(st.request.runtimeId, st.request.tool, st.request.inputHash);
    // Bound live grants: sweep expired first, and if we're still at the cap for a
    // grant we'd actually be ADDING (not refreshing an existing key), refuse and
    // leave the request pending rather than evict a valid unexpired grant.
    this.sweepGrants(c, now);
    if (!c.grants.has(key) && c.grants.size >= MAX_GRANTS_PER_AGENT) {
      return { ok: false, reason: 'grants-full' };
    }
    st.status = 'granted';
    c.grants.set(key, now + GRANT_TTL_MS);
    c.approvalKeyToId.delete(key); // allow a future re-request after this grant is used
    this.pruneResolved(c);
    return { ok: true, agentId: id, runtimeId: st.request.runtimeId, tool: st.request.tool };
  }

  /**
   * DENY a pending request (atomic pending→denied). Leaves a runtime-scoped
   * tombstone so the exact call stays denied without reopening/renotifying. Only
   * succeeds from `pending`.
   */
  denyApproval(id: string, requestId: string): ApprovalOutcome {
    const c = this.map.get(id);
    if (!c) return { ok: false, reason: 'not-found' };
    const st = c.approvals.get(requestId);
    if (!st) return { ok: false, reason: 'not-found' };
    if (st.status !== 'pending') return { ok: false, reason: 'already-resolved' };
    if (st.request.runtimeId !== c.runtimeId) return { ok: false, reason: 'runtime-ended' };
    st.status = 'denied';
    const key = ControlRegistry.approvalKey(st.request.runtimeId, st.request.tool, st.request.inputHash);
    if (c.denials.size >= MAX_DENIALS_PER_AGENT) {
      // Saturated: stop growing the set; the runtime now fails closed for any
      // approval-required call (bounded memory, still safe — Codex P2-1).
      c.deniedSaturated = true;
    } else {
      c.denials.add(key);
    }
    // Keep approvalKeyToId pointing here so a retry maps to the denied request
    // (isDenied short-circuits before openApproval, so it won't reopen).
    this.pruneResolved(c);
    return { ok: true, agentId: id, runtimeId: st.request.runtimeId, tool: st.request.tool };
  }

  /** All still-pending approvals across all agents (for the renderer board). */
  listPendingApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const c of this.map.values()) {
      for (const st of c.approvals.values()) {
        if (st.status === 'pending') out.push(st.request);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Look up a still-PENDING request by (agent, requestId) — MAIN-ONLY, used by
   *  the native confirmation to render the exact full input before granting. */
  getPendingApproval(id: string, requestId: string): PendingApproval | null {
    const st = this.map.get(id)?.approvals.get(requestId);
    return st && st.status === 'pending' ? st.request : null;
  }

  /** Drop ALL state for an agent (call on PTY teardown so a dead agent can't leak
   *  pending requests, grants, or tombstones into a future respawn). */
  forgetAgent(id: string): void { this.map.delete(id); }

  /** Drop an agent's control state ONLY if its CURRENT runtime still matches the
   *  given id. A stale PTY exiting after a newer spawn re-seeded the same agent id
   *  passes its OWN (now superseded) runtime and is correctly a no-op, so it can't
   *  wipe the live worker's gate (Codex R2 P1-4 ABA). */
  forgetAgentIfRuntime(id: string, runtimeId: string): void {
    const c = this.map.get(id);
    if (c && c.runtimeId === runtimeId) this.map.delete(id);
  }

  // ─── Reads (used by HookServer) ────────────────────────────────────────────

  shouldHalt(id: string): boolean { return this.map.get(id)?.halted ?? false; }
  isAutoDeliveryPaused(id: string): boolean {
    return this.map.get(id)?.autoDeliveryPaused ?? false;
  }

  /** Whether a tool call should be denied (paused agent, or this tool gated). */
  toolDecision(id: string, tool: string): { deny: boolean; reason?: string } {
    const c = this.map.get(id);
    if (!c) return { deny: false };
    if (c.paused) return { deny: true, reason: 'Paused by operator — resume from the floor to continue.' };
    if (tool && c.gatedTools.has(tool)) return { deny: true, reason: `Tool ${tool} is gated by the operator.` };
    return { deny: false };
  }

  /** Dequeue one pending steer note for delivery, or undefined. */
  takeSteer(id: string): string | undefined { return this.map.get(id)?.steerQueue.shift(); }

  snapshot(id: string): AgentControlSnapshot {
    const c = this.map.get(id);
    let pendingApprovals = 0;
    if (c) for (const st of c.approvals.values()) if (st.status === 'pending') pendingApprovals++;
    return {
      paused: c?.paused ?? false,
      halted: c?.halted ?? false,
      autoDeliveryPaused: c?.autoDeliveryPaused ?? false,
      gatedTools: c ? Array.from(c.gatedTools) : [],
      pendingSteers: c?.steerQueue.length ?? 0,
      approvalTools: c ? Array.from(c.approvalTools) : [],
      pendingApprovals
    };
  }
}
