/**
 * Progress fingerprint — Homer-style mutation-aware stall detection, ADAPTED to
 * munder-difflin's existing circuit breaker.
 *
 * The breaker already trips on repeated-identical-tool, error storms, token
 * velocity, and an mtime-based "no-progress" signal. But a worker that keeps
 * ATTEMPTING mutations with VARIED commands (so the same-tool arm never fires)
 * while the working tree never actually changes — the classic spiral/wander —
 * looks "active" (fresh tool spans, touched files) and slips through. Homer
 * catches this with a git-content fingerprint: if the tree fingerprint is
 * unchanged across N mutation-bearing rounds, that's a real stall.
 *
 * This module owns ONLY the measurement + observation reduction. It:
 *   - records repo-scoped mutation ATTEMPTS (fed from PostToolUse) as a monotonic
 *     per-agent generation counter (race-safe: the beat captures a generation,
 *     runs async git, then consumes exactly that generation);
 *   - samples a bounded git-content fingerprint per worktree ASYNCHRONOUSLY
 *     (never spawnSync — the Electron main process shares the hook socket / UI);
 *   - reduces (previousFp, nowFp, mutationAttempted) into a `RepoProgress`
 *     observation the breaker consumes.
 *
 * It NEVER decides policy or kills anything — the breaker owns the ladder. When
 * it cannot measure (non-git cwd, git error, timeout, caps exceeded) it reports
 * `unknown`, and the caller falls back to the legacy mtime/span signal so
 * behaviour is never WORSE than before this module existed.
 *
 * Hardening (per Codex xhigh plan review): async spawn with a strict deadline;
 * GIT_OPTIONAL_LOCKS=0 (never refresh/lock the index as a side effect); pager /
 * external-diff / textconv disabled; bounded stdout; file-count + byte + wall
 * caps → `unknown` rather than a truncated "valid" fingerprint; single-flight per
 * root within a beat; state keyed by (agentId, runtimeId) so a stale teardown
 * can't wipe a newer session that reused an agent id.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, lstat, readlink } from 'node:fs/promises';
import { isAbsolute, resolve as resolvePath } from 'node:path';

/** The observation the breaker consumes for the mutation-stall arm. */
export type RepoProgress =
  | 'unknown'                    // could not measure — defer to the legacy signal
  | 'baseline'                   // first measurement for this root — no prior to diff
  | 'changed'                    // fingerprint moved — real progress, reset the arm
  | 'neutral'                    // unchanged, but no mutation was attempted — no stall
  | 'unchanged_after_mutation';  // unchanged AND a mutation was attempted — stall evidence

/** Why a fingerprint could not be produced (for fleet.json diagnostics only). */
export type FingerprintStatus = 'ok' | 'not-git' | 'error' | 'timeout' | 'too-big';

/** A bounded git-content fingerprint plus the status that produced it. */
export interface Fingerprint {
  /** sha256 hex of the composed git state, or null when status !== 'ok'. */
  hash: string | null;
  status: FingerprintStatus;
}

/** Caps that bound the cost of one fingerprint. Exceeding any → `too-big`
 *  (reported as `unknown` to the breaker) rather than a partial hash. */
export interface FingerprintCaps {
  /** Max number of dirty/untracked files whose CONTENT we hash. */
  maxFiles: number;
  /** Max total bytes of file content hashed across the worktree. */
  maxBytes: number;
  /** Hard wall-clock deadline for the whole sample (all git calls + reads). */
  deadlineMs: number;
  /** Max bytes of a single git stdout we will buffer. */
  maxGitStdoutBytes: number;
}

export const DEFAULT_CAPS: FingerprintCaps = {
  maxFiles: 400,
  maxBytes: 8 * 1024 * 1024, // 8 MiB of content — plenty for source trees, cheap
  deadlineMs: 4000,
  maxGitStdoutBytes: 4 * 1024 * 1024
};

/** Run one git subcommand async, bounded. Never uses a shell; disables optional
 *  locks, pager, external diff and textconv so measuring can't mutate index state
 *  or hang on a config-driven helper. Resolves { ok, stdout } or { ok:false }. */
function runGit(
  cwd: string,
  args: string[],
  deadlineMs: number,
  maxStdoutBytes: number
): Promise<{ ok: true; stdout: Buffer } | { ok: false; timedOut: boolean }> {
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
    } catch {
      resolve({ ok: false, timedOut: false });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { proc.kill('SIGKILL'); } catch { /* gone */ } }, deadlineMs);
    proc.stdout?.on('data', (d: Buffer) => {
      total += d.length;
      if (total > maxStdoutBytes) { overflow = true; try { proc.kill('SIGKILL'); } catch { /* gone */ } return; }
      chunks.push(d);
    });
    proc.on('error', () => { clearTimeout(timer); resolve({ ok: false, timedOut }); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut || overflow || code !== 0) { resolve({ ok: false, timedOut }); return; }
      resolve({ ok: true, stdout: Buffer.concat(chunks) });
    });
  });
}

/** Parse `git status --porcelain=v2 -z --untracked-files=all --branch` NUL output
 *  into the branch/HEAD header lines plus the set of dirty/untracked paths whose
 *  CONTENT we must hash to make the fingerprint content-sensitive (porcelain
 *  status alone changes only on path/mode transitions, not on edits to an
 *  already-modified file). Returns the raw header text (fed into the hash) and the
 *  worktree-relative paths of files to read.
 *
 *  porcelain=v2 record kinds (NUL-separated):
 *    '# ' header lines (branch.oid, branch.head, …) — HEAD OID lives here.
 *    '1 ' ordinary changed:  fields[8] = path
 *    '2 ' renamed/copied:     path + '\t'/NUL origPath (with -z, origPath is a
 *                             SEPARATE NUL field immediately following)
 *    'u ' unmerged:           fields[10] = path
 *    '? ' untracked:          path
 *    '! ' ignored:            (excluded — ignored files are not "progress")
 */
interface PorcelainEntry {
  /** Worktree-relative path (kept intact even when it contains spaces). */
  path: string;
  /** The record's leading metadata (kind + XY flags + mode/oid fields) WITHOUT the
   *  trailing path — folded into the fingerprint so a stage/mode/rename that leaves
   *  the path and content identical still moves the hash (Codex R2 P2). */
  meta: string;
}

/** Slice a fixed number of SPACE-separated fields off the FRONT of a record, then
 *  return { meta, rest } where `rest` is everything after the Nth separator —
 *  i.e. the path field, which may itself contain spaces. porcelain-v2 guarantees a
 *  fixed field count before the path for each record kind, so this is exact (unlike
 *  lastIndexOf(' '), which corrupts any path containing a space). */
function splitFixedFields(rec: string, fieldCount: number): { meta: string; rest: string } {
  let idx = 0;
  for (let f = 0; f < fieldCount; f++) {
    const sp = rec.indexOf(' ', idx);
    if (sp === -1) return { meta: rec, rest: '' }; // malformed → no path
    idx = sp + 1;
  }
  return { meta: rec.slice(0, idx), rest: rec.slice(idx) };
}

function parsePorcelainV2(buf: Buffer): { header: string; entries: PorcelainEntry[] } {
  const records = buf.toString('utf8').split('\0');
  const headerLines: string[] = [];
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    const kind = rec[0];
    if (kind === '#') { headerLines.push(rec); continue; }
    if (kind === '1') {
      // "1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>" — 8 fields then path.
      const { meta, rest } = splitFixedFields(rec, 8);
      if (rest) entries.push({ path: rest, meta });
    } else if (kind === '2') {
      // "2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>" — 9 fields then
      // path; the NEXT NUL field is <origPath> (consumed, not a record of its own).
      const { meta, rest } = splitFixedFields(rec, 9);
      const orig = records[i + 1] ?? '';
      if (rest) entries.push({ path: rest, meta: meta + orig }); // fold origPath into meta
      i++;
    } else if (kind === 'u') {
      // "u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>" — 10 fields then path.
      const { meta, rest } = splitFixedFields(rec, 10);
      if (rest) entries.push({ path: rest, meta });
    } else if (kind === '?') {
      // "? <path>" — kind marker + space + path (path may contain spaces).
      const path = rec.slice(2);
      if (path) entries.push({ path, meta: '? ' });
    }
    // '!' ignored → deliberately skipped.
  }
  // Include the FULL porcelain header (branch.oid=<HEAD sha>, branch.head, ahead/
  // behind) in the fingerprint so a commit-only round (clean tree before AND after,
  // but HEAD advanced) still reads as `changed` rather than a false stall.
  return { header: headerLines.join('\n'), entries };
}

/**
 * Compute a bounded, content-sensitive fingerprint of a git worktree.
 *
 * Composition (all folded into one sha256):
 *   1. porcelain=v2 --branch header  → HEAD OID + branch + ahead/behind
 *      (catches commit-only progress and branch switches).
 *   2. porcelain=v2 status body      → set of changed/staged/untracked paths + XY
 *      flags (catches add/remove/stage/rename/mode transitions).
 *   3. content hash of each dirty/untracked file, bounded by caps
 *      (catches edits to an ALREADY-dirty file, which (2) alone misses).
 *
 * Returns status !== 'ok' (hash null) whenever we cannot measure faithfully:
 *   - 'not-git'  : the cwd is not inside a work tree.
 *   - 'timeout'  : a git call hit the wall-clock deadline.
 *   - 'too-big'  : file-count or byte caps exceeded (we refuse a partial hash).
 *   - 'error'    : any other git failure.
 * The breaker maps every non-ok status to `unknown` (defer to the legacy signal).
 */
export async function computeFingerprint(cwd: string, caps: FingerprintCaps = DEFAULT_CAPS): Promise<Fingerprint> {
  const started = Date.now();
  const remaining = (): number => Math.max(1, caps.deadlineMs - (Date.now() - started));

  const status = await runGit(
    cwd,
    ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--branch', '--ignored=no'],
    remaining(),
    caps.maxGitStdoutBytes
  );
  if (!status.ok) {
    if (status.timedOut) return { hash: null, status: 'timeout' };
    // Distinguish "not a git repo" from a real error so the diagnostic is honest.
    const probe = await runGit(cwd, ['rev-parse', '--is-inside-work-tree'], Math.min(1500, remaining()), 4096);
    return { hash: null, status: probe.ok ? 'error' : 'not-git' };
  }

  const { header, entries } = parsePorcelainV2(status.stdout);
  if (entries.length > caps.maxFiles) return { hash: null, status: 'too-big' };

  const h = createHash('sha256');
  h.update('HDR\0'); h.update(header); h.update('\0');
  // Fold the sorted (meta + path) list so the fingerprint moves on a stage/unstage,
  // mode change, or rename even when the worktree BYTES are identical (Codex R2 P2:
  // XY status metadata, not just path names). Sort by path for stability across git
  // versions that may reorder records.
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  h.update('META\0');
  for (const e of sorted) { h.update(e.meta); h.update('\0'); h.update(e.path); h.update('\0'); }
  h.update('\0');

  // Content hash each dirty/untracked file, bounded. A read failure (deleted since
  // status, permission) contributes a stable "gone" marker — still deterministic.
  //
  // Read bounding is TOCTOU-safe (Codex R2 round-2 P1): we do NOT stat-then-readFile
  // (a file can grow or be atomically swapped between the two). Instead we open a
  // handle and read at most (remaining budget + 1) bytes; if the handle yields more
  // than the remaining budget the tree is too big to fingerprint faithfully →
  // 'too-big' (never buffering an unbounded file into the Electron main process).
  // Symlinks are hashed by their TARGET PATH via lstat/readlink, not by following
  // them (Codex R2 round-2 P2): retargeting a dirty symlink between equal-content
  // files still moves the fingerprint. The wall deadline is re-checked each file.
  let bytes = 0;
  for (const e of sorted) {
    if (Date.now() - started > caps.deadlineMs) return { hash: null, status: 'timeout' };
    const rel = e.path;
    const abs = isAbsolute(rel) ? rel : resolvePath(cwd, rel);
    try {
      const st = await lstat(abs); // does NOT follow the final symlink
      if (st.isSymbolicLink()) {
        // Hash the link's TARGET string (content-independent, retarget-sensitive).
        const target = await readlink(abs);
        h.update('L\0'); h.update(rel); h.update('\0'); h.update(target); h.update('\0');
        continue;
      }
      if (!st.isFile()) { h.update('D\0'); h.update(rel); h.update('\0'); continue; }
      // Bounded read via a handle: cap at the remaining byte budget + 1 so an
      // oversized/racing file is detected (read >= budget+1) and refused rather than
      // fully buffered. buf.length is authoritative — never trust the earlier size.
      const remainingBytes = caps.maxBytes - bytes;
      if (remainingBytes < 0) return { hash: null, status: 'too-big' };
      const fh = await open(abs, 'r');
      try {
        const cap = remainingBytes + 1;
        const chunk = Buffer.allocUnsafe(cap);
        let filled = 0;
        // Loop until we fill `cap` (→ too-big) or hit EOF.
        for (;;) {
          if (Date.now() - started > caps.deadlineMs) return { hash: null, status: 'timeout' };
          const { bytesRead } = await fh.read(chunk, filled, cap - filled, null);
          if (bytesRead === 0) break;          // EOF
          filled += bytesRead;
          if (filled >= cap) return { hash: null, status: 'too-big' }; // exceeded budget
        }
        bytes += filled;
        h.update('F\0'); h.update(rel); h.update('\0');
        h.update(createHash('sha256').update(chunk.subarray(0, filled)).digest());
      } finally {
        await fh.close();
      }
    } catch {
      // Missing/unreadable (dir, symlink loop, deleted) → stable marker, no throw.
      h.update('G\0'); h.update(rel); h.update('\0');
    }
  }
  return { hash: h.digest('hex'), status: 'ok' };
}

// ─── Mutation-attempt classification (repo-scoped, high-confidence only) ──────

/** Normalize a possibly-namespaced tool name to its base verb. Mirrors
 *  HiveManager.isProtectedLedgerEdit's normalization so we don't drift a second
 *  tool-name list. e.g. "mcp__fs__write_file" → "write_file". */
export function normalizeToolName(toolName: string | undefined): string {
  if (!toolName) return '';
  return String(toolName).split(/[.:]|__/).pop() ?? String(toolName);
}

/** File-mutating tools across the CLIs we run (Claude/Codex/OpenCode/Pi/aider/MCP).
 *  Superset of the ledger-guard regex — anything here that writes a file counts as
 *  a mutation ATTEMPT (whether or not it actually changed content). Read-only tools
 *  (Read/Grep/Glob/LS/…) and shell are handled separately. */
const MUTATING_TOOL_RE =
  /^(Edit|MultiEdit|Write|WriteFile|NotebookEdit|Update|UpdateFile|Patch|ApplyPatch|ApplyDiff|StrReplace|StrReplaceEditor|EditFile|CreateFile|FsWrite|write_file|edit_file|apply_patch|str_replace_editor|create_file|multi_edit|notebook_edit)$/i;

export function isMutatingTool(toolName: string | undefined): boolean {
  return MUTATING_TOOL_RE.test(normalizeToolName(toolName));
}

/**
 * Decide whether a SHELL command attempted to mutate the tree. HIGH-CONFIDENCE
 * ONLY (per Codex): output redirection to a file, in-place editors, apply_patch,
 * cp/mv/rm/touch/mkdir, and clearly-mutating git subcommands. We deliberately do
 * NOT class generic `npm test`, build, database, or network commands as mutations
 * — a false "this was a mutation" would then read an unchanged tree as a stall
 * even though the command legitimately did non-tree work. When unsure → false
 * (fail toward "not a mutation attempt", so we never over-count stalls).
 *
 * This splits on shell separators and checks each segment, so `cd x && echo y > f`
 * is caught on the `echo … > f` segment even behind a cd prologue.
 *
 * `root` (optional) scopes detection to the worktree (Codex R2 P2): a segment whose
 * ONLY write target is an ABSOLUTE path outside `root` (e.g. `echo x > /tmp/f`,
 * `touch /var/log/y`) is not a repo mutation and is skipped, so repeated legitimate
 * external writes over an unchanged tree don't fabricate stall evidence. Relative
 * or ambiguous targets are still treated as in-repo (missing a real stall is safer
 * than fabricating one). A `cd /outside && touch f` prologue also re-bases the
 * segment out of the tree.
 */
export function shellAttemptsMutation(command: string | undefined, root?: string): boolean {
  if (!command || typeof command !== 'string') return false;
  const cmd = command.trim();
  if (!cmd) return false;

  const insideRoot = (p: string): boolean => {
    if (!root) return true;                 // no root context → assume in-repo
    if (!isAbsolute(p)) return true;         // relative → resolved against agent cwd == root
    const base = root.endsWith('/') ? root : root + '/';
    return p === root || p.startsWith(base);
  };
  // A segment counts as a repo mutation UNLESS we can PROVE it only touches paths
  // outside root. We treat it as external only when EVERY path-like token is an
  // absolute path outside root AND there is no relative token (a relative arg such as
  // the destination of `cp /tmp/in out` resolves under the agent cwd == root, so it
  // IS a repo write — Codex R2 round-2 P2 false-negative). A `cd <abs-outside>`
  // prologue re-bases relative tokens outside the tree, so those no longer count.
  const segmentMutatesRepo = (body: string, prologueCwd: string | null): boolean => {
    const tokens = body.split(/\s+/).slice(1).filter((t) => t && !t.startsWith('-')); // drop verb + flags
    const absTokens = tokens.filter((t) => isAbsolute(t));
    const relTokens = tokens.filter((t) => t && !isAbsolute(t));
    // Any absolute token inside root → definitely a repo write.
    if (absTokens.some(insideRoot)) return true;
    // A relative token counts as in-root only when the prologue cwd (if any) is inside
    // root. `cd /outside && touch f` → f is external.
    const relInRoot = relTokens.length > 0 && (!prologueCwd || insideRoot(prologueCwd));
    if (relInRoot) return true;
    // No in-root target we can see. If there ARE external absolute tokens (and nothing
    // in-root), it's an external write → not a repo mutation.
    if (absTokens.length > 0) return false;
    // No path tokens at all we could scope (e.g. `git add -A`, `sed -i` on stdin-ish):
    // fall back to in-repo unless a prologue re-based us outside root.
    return !prologueCwd || insideRoot(prologueCwd);
  };

  // Strip QUOTED regions before scanning for redirection so a `>` INSIDE a quoted
  // argument (e.g. `node -e 'console.log(2 > 1)'`, `grep "a > b"`) isn't misread as a
  // shell redirect (Codex R2 round-2 P2 false-positive). Replace quoted spans with a
  // space placeholder; the verb split below still sees the command structure.
  const unquoted = cmd.replace(/'[^']*'/g, ' ').replace(/"[^"]*"/g, ' ');
  // Output redirection to a file (not a bare `2>&1` / `>&2` fd dup, not process
  // substitution). A `>` or `>>` followed by something that isn't `&` is a write.
  if (/(^|[^0-9&>])>>?\s*(?![&])/.test(unquoted)) {
    // Collect ALL redirect targets (a `2>/dev/null` must not mask a real `> out`
    // sibling — Codex R2 round-2 P2). If ANY target is a real file inside root → a
    // repo write. /dev/{null,stderr,stdout} targets are ignored (not tree writes).
    const targets = [...unquoted.matchAll(/>>?\s*("([^"]+)"|'([^']+)'|([^\s'";|&<>]+))/g)]
      .map((m) => m[2] ?? m[3] ?? m[4] ?? '')
      .filter((t) => t && !/^\/dev\/(null|stderr|stdout)$/.test(t));
    if (targets.some((t) => insideRoot(t))) return true;
    // else: every redirect target is /dev/* or provably outside root — fall through
    // to the verb checks (which may still catch cp/mv/git inside root).
  }
  // Split on && || ; | and test each segment's leading verb. Use the UNQUOTED form so
  // a separator inside a quoted arg doesn't fragment the command spuriously.
  const segments = unquoted.split(/&&|\|\||;|\|/);
  const MUTATING_VERB = /^(tee|touch|mkdir|cp|mv|rm|ln|install|dd|truncate|chmod|chown|patch|apply_patch)\b/;
  const INPLACE_EDIT = /\b(sed|perl|gsed)\b[^|]*\s-\S*i\b/;               // sed -i / perl -i
  const GIT_MUTATING = /\bgit\b\s+(?:-[^\s]+\s+)*(add|commit|apply|checkout|restore|reset|rm|mv|stash|revert|merge|rebase|cherry-pick|clean|switch|tag|am)\b/;
  let prologueCwd: string | null = null;
  for (const raw of segments) {
    const seg = raw.trim().replace(/^\(*\s*/, '');            // strip leading '(' subshell
    // Track a leading `cd …`/`pushd …` prologue: it re-bases later segments and must
    // not mask the real verb. Capture the cd target so we can scope by it.
    const cdm = seg.match(/^(?:cd|pushd)\s+("([^"]+)"|'([^']+)'|(\S+))/);
    if (cdm) prologueCwd = cdm[2] ?? cdm[3] ?? cdm[4] ?? prologueCwd;
    const body = seg.replace(/^(cd|pushd|popd)\s+\S+\s*/, '').trim();
    if (!body) continue;
    // A mutating `git` subcommand ALWAYS operates on the repo at the (prologue) cwd —
    // its file args are SOURCES (e.g. `git apply /tmp/p.patch` patches the worktree,
    // it does not write /tmp/p.patch). So scope git by the cwd only, not its args.
    if (GIT_MUTATING.test(body)) {
      if (!prologueCwd || insideRoot(prologueCwd)) return true;
      continue; // git run in an external cwd → not this repo
    }
    const mutates = MUTATING_VERB.test(body) || INPLACE_EDIT.test(body);
    if (mutates && segmentMutatesRepo(body, prologueCwd)) return true;
  }
  return false;
}

/** Pull candidate file paths out of a file-tool's input (schemas vary by CLI).
 *  Same shallow scan HiveManager uses. Returns absolute paths resolved against
 *  the agent cwd. */
function toolTargetPaths(toolInput: unknown, cwd: string): string[] {
  const out: string[] = [];
  const collect = (o: unknown, depth: number): void => {
    if (!o || depth > 3) return;
    if (Array.isArray(o)) { for (const x of o) collect(x, depth + 1); return; }
    if (typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (typeof v === 'string' && v && /(^|_)(file|path|filename|filepath|notebook|target)/i.test(k)) {
        out.push(isAbsolute(v) ? v : resolvePath(cwd, v));
      } else if (v && typeof v === 'object') collect(v, depth + 1);
    }
  };
  collect(toolInput, 0);
  return out;
}

/**
 * Classify one PostToolUse event: did it ATTEMPT to mutate the given worktree
 * `root`? Repo-scoped so an edit to a hive file, /tmp, or an external project
 * isn't miscounted as a failed repo mutation (which would falsely accrue a stall).
 *
 *   - file-mutating tool with a resolved target INSIDE root      → true
 *   - file-mutating tool whose targets are all OUTSIDE root       → false
 *   - file-mutating tool with NO extractable path                 → true (assume
 *       in-repo: most edits are, and missing a real stall is worse than a rare
 *       false attempt, which only matters if the tree ALSO stays unchanged)
 *   - shell command that looks mutating                           → true (shell
 *       cwd is the agent cwd == root by construction of the beat)
 *   - anything else (reads, non-mutating shell)                   → false
 */
export function toolAttemptsRepoMutation(
  toolName: string | undefined,
  toolInput: unknown,
  root: string
): boolean {
  const base = normalizeToolName(toolName);
  if (isMutatingTool(base)) {
    const targets = toolTargetPaths(toolInput, root);
    if (targets.length === 0) return true;
    const within = (p: string): boolean => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
    return targets.some(within);
  }
  // Shell tools: the command lives under a `command`/`cmd`/`script` field.
  if (/^(Bash|Shell|Run|RunShell|RunCommand|Terminal|Exec|run_shell|run_command|shell|bash)$/i.test(base)) {
    const inp = (toolInput ?? {}) as Record<string, unknown>;
    const cmd = typeof inp.command === 'string' ? inp.command
      : typeof inp.cmd === 'string' ? inp.cmd
      : typeof inp.script === 'string' ? inp.script : '';
    return shellAttemptsMutation(cmd, root);
  }
  return false;
}

/**
 * PURE observation reducer: given the previous fingerprint hash, the current
 * fingerprint, and whether a mutation was attempted in the window, produce the
 * RepoProgress the breaker consumes. Kept pure so the whole truth table is unit
 * tested without git.
 */
export function reduceObservation(
  prevHash: string | null | undefined,
  now: Fingerprint,
  mutationAttempted: boolean
): RepoProgress {
  if (now.status !== 'ok' || now.hash === null) return 'unknown';
  if (prevHash === null || prevHash === undefined) return 'baseline';
  if (now.hash !== prevHash) return 'changed';
  // Unchanged tree: only a stall if the worker actually TRIED to change it.
  return mutationAttempted ? 'unchanged_after_mutation' : 'neutral';
}

// ─── Stateful tracker (per-agent observation state + single-flight sampling) ──

interface AgentProgressState {
  /** Runtime id this state belongs to — guards against a stale teardown wiping a
   *  newer session that reused the same agent id (ABA safety). */
  runtimeId: string | undefined;
  /** The worktree root last measured for this agent (null until first sample). */
  root: string | null;
  /** Last OK fingerprint hash for `root`, or null (no prior / root changed). */
  lastHash: string | null;
  /** Monotonic count of repo-scoped mutation ATTEMPTS recorded since spawn. The
   *  beat captures this at sample start and compares to the value captured at the
   *  PREVIOUS sample: attemptsNow > attemptsThen ⇒ a mutation was attempted in the
   *  window. Never reset (monotonic), so no mutation event is ever lost to a race. */
  attempts: number;
  /** `attempts` value captured at the previous completed sample. */
  attemptsAtLastSample: number;
  /** Last observation (for fleet.json diagnostics). */
  lastObservation: RepoProgress;
  /** Last fingerprint status (for fleet.json diagnostics). */
  lastStatus: FingerprintStatus | 'pending';
}

/** One agent's slice the beat wants sampled. */
export interface SampleRequest {
  agentId: string;
  root: string;
  runtimeId?: string;
}

/** Result the beat folds into a BreakerInput. */
export interface SampleResult {
  agentId: string;
  /** The runtime id this observation belongs to (undefined if the caller didn't
   *  label the request). The beat MUST verify this still owns the agent before
   *  storing the observation, so a sample completing after the agent was replaced
   *  can't steer its successor (Codex R2 P2). */
  runtimeId: string | undefined;
  repoProgress: RepoProgress;
  status: FingerprintStatus | 'pending';
  /** mutationStall rounds so far is tracked by the BREAKER, not here — this is the
   *  raw per-beat observation only. */
}

export class ProgressTracker {
  private state = new Map<string, AgentProgressState>();
  /** Roots currently being sampled (single-flight guard) → the in-flight promise. */
  private inflight = new Map<string, Promise<Fingerprint>>();

  constructor(private caps: FingerprintCaps = DEFAULT_CAPS) {}

  private get(agentId: string, runtimeId: string | undefined): AgentProgressState {
    let s = this.state.get(agentId);
    if (!s || (runtimeId !== undefined && s.runtimeId !== undefined && s.runtimeId !== runtimeId)) {
      // New agent, or the agent id was reused by a NEW runtime → fresh state.
      s = {
        runtimeId, root: null, lastHash: null, attempts: 0, attemptsAtLastSample: 0,
        lastObservation: 'unknown', lastStatus: 'pending'
      };
      this.state.set(agentId, s);
    } else if (s.runtimeId === undefined && runtimeId !== undefined) {
      s.runtimeId = runtimeId; // late-binding the runtime id on first labelled call
    }
    return s;
  }

  /** Record a repo-scoped mutation ATTEMPT for an agent (called from PostToolUse).
   *  Monotonic — the beat diffs the counter across samples, so a mutation that
   *  lands mid-sample is simply counted in the NEXT window, never dropped. */
  recordMutationAttempt(agentId: string, runtimeId: string | undefined): void {
    this.get(agentId, runtimeId).attempts += 1;
  }

  /** Drop an agent's state (call on teardown). Runtime-guarded: only clears when
   *  the provided runtimeId matches (or is omitted), so a stale teardown can't wipe
   *  a newer session's live tracker. */
  forget(agentId: string, runtimeId?: string): void {
    const s = this.state.get(agentId);
    if (!s) return;
    if (runtimeId !== undefined && s.runtimeId !== undefined && s.runtimeId !== runtimeId) return;
    this.state.delete(agentId);
  }

  /** Diagnostics for fleet.json (never raw file lists or content). */
  diagnostics(agentId: string): { repoProgress: RepoProgress; fingerprintStatus: FingerprintStatus | 'pending' } {
    const s = this.state.get(agentId);
    return {
      repoProgress: s?.lastObservation ?? 'unknown',
      fingerprintStatus: s?.lastStatus ?? 'pending'
    };
  }

  /** Fingerprint a root at most once concurrently (single-flight): concurrent
   *  requests for the same root share one git run. */
  private sampleRoot(root: string): Promise<Fingerprint> {
    const existing = this.inflight.get(root);
    if (existing) return existing;
    const p = computeFingerprint(root, this.caps).finally(() => this.inflight.delete(root));
    this.inflight.set(root, p);
    return p;
  }

  /**
   * Sample a batch of agents for one beat. Dedupes by root (one git run per
   * distinct worktree), computes the observation per agent, and updates state.
   * Race-safe: the mutation-attempt generation is captured relative to the last
   * completed sample, so a mutation arriving during the git run is attributed to
   * the next window.
   */
  async sample(reqs: SampleRequest[]): Promise<SampleResult[]> {
    // Capture the attempts baseline for each agent BEFORE we await, and record the
    // root each agent wants measured (handling a cwd change → reset the prior hash).
    const captured = reqs.map((r) => {
      const s = this.get(r.agentId, r.runtimeId);
      const rootChanged = s.root !== null && s.root !== r.root;
      if (rootChanged) { s.lastHash = null; } // different worktree → no prior to diff
      s.root = r.root;
      return { req: r, state: s, attemptsAtStart: s.attempts, prevHash: rootChanged ? null : s.lastHash };
    });

    // One fingerprint per distinct root.
    const roots = [...new Set(reqs.map((r) => r.root))];
    const fpByRoot = new Map<string, Fingerprint>();
    await Promise.all(roots.map(async (root) => { fpByRoot.set(root, await this.sampleRoot(root)); }));

    const results: SampleResult[] = [];
    for (const { req, state: s, attemptsAtStart, prevHash } of captured) {
      const fp = fpByRoot.get(req.root) ?? { hash: null, status: 'error' as FingerprintStatus };
      // A mutation was attempted in THIS window iff the attempt counter grew between
      // the previous completed sample and the moment THIS sample STARTED reading the
      // tree. A mutation recorded DURING the git await (attemptsAtStart..s.attempts)
      // happened after `git status` snapshotted the tree, so it belongs to the NEXT
      // window — attributing it here would let a real edit read as
      // `unchanged_after_mutation` against a pre-mutation fingerprint (Codex R2 P2).
      const mutationAttempted = attemptsAtStart > s.attemptsAtLastSample;
      const usable = fp.status === 'ok' && fp.hash !== null;
      // Persist the new baseline only when we got a usable hash. On unknown we keep
      // the prior hash so the next OK sample diffs against the last real state.
      if (usable) s.lastHash = fp.hash;
      // Close the window at the generation we OBSERVED (attemptsAtStart), NOT the
      // live counter: attempts that landed mid-sample stay unconsumed so the next
      // window attributes them against the freshly-updated tree. But ONLY advance on a
      // USABLE sample (Codex R2 round-2 P2): a timeout/error/too-big beat that
      // consumed the window would permanently erase those mutation attempts, so a
      // transient git hiccup could hide a genuine stall. On a non-usable sample we
      // leave attemptsAtLastSample untouched so the attempts carry to the next OK beat.
      if (usable) s.attemptsAtLastSample = attemptsAtStart;
      s.lastObservation = reduceObservation(prevHash, fp, mutationAttempted);
      s.lastStatus = fp.status;
      results.push({ agentId: req.agentId, runtimeId: s.runtimeId, repoProgress: s.lastObservation, status: fp.status });
    }
    return results;
  }
}
