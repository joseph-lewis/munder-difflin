// gitBrokerRunner.ts — the hardened git/gh command runner for the git broker.
//
// This is the ONLY place the broker shells out to real `git`/`gh` with the
// USER's credentials. Every invocation:
//   * uses an ABSOLUTE resolved executable (never PATH-relative — the agent's
//     PATH has a deny shim; the broker must reach the real binary);
//   * runs with `shell:false` and a FIXED argv (no string interpolation → no
//     shell/argv injection);
//   * runs in a DEDICATED cwd (never the agent checkout);
//   * runs with a CLEAN auth env that PRESERVES the user's real gh/git auth
//     (HOME, GH_CONFIG_DIR, GH_TOKEN if present) and STRIPS the agent deny env;
//   * passes untrusted bodies on STDIN (never as argv), with a size cap;
//   * caps stdout/stderr, applies a timeout, and returns SANITIZED errors (raw
//     gh/git stderr can echo a URL/token — never surfaced to the agent).
//
// electron-free + dependency-injected (resolveExe, authEnv) so it is unit-
// testable with fake git/gh executables that record cwd/argv/env/stdin.

import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1 * 1024 * 1024; // 1 MB stdout/stderr cap
const MAX_STDIN_BYTES = 256 * 1024;        // 256 KB body cap (titles/bodies)

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  /** Sanitized, truncated stderr — safe to surface to the agent. */
  stderr: string;
  timedOut?: boolean;
  error?: string;
}

export interface RunSpec {
  /** 'git' | 'gh' — resolved to an absolute path by resolveExe. */
  tool: 'git' | 'gh';
  /** Fixed argv (already validated by the caller — no user strings as flags). */
  args: string[];
  /** Working directory (dedicated; never the agent checkout for writes). */
  cwd: string;
  /** Optional untrusted body written to STDIN (e.g. a PR/comment body). Capped. */
  stdin?: string;
  /** Extra env layered over the clean auth env (e.g. GIT_CONFIG_COUNT pins). */
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
}

export interface RunnerDeps {
  /** Resolve the absolute path of `git`/`gh` in the MAIN process (not agent PATH). */
  resolveExe: (tool: 'git' | 'gh') => string | null;
  /** Build the clean env that preserves the user's real gh/git auth and strips
   *  the agent deny env + any injected GIT_CONFIG_*. Called once per run. */
  authEnv: () => Record<string, string>;
}

/** Strip anything that looks like a secret/URL-embedded credential from a stderr
 *  line before it is surfaced. Conservative: redact token-like blobs and
 *  userinfo in URLs. */
export function sanitizeStderr(raw: string): string {
  let s = raw;
  // https://user:token@host → https://***@host
  s = s.replace(/(https?:\/\/)[^/@\s]*@/gi, '$1***@');
  // GitHub token shapes (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_, fine-grained)
  s = s.replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '***');
  // Long opaque bearer-ish blobs
  s = s.replace(/\bBearer\s+[A-Za-z0-9._-]{20,}/gi, 'Bearer ***');
  if (s.length > 4000) s = s.slice(0, 4000) + '…';
  return s.trim();
}

/** Run one git/gh command per the spec. Never throws; returns a RunResult. */
export function runTool(spec: RunSpec, deps: RunnerDeps): Promise<RunResult> {
  return new Promise((resolve) => {
    const exe = deps.resolveExe(spec.tool);
    if (!exe) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: `${spec.tool} not found` });
      return;
    }
    if (spec.stdin && Buffer.byteLength(spec.stdin, 'utf8') > MAX_STDIN_BYTES) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: 'stdin body too large' });
      return;
    }
    const env = { ...deps.authEnv(), ...(spec.extraEnv ?? {}) };
    let proc;
    try {
      proc = spawn(exe, spec.args, {
        cwd: spec.cwd,
        env,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (e) {
      resolve({ ok: false, code: null, stdout: '', stderr: '', error: e instanceof Error ? e.message : String(e) });
      return;
    }

    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let done = false;
    let timedOut = false;

    const finish = (r: RunResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }, spec.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    proc.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes <= MAX_OUTPUT_BYTES) stdout += d.toString('utf8');
    });
    proc.stderr.on('data', (d: Buffer) => {
      errBytes += d.length;
      if (errBytes <= MAX_OUTPUT_BYTES) stderr += d.toString('utf8');
    });
    proc.on('error', (e) => finish({ ok: false, code: null, stdout, stderr: sanitizeStderr(stderr), error: e.message }));
    proc.on('close', (code) => {
      finish({
        ok: code === 0 && !timedOut,
        code,
        stdout,
        stderr: sanitizeStderr(stderr),
        timedOut,
        error: timedOut ? 'timed out' : undefined
      });
    });

    // Feed the untrusted body via stdin, then close it.
    try {
      if (spec.stdin) proc.stdin.write(spec.stdin);
      proc.stdin.end();
    } catch { /* the close handler will report the failure */ }
  });
}
