// agentEnvGuard.ts — GitHub/git/gh/ssh credential SUPPRESSION for hive-agent PTYs.
//
// WHY THIS EXISTS
// ---------------
// The org gate ("no agent pushes to main / merges a PR — only the human does")
// cannot be enforced by a PATH shim on `git`/`gh`: an agent has a real shell
// (claude runs with --permission-mode bypassPermissions) and can trivially reach
// the real binaries by absolute path, reset PATH, use `git -c core.hooksPath=…`,
// `git push --no-verify`, or `gh api`/`curl` the REST/GraphQL merge endpoint
// directly. All of those DEFEAT a shim. (Codex-reviewed.)
//
// The one thing that stops the COMMON write paths is "there is no ambient
// credential to authenticate a GitHub write." So we strip every inherited
// GitHub/git/ssh credential from the agent env and point git & gh at harness-
// owned, credential-less config — so a plain `git push` / `gh` / `curl` to
// GitHub has nothing to authenticate with.
//
// CRITICAL SCOPING (learned the hard way / Codex-reviewed):
//   * We DO NOT repoint HOME or XDG_*. The LLM provider CLIs (claude → ~/.claude,
//     gemini → ~/.gemini, grok → ~/.grok) read their OAUTH LOGIN from the real
//     home; repointing HOME kills agent auth and every agent dies at startup.
//     (codex is already isolated via its own CODEX_HOME + linked auth.json in
//     hive.ts and is unaffected.) So HOME stays REAL; we isolate ONLY git/gh/ssh.
//
// HONEST SCOPE — this is "best-effort credential suppression", NOT a security
// jail. A same-UID agent could read the user's ~/.ssh keys or Keychain by
// absolute path, run `git -c credential.helper=osxkeychain push`, or unset these
// vars. For a cooperative-but-capable LLM this removes every CASUAL/likely write
// path; a true non-bypassable boundary needs a separate OS user / container.
// The UI must therefore say "best-effort guardrails", never "Enforced" (see
// isCredSuppressionActive + the honest label in the settings surface). The real
// enforcement of "only the human merges" is the main-process capability broker,
// which holds the user's creds and only ever runs fixed, typed operations.

import { mkdirSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

/** A fixed, deliberately-invalid token. Setting GH_TOKEN to this AFTER scrubbing
 *  the real one makes `gh` fail auth rather than fall through to the OS keyring
 *  (where `gh` may still find a stored token even with an empty GH_CONFIG_DIR —
 *  see Codex note re: cli/cli config.go keyring fallback). Non-empty is the point. */
const DENY_TOKEN = 'md-agent-no-github-write-x000000000000000000000000';

/** Windows null sink vs POSIX. */
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/** Exact env var names carrying a GitHub / forge write credential or that route
 *  git/gh/ssh auth. Stripped verbatim from the inherited env for agent PTYs. */
const CRED_VARS_EXACT = [
  // GitHub CLI + Actions-style tokens
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR',
  // Other forges an agent might reach for
  'GITLAB_TOKEN', 'GL_TOKEN', 'CI_JOB_TOKEN', 'BITBUCKET_TOKEN',
  // git transport / auth helpers + config routing (we set our OWN below)
  'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT',
  'GIT_TERMINAL_PROMPT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT',
  // ssh-agent socket + pid → drop so the agent can't use the user's loaded keys
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID',
  // registry publish tokens sometimes present
  'NPM_TOKEN', 'NODE_AUTH_TOKEN'
];

/** GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n are indexed; strip any inherited ones so
 *  an ambient config injection can't survive into the agent (we set our own set
 *  with a known GIT_CONFIG_COUNT below). */
function isIndexedGitConfigVar(name: string): boolean {
  return /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name);
}

/** Belt-and-braces: an env NAME that pairs a forge hint WITH a secret hint is
 *  almost certainly a credential (e.g. GITHUB_PAT, HOMEBREW_GITHUB_API_TOKEN). */
const CRED_NAME_HINTS: Array<{ forge: RegExp; secret: RegExp }> = [
  { forge: /git(hub|lab)|bitbucket|\bgh\b|forge/i, secret: /token|_pat\b|password|secret|api[_-]?key|credential/i }
];
function looksLikeCredName(name: string): boolean {
  return CRED_NAME_HINTS.some((h) => h.forge.test(name) && h.secret.test(name));
}

/** The harness-owned auth-guard root for an agent: holds the credential-less
 *  gitconfig, an empty gh config dir, and the deny executables. NOT a HOME — we
 *  deliberately keep HOME real (provider auth lives there). */
function authRoot(hiveRoot: string, agentId: string): string {
  return join(hiveRoot, 'agent-auth', agentId.replace(/[^A-Za-z0-9._-]/g, '-'));
}

/** Provision (idempotently) the deny executables shared by ALL agents under the
 *  hive root: a git-ssh denier and an askpass denier that always exit non-zero.
 *  Returns their absolute paths (or null on a platform/setup we can't write).
 *  Shared (one pair per hive) — they carry no per-agent state. */
function ensureDenyExecutables(hiveRoot: string): { gitSsh: string; askpass: string } | null {
  try {
    const dir = join(hiveRoot, 'bin', 'deny');
    mkdirSync(dir, { recursive: true });
    if (process.platform === 'win32') {
      const gitSsh = join(dir, 'git-ssh-deny.cmd');
      const askpass = join(dir, 'askpass-deny.cmd');
      if (!existsSync(gitSsh)) writeFileSync(gitSsh, '@echo Agent GitHub/SSH access is disabled (open a PR; the human merges). 1>&2\r\n@exit /b 1\r\n', 'utf8');
      if (!existsSync(askpass)) writeFileSync(askpass, '@exit /b 1\r\n', 'utf8');
      return { gitSsh, askpass };
    }
    const gitSsh = join(dir, 'git-ssh-deny');
    const askpass = join(dir, 'askpass-deny');
    if (!existsSync(gitSsh)) {
      writeFileSync(gitSsh, '#!/bin/sh\necho "Agent GitHub/SSH access is disabled — open a PR; the human merges." 1>&2\nexit 1\n', 'utf8');
      chmodSync(gitSsh, 0o755);
    }
    if (!existsSync(askpass)) {
      writeFileSync(askpass, '#!/bin/sh\nexit 1\n', 'utf8');
      chmodSync(askpass, 0o755);
    }
    return { gitSsh, askpass };
  } catch (e) {
    console.error('[agentEnvGuard] ensureDenyExecutables failed:', e);
    return null;
  }
}

/** Write the credential-less gitconfig for an agent. REWRITTEN ON EVERY SPAWN
 *  (no existsSync guard): an agent could otherwise edit it once and persist a
 *  credential helper across respawns. Gives the agent its own commit identity
 *  (its name shows in git history — the user asked for that) and hard-disables
 *  credential helpers, askpass interactivity, and auth-bearing http headers. */
function writeAgentGitConfig(cfgPath: string, agentId: string, agentName: string | undefined, denyAskpass: string): void {
  const safeName = (agentName || agentId).replace(/[\n\r"\\]/g, ' ').slice(0, 80);
  // git accepts forward slashes in config paths on all platforms.
  const askPathCfg = denyAskpass.replace(/\\/g, '/');
  const cfg =
    `[user]\n` +
    `\tname = ${safeName} (agent)\n` +
    `\temail = ${agentId}@agents.munder-difflin.local\n` +
    `[credential]\n` +
    `\thelper =\n` +
    `\tinteractive = false\n` +
    `[core]\n` +
    `\taskPass = ${askPathCfg}\n` +
    `[http]\n` +
    `\textraHeader =\n` +
    `\tcookieFile =\n` +
    `[commit]\n` +
    `\tgpgsign = false\n`;
  writeFileSync(cfgPath, cfg, 'utf8');
}

/** Result of building the credential-guard env for one agent spawn. `ok:false`
 *  means we could NOT provision the guard files (dir/exe/config write failed);
 *  the caller should still apply the returned `env` (which at minimum strips the
 *  real creds) but must treat suppression as degraded. */
export interface CredGuard {
  ok: boolean;
  /** Env overrides to LAYER LAST over the scrubbed env (deny tokens, git config
   *  routing, ssh deny command, GIT_CONFIG_COUNT set, etc.). */
  env: Record<string, string>;
  error?: string;
}

/** Build the git/gh/ssh credential-guard env overrides for an agent. Provisions
 *  the harness auth root (credential-less gitconfig, empty gh config dir) and the
 *  shared deny executables, then returns the env overrides. Does NOT touch HOME.
 *  Idempotent; the gitconfig is rewritten every call so an agent can't persist a
 *  helper across respawns. */
export function buildAgentCredGuard(hiveRoot: string, agentId: string, agentName?: string): CredGuard {
  const root = authRoot(hiveRoot, agentId);
  const gitCfg = join(root, 'gitconfig');
  const ghDir = join(root, 'gh');
  const deny = ensureDenyExecutables(hiveRoot);
  let ok = true;
  let error: string | undefined;
  try {
    mkdirSync(root, { recursive: true });
    mkdirSync(ghDir, { recursive: true });
    writeAgentGitConfig(gitCfg, agentId, agentName, deny?.askpass ?? NULL_DEVICE);
    if (!existsSync(gitCfg)) { ok = false; error = 'gitconfig not written'; }
  } catch (e) {
    ok = false;
    error = e instanceof Error ? e.message : String(e);
    console.error('[agentEnvGuard] buildAgentCredGuard provisioning failed:', e);
  }

  const gitSsh = deny?.gitSsh ?? NULL_DEVICE;
  // Command-scope config (GIT_CONFIG_COUNT) OVERRIDES every config file including
  // a repo-local .git/config, so an agent can't re-add osxkeychain via local
  // config. (It still loses to an explicit `git -c …` — acceptable residual for
  // a same-UID cooperative agent; noted honestly in the UI.)
  const env: Record<string, string> = {
    // git: read ONLY our credential-less global; ignore system config entirely.
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_SYSTEM: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: deny?.askpass ?? NULL_DEVICE,
    SSH_ASKPASS: deny?.askpass ?? NULL_DEVICE,
    SSH_ASKPASS_REQUIRE: 'force',
    GCM_INTERACTIVE: 'Never',
    // ssh transport: a command that never authenticates (exits non-zero).
    GIT_SSH_COMMAND: gitSsh,
    GIT_SSH_VARIANT: 'ssh',
    // Reinforce credential suppression at command scope (wins over local config).
    GIT_CONFIG_COUNT: '5',
    GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.interactive', GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'http.extraHeader', GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'http.cookieFile', GIT_CONFIG_VALUE_3: '',
    GIT_CONFIG_KEY_4: 'core.askPass', GIT_CONFIG_VALUE_4: deny?.askpass ?? NULL_DEVICE,
    // gh: empty config dir + a deliberately INVALID token so gh fails auth rather
    // than falling through to the OS keyring (where a real token may still live).
    GH_CONFIG_DIR: ghDir,
    GH_TOKEN: DENY_TOKEN,
    GH_ENTERPRISE_TOKEN: DENY_TOKEN,
    GH_PROMPT_DISABLED: '1'
  };
  return { ok, env, error };
}

/** Scrub credential-bearing vars from a base env, then layer the guard overrides
 *  LAST so they win. Pure. `base` is typically `{ ...process.env, ...ptyEnv }`.
 *  HOME/XDG_* are intentionally NOT touched. */
export function scrubAgentEnv(
  base: Record<string, string | undefined>,
  guardEnv: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (CRED_VARS_EXACT.includes(k)) continue;
    if (isIndexedGitConfigVar(k)) continue;
    if (looksLikeCredName(k)) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(guardEnv)) out[k] = v;
  return out;
}

/** Convenience: scrub + guard in one call for a hive agent. Returns the final
 *  env plus whether suppression is fully provisioned (for the UI's honest label).
 *  HOME is preserved from `base`. */
export function applyAgentCredGuard(
  base: Record<string, string | undefined>,
  hiveRoot: string,
  agentId: string,
  agentName?: string
): { env: Record<string, string>; suppressed: boolean } {
  const guard = buildAgentCredGuard(hiveRoot, agentId, agentName);
  const env = scrubAgentEnv(base, guard.env);
  return { env, suppressed: guard.ok && isCredSuppressionActive(env) };
}

/** True when the git/gh/ssh credential-suppression env is fully in place: the
 *  real write-cred vars are gone AND our deny values are set. Used by the UI to
 *  decide "best-effort guardrails active" (NEVER "Enforced" — that needs an OS
 *  sandbox). Validates the whole deny env, not just one var. */
export function isCredSuppressionActive(env: Record<string, string | undefined>): boolean {
  // Real credentials must be absent (GH_TOKEN is set to DENY_TOKEN, not a real one).
  if (env.GITHUB_TOKEN) return false;
  if (env.SSH_AUTH_SOCK) return false;
  // Our deny routing must be present.
  if (env.GH_TOKEN !== DENY_TOKEN) return false;
  if (env.GIT_CONFIG_SYSTEM !== NULL_DEVICE) return false;
  if (env.GIT_TERMINAL_PROMPT !== '0') return false;
  if (!env.GIT_SSH_COMMAND) return false;
  if (!env.GIT_CONFIG_GLOBAL) return false;
  return true;
}
