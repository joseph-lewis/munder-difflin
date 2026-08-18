/**
 * Verification-bookend RUNNER — gathers the raw facts a `classifyVerification`
 * (reviewGate.ts) call turns into an outcome. Deliberately Electron-free (no
 * `app`, no `dialog`) so it is unit-testable against a real temp git repo.
 *
 * What it does, in order (Codex plan review — the ordering is load-bearing):
 *   1. Confirm the worktree root is the top level of a git work tree AND matches
 *      the caller's expected root (an agent+project mismatch or a non-git cwd is
 *      an infra failure, never a silent pass).
 *   2. Read HEAD + porcelain status BEFORE running anything (already-dirty tree /
 *      unreadable status short-circuits — see the classifier precedence).
 *   3. Run the project's verify command via an EXPLICIT shell with a SINGLE
 *      trusted argument (never interpolating task text / paths / branch names),
 *      a scrubbed environment (no API keys / broker tokens forwarded), its own
 *      process group, a hard wall-clock timeout that kills the whole tree, stdin
 *      ignored, and bounded output (a tail is retained; the rest is dropped).
 *   4. Read HEAD + porcelain status AFTER (drift / post-dirtiness detection).
 *
 * SECURITY: this executes an INTENTIONAL, user-configured shell command with the
 * user's privileges. It is NOT a sandbox. The trust boundary is enforced at the
 * CONFIG layer (projects.ts validation + trusted-window-only upsert + native
 * confirm on change); this module only makes execution BOUNDED and HONEST.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';

/** Same structured facts the classifier consumes (re-declared to avoid importing
 *  the whole reviewGate surface into a leaf module; kept in sync by the compiler
 *  via the VerificationFacts import at the call site in index.ts). */
export interface RunnerFacts {
  hasCommand: boolean;
  cleanBefore: boolean | null;
  exit?:
    | { kind: 'exited'; code: number }
    | { kind: 'signal'; signal: string }
    | { kind: 'timeout' }
    | { kind: 'spawn-error' };
  cleanAfter?: boolean | null;
  headBefore?: string | null;
  headAfter?: string | null;
  /** Bounded tail of combined stdout+stderr (for a small fenced UI excerpt). */
  outputTail?: string;
  /** True when outputTail was truncated (more output was produced than kept). */
  outputTruncated?: boolean;
  /** Wall-clock duration of the command (ms), when it ran. */
  durationMs?: number;
}

export interface VerifyRunOptions {
  /** Absolute worktree root to run in (must be the git top level). */
  cwd: string;
  /** The verify command, or undefined/'' for "no command" (still reads clean state). */
  command: string | undefined;
  /** Hard wall-clock timeout for the command (ms). */
  timeoutMs: number;
  /** Max bytes of combined output to BUFFER before we stop appending to the tail. */
  maxOutputBytes?: number;
  /** Max bytes of the tail we RETAIN for the UI excerpt. */
  maxTailBytes?: number;
  /** Deadline for each git status/HEAD read (ms). */
  gitReadTimeoutMs?: number;
  /** PATH the verify command should run with (login-shell PATH from the wiring). When
   *  omitted, the inherited/scrubbed PATH is used (fine in tests / when already rich). */
  resolvedPath?: string;
}

const DEFAULTS = {
  maxOutputBytes: 256 * 1024, // stop buffering after 256 KiB (we only keep a tail)
  maxTailBytes: 8 * 1024,     // keep the last 8 KiB for a fenced excerpt
  gitReadTimeoutMs: 8_000
};

/** Run one git subcommand, bounded, read-only-safe. Mirrors the hardening in
 *  progressFingerprint.ts: no shell, optional-locks off, pager/external-diff/
 *  textconv disabled, terminal prompts off. Resolves the trimmed stdout or null. */
function gitRead(cwd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('git', ['--no-optional-locks', ...args], {
        cwd,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_PAGER: 'cat',
          GIT_EXTERNAL_DIFF: '',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0'
        },
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch { resolve(null); return; }
    const chunks: Buffer[] = [];
    let total = 0;
    let bad = false;
    const timer = setTimeout(() => { bad = true; try { proc.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    proc.stdout?.on('data', (d: Buffer) => {
      total += d.length;
      if (total > 1_000_000) { bad = true; try { proc.kill('SIGKILL'); } catch { /* gone */ } return; }
      chunks.push(d);
    });
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (bad || code !== 0) { resolve(null); return; }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

/** HEAD sha, or null if unreadable (unborn branch / not a repo). */
async function readHead(cwd: string, timeoutMs: number): Promise<string | null> {
  const out = await gitRead(cwd, ['rev-parse', 'HEAD'], timeoutMs);
  const sha = out?.trim();
  return sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

/** git top level for cwd (canonical), or null if cwd is not inside a work tree. */
async function readTopLevel(cwd: string, timeoutMs: number): Promise<string | null> {
  const out = await gitRead(cwd, ['rev-parse', '--show-toplevel'], timeoutMs);
  const top = out?.trim();
  return top || null;
}

/**
 * Porcelain-clean check. Uses porcelain=v1 -z with untracked=all and no
 * submodule ignoring, per Codex plan review: untracked files ARE incomplete work
 * we want to catch; ignored files are already excluded by git. Returns:
 *   true  → clean (no output)
 *   false → dirty (any porcelain record)
 *   null  → could not read (treated as infra by the classifier).
 */
async function readClean(cwd: string, timeoutMs: number): Promise<boolean | null> {
  const out = await gitRead(
    cwd,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    timeoutMs
  );
  if (out === null) return null;
  // Any non-empty record (split on NUL) means the tree is dirty.
  return out.split('\0').every((r) => r.length === 0);
}

/** The env the verify command runs with: a MINIMAL, SCRUBBED copy. We forward the
 *  platform essentials (PATH/HOME/temp/locale/shell) and CI markers, and DROP any
 *  variable whose name looks like a secret/token/key or a known broker/provider
 *  credential — the verify command must not be able to exfiltrate or (ab)use the
 *  harness's credentials. Non-secret build vars are dropped too (least authority);
 *  a project needing one should set it inside its own script. */
export function buildVerifyEnv(
  source: NodeJS.ProcessEnv = process.env,
  pathOverride?: string
): NodeJS.ProcessEnv {
  const ALLOW = new Set([
    'PATH', 'Path', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE',
    'TMPDIR', 'TEMP', 'TMP', 'TERM', 'TZ',
    // Windows platform essentials:
    'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec',
    'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
    'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramData', 'USERPROFILE',
    'HOMEDRIVE', 'HOMEPATH'
  ]);
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (ALLOW.has(k)) out[k] = v;
  }
  // PATH: a packaged macOS app launched from Finder inherits a MINIMAL PATH that
  // lacks nvm/asdf/homebrew tool dirs, so `npm test` would exit 127 and be
  // misclassified as a worker test failure (review round-2 P1). The wiring passes
  // the LOGIN-SHELL PATH (shellEnv.userShellPath) so the command sees the same
  // toolchain the user does. We still scrub everything else.
  if (pathOverride && pathOverride.trim()) {
    // Windows env keys are CASE-INSENSITIVE: we copied both 'PATH' and 'Path' above,
    // so setting only one leaves a duplicate whose (inherited) value may win (review
    // round-2). Delete EVERY case-insensitive PATH key, then install exactly one.
    for (const k of Object.keys(out)) {
      if (k.toLowerCase() === 'path') delete out[k];
    }
    out[process.platform === 'win32' ? 'Path' : 'PATH'] = pathOverride;
  }
  // Standard non-interactive / CI markers so test tooling doesn't prompt or watch.
  out.CI = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  out.NO_COLOR = '1';
  return out;
}

/** Choose the platform shell + the flag that runs a single command string. */
function shellInvocation(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    return { file: comspec, args: ['/d', '/s', '/c', command] };
  }
  return { file: '/bin/sh', args: ['-c', command] };
}

/**
 * Run the verify command in `cwd`, bounded. Never rejects — all failure modes map
 * to a structured `exit` fact. Detaches into its own process group so a timeout
 * kills the WHOLE tree (test runners spawn children), ignores stdin, and keeps
 * only a bounded output tail.
 */
function runCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  maxOutputBytes: number,
  maxTailBytes: number,
  resolvedPath?: string
): Promise<{ exit: NonNullable<RunnerFacts['exit']>; outputTail: string; outputTruncated: boolean; durationMs: number }> {
  return new Promise((resolve) => {
    const { file, args } = shellInvocation(command);
    const started = Date.now();
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(file, args, {
        cwd,
        env: buildVerifyEnv(process.env, resolvedPath),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32', // own process group on POSIX
        windowsHide: true
      });
    } catch {
      resolve({ exit: { kind: 'spawn-error' }, outputTail: '', outputTruncated: false, durationMs: Date.now() - started });
      return;
    }

    // Bounded output: append to a ring-ish tail; once we've seen more than
    // maxOutputBytes we stop buffering entirely (we only ever surface a small tail).
    let seen = 0;
    let truncated = false;
    const tailChunks: Buffer[] = [];
    let tailBytes = 0;
    const absorb = (d: Buffer): void => {
      seen += d.length;
      if (seen > maxOutputBytes) truncated = true;
      // Keep only the last maxTailBytes across chunks.
      tailChunks.push(d);
      tailBytes += d.length;
      while (tailBytes > maxTailBytes && tailChunks.length > 1) {
        const dropped = tailChunks.shift();
        tailBytes -= dropped ? dropped.length : 0;
        truncated = true;
      }
    };
    proc.stdout?.on('data', absorb);
    proc.stderr?.on('data', absorb);

    let timedOut = false;
    let settled = false;
    const killTree = (): void => {
      try {
        if (process.platform === 'win32') {
          // proc.kill() only terminates cmd.exe, NOT the npm/test descendants it
          // spawned — they keep running and hold the pipes open, so the promise
          // would hang past the timeout (review P1). taskkill /T kills the whole
          // tree by PID; /F forces it. Best-effort; fall back to a direct kill.
          if (typeof proc.pid === 'number') {
            try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); }
            catch { proc.kill('SIGKILL'); }
          } else {
            proc.kill('SIGKILL');
          }
          return;
        }
        // POSIX: negative pid signals the whole process GROUP (we spawned detached).
        if (typeof proc.pid === 'number') { try { process.kill(-proc.pid, 'SIGKILL'); } catch { proc.kill('SIGKILL'); } }
      } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);

    const finish = (exit: NonNullable<RunnerFacts['exit']>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Byte-precise tail: concat then slice. A SINGLE chunk larger than maxTailBytes
      // (or the retained chunks summing over it after the ring-drop kept the last one)
      // gets sliced HERE — that also drops data, so flag truncation even if the
      // per-chunk absorb() thresholds never tripped (review round-2 P3). Slicing on the
      // utf8 STRING can split a multibyte char, but that's a display nicety on an
      // already-truncated tail; the truncation FLAG is what callers key off.
      let tail = Buffer.concat(tailChunks).toString('utf8');
      if (tail.length > maxTailBytes) { tail = tail.slice(tail.length - maxTailBytes); truncated = true; }
      resolve({ exit, outputTail: redactSecrets(tail), outputTruncated: truncated, durationMs: Date.now() - started });
    };

    proc.on('error', () => finish({ kind: 'spawn-error' }));
    proc.on('close', (code, signal) => {
      if (timedOut) { finish({ kind: 'timeout' }); return; }
      if (signal) { finish({ kind: 'signal', signal: String(signal) }); return; }
      finish({ kind: 'exited', code: typeof code === 'number' ? code : 1 });
    });
  });
}

/** Best-effort redaction of common credential shapes from the retained output tail
 *  (it may be relayed to an agent / rendered). Not exhaustive — the primary control
 *  is the scrubbed ENV; this just avoids echoing an obvious leaked token. */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    // key=value / KEY: value where the key looks secret-ish
    .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization|bearer|client[_-]?secret)\s*[:=]\s*)(\S+)/gi, '$1[redacted]')
    // long opaque tokens (sk-..., ghp_..., xoxb-..., AWS AKIA..., JWTs)
    .replace(/\b(sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[redacted]');
}

/**
 * Gather verification facts for a worktree. Enforces the worktree identity guard
 * (top level must exist AND match `expectedRoot` when provided) before running
 * anything. Never throws.
 */
export async function runVerification(
  opts: VerifyRunOptions & { expectedRoot?: string }
): Promise<RunnerFacts> {
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULTS.maxOutputBytes;
  const maxTailBytes = opts.maxTailBytes ?? DEFAULTS.maxTailBytes;
  const gitReadTimeoutMs = opts.gitReadTimeoutMs ?? DEFAULTS.gitReadTimeoutMs;
  const command = (opts.command ?? '').trim();
  const hasCommand = command.length > 0;

  // (1) Worktree identity: cwd must be the git top level, and (when given) match
  //     the expected root. A mismatch/non-git cwd is an infra failure — we DO NOT
  //     run an arbitrary command in an unexpected directory.
  const top = await readTopLevel(opts.cwd, gitReadTimeoutMs);
  if (!top) return { hasCommand, cleanBefore: null };
  if (opts.expectedRoot) {
    // The DISCOVERED git top level must BE the expected worktree root (review P2).
    // Comparing cwd instead let a cwd that sits in a SUBDIRECTORY of another repo
    // pass (top would be that other repo's root) — so we bind strictly to `top`.
    // realpath both sides so a /var → /private/var symlink (macOS) or a trailing
    // separator doesn't produce a false mismatch.
    const canon = (p: string): string => { try { return realpathSync(p); } catch { return p.replace(/[/\\]+$/, ''); } };
    if (canon(top) !== canon(opts.expectedRoot)) {
      return { hasCommand, cleanBefore: null };
    }
  }

  // (2) Pre-state.
  const headBefore = await readHead(top, gitReadTimeoutMs);
  const cleanBefore = await readClean(top, gitReadTimeoutMs);
  if (cleanBefore === null) return { hasCommand, cleanBefore: null, headBefore };
  if (cleanBefore === false) return { hasCommand, cleanBefore: false, headBefore }; // dirty → classifier short-circuits
  if (!hasCommand) return { hasCommand: false, cleanBefore: true, headBefore }; // no-command → classifier

  // (3) Run the command in the verified top level.
  const run = await runCommand(top, command, opts.timeoutMs, maxOutputBytes, maxTailBytes, opts.resolvedPath);

  // (4) Post-state.
  const headAfter = await readHead(top, gitReadTimeoutMs);
  const cleanAfter = await readClean(top, gitReadTimeoutMs);

  return {
    hasCommand: true,
    cleanBefore: true,
    exit: run.exit,
    cleanAfter,
    headBefore,
    headAfter,
    outputTail: run.outputTail,
    outputTruncated: run.outputTruncated,
    durationMs: run.durationMs
  };
}

/** Facts from a CHEAP worktree-clean probe (no command execution). Used at reviewer-
 *  PASS acceptance time to catch a worktree that a worker dirtied AFTER verification
 *  passed but BEFORE the reviewer's PASS landed (review P1 — dirt doesn't move HEAD,
 *  so the head guard alone can't see it). Never throws. */
export interface RecheckFacts {
  /** 'clean' | 'dirty' | 'infra' — infra ⇒ status/HEAD/context unreadable. */
  kind: 'clean' | 'dirty' | 'infra';
  /** Current HEAD sha when readable (used to reconfirm no drift at accept time). */
  headSha?: string | null;
  /** Short machine reason for a dirty/infra classification. */
  reason?: string;
}

/**
 * Read-only worktree-clean probe, mirroring runVerification's identity guard +
 * porcelain check but WITHOUT running any command, touching the suite cache, or the
 * concurrency counter. Separate function (Codex review guidance) so it can never
 * interact with the run pipeline.
 */
export async function recheckWorktreeClean(
  opts: { cwd: string; expectedRoot?: string; gitReadTimeoutMs?: number }
): Promise<RecheckFacts> {
  const gitReadTimeoutMs = opts.gitReadTimeoutMs ?? DEFAULTS.gitReadTimeoutMs;
  const top = await readTopLevel(opts.cwd, gitReadTimeoutMs);
  if (!top) return { kind: 'infra', reason: 'not_a_worktree' };
  if (opts.expectedRoot) {
    const canon = (p: string): string => { try { return realpathSync(p); } catch { return p.replace(/[/\\]+$/, ''); } };
    if (canon(top) !== canon(opts.expectedRoot)) return { kind: 'infra', reason: 'worktree_identity_mismatch' };
  }
  // Read HEAD BEFORE and AFTER status (review round-2 P1). A clean/dirty verdict is
  // only trustworthy if we know EXACTLY which commit it describes: if HEAD is
  // unreadable, or a commit lands between the two reads (headBefore !== headAfter),
  // the porcelain result is bound to an ambiguous/stale tree — the callers' drift
  // guards key off a truthy headSha, so returning clean+null-head there would fail
  // OPEN. Treat any of those as INFRA (park + escalate, never accept).
  const headBefore = await readHead(top, gitReadTimeoutMs);
  const clean = await readClean(top, gitReadTimeoutMs);
  const headAfter = await readHead(top, gitReadTimeoutMs);
  if (clean === null) return { kind: 'infra', headSha: headAfter, reason: 'status_unreadable' };
  if (!headBefore || !headAfter) return { kind: 'infra', headSha: headAfter, reason: 'head_unreadable' };
  if (headBefore !== headAfter) return { kind: 'infra', headSha: headAfter, reason: 'head_moved_during_probe' };
  return { kind: clean ? 'clean' : 'dirty', headSha: headAfter, reason: clean ? 'clean' : 'dirty_after_verify' };
}
