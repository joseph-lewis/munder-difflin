'use strict';

/**
 * GitHub credential suppression for hive agents — the REAL boundary behind the
 * "agents can't push to main / merge" gate. A PATH shim is bypassable; the thing
 * an agent can't defeat casually is "there is no ambient credential to auth a
 * GitHub write". These tests lock that behaviour:
 *   - every inherited GitHub/git/ssh credential var is stripped from the agent env
 *   - HOME (and XDG_*) are PRESERVED (provider OAuth lives under ~; repointing HOME
 *     would kill agent LLM auth — regression guard for that specific mistake)
 *   - the deny env (invalid GH_TOKEN, /dev/null system config, ssh deny command,
 *     GIT_CONFIG_COUNT overrides) is applied
 *   - a real gitconfig is written each spawn (no stale helper survives a respawn)
 *   - isCredSuppressionActive reflects the whole deny env, not one var
 *
 * Honest scope: this is best-effort same-UID suppression, NOT an OS jail. The
 * tests assert the mechanism, not an unbreakable boundary.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const {
  applyAgentCredGuard,
  scrubAgentEnv,
  buildAgentCredGuard,
  isCredSuppressionActive
} = loadTs('src/main/agentEnvGuard.ts');

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

function tmpHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-guard-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** A base env that looks like `{ ...process.env, ...ptyEnv }` with a live user
 *  token and ssh agent, plus a real HOME and XDG dirs we must NOT clobber. */
function baseEnvWithCreds() {
  return {
    HOME: '/Users/joseph',
    XDG_CONFIG_HOME: '/Users/joseph/.config',
    XDG_CACHE_HOME: '/Users/joseph/.cache',
    PATH: '/usr/bin:/bin',
    GH_TOKEN: 'ghp_REAL_secret_value',
    GITHUB_TOKEN: 'ghp_REAL_secret_value2',
    GH_HOST: 'github.com',
    GH_CONFIG_DIR: '/Users/joseph/.config/gh',
    SSH_AUTH_SOCK: '/private/tmp/ssh-agent.sock',
    SSH_AGENT_PID: '4242',
    GIT_ASKPASS: '/usr/local/bin/askpass',
    GIT_SSH_COMMAND: 'ssh -i ~/.ssh/id_ed25519',
    GIT_CONFIG_GLOBAL: '/Users/joseph/.gitconfig',
    GITHUB_PAT: 'ghp_from_hint_sweep',
    HOMEBREW_GITHUB_API_TOKEN: 'ghp_brew',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: 'osxkeychain',
    GIT_CONFIG_COUNT: '1',
    // A benign var that must survive untouched.
    ANTHROPIC_API_KEY: 'sk-ant-KEEP-provider-auth',
    NORMAL_VAR: 'keep-me'
  };
}

test('applyAgentCredGuard strips every GitHub/ssh credential but keeps HOME + provider auth', (t) => {
  const hive = tmpHive(t);
  const { env, suppressed } = applyAgentCredGuard(baseEnvWithCreds(), hive, 'dwight-1', 'Dwight');

  // Real credentials gone.
  assert.equal(env.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN must be stripped');
  assert.equal(env.SSH_AUTH_SOCK, undefined, 'SSH_AUTH_SOCK must be stripped');
  assert.equal(env.SSH_AGENT_PID, undefined, 'SSH_AGENT_PID must be stripped');
  assert.equal(env.GH_HOST, undefined, 'GH_HOST must be stripped');
  // Heuristic name sweep catches PAT-style vars.
  assert.equal(env.GITHUB_PAT, undefined, 'GITHUB_PAT must be stripped by hint sweep');
  assert.equal(env.HOMEBREW_GITHUB_API_TOKEN, undefined, 'HOMEBREW_GITHUB_API_TOKEN must be stripped');
  // Inherited indexed GIT_CONFIG_* must be wiped (we set our own set).
  assert.equal(env.GIT_CONFIG_VALUE_0, '', 'our GIT_CONFIG_VALUE_0 (credential.helper) must be empty, not osxkeychain');

  // GH_TOKEN is set to the INVALID deny token, not absent and not the real one.
  assert.ok(env.GH_TOKEN && env.GH_TOKEN !== 'ghp_REAL_secret_value', 'GH_TOKEN must be a deny token');

  // HOME + XDG + provider auth + unrelated vars PRESERVED.
  assert.equal(env.HOME, '/Users/joseph', 'HOME must be preserved (provider OAuth lives here)');
  assert.equal(env.XDG_CONFIG_HOME, '/Users/joseph/.config', 'XDG_CONFIG_HOME preserved');
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-KEEP-provider-auth', 'provider key preserved');
  assert.equal(env.NORMAL_VAR, 'keep-me', 'unrelated var preserved');

  assert.equal(suppressed, true, 'suppression should be active after a successful guard build');
});

test('guard env routes git/gh/ssh at credential-less config', (t) => {
  const hive = tmpHive(t);
  const { env } = applyAgentCredGuard(baseEnvWithCreds(), hive, 'jim-1', 'Jim');

  assert.equal(env.GIT_CONFIG_SYSTEM, NULL_DEVICE);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(env.GIT_CONFIG_GLOBAL.includes(path.join('agent-auth', 'jim-1')), 'global config points into agent-auth root');
  assert.ok(env.GH_CONFIG_DIR.includes(path.join('agent-auth', 'jim-1', 'gh')), 'gh config points into agent-auth root');
  assert.equal(env.GH_PROMPT_DISABLED, '1');
  assert.ok(env.GIT_SSH_COMMAND, 'ssh deny command set');
  // The deny command exists and is non-empty.
  if (env.GIT_SSH_COMMAND !== NULL_DEVICE) {
    assert.ok(fs.existsSync(env.GIT_SSH_COMMAND), 'ssh deny executable exists on disk');
  }
  // Command-scope overrides: 5 pairs, credential.helper empty, core.askPass set.
  assert.equal(env.GIT_CONFIG_COUNT, '5');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '');
  assert.equal(env.GIT_CONFIG_KEY_1, 'credential.interactive');
  assert.equal(env.GIT_CONFIG_VALUE_1, 'false');
});

test('a real credential-less gitconfig is written and REWRITTEN each spawn', (t) => {
  const hive = tmpHive(t);
  const g1 = buildAgentCredGuard(hive, 'kevin-1', 'Kevin');
  assert.equal(g1.ok, true);
  const cfgPath = g1.env.GIT_CONFIG_GLOBAL;
  assert.ok(fs.existsSync(cfgPath), 'gitconfig written');
  let cfg = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(cfg.includes('Kevin (agent)'), 'agent identity in config (name shows in git history)');
  assert.ok(/\[credential\][\s\S]*helper =\s*(\n|$)/.test(cfg), 'credential.helper emptied');
  assert.ok(cfg.includes('interactive = false'), 'credential.interactive=false');

  // Simulate an agent tampering: append an osxkeychain helper.
  fs.appendFileSync(cfgPath, '\n[credential]\n\thelper = osxkeychain\n', 'utf8');
  // Next spawn must REWRITE (overwrite) the file, dropping the injected helper.
  const g2 = buildAgentCredGuard(hive, 'kevin-1', 'Kevin');
  assert.equal(g2.ok, true);
  cfg = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(!cfg.includes('osxkeychain'), 'respawn rewrites config; injected helper does not persist');
});

test('isCredSuppressionActive validates the whole deny env, not just HOME', (t) => {
  const hive = tmpHive(t);
  const { env } = applyAgentCredGuard(baseEnvWithCreds(), hive, 'angela-1', 'Angela');
  assert.equal(isCredSuppressionActive(env), true);

  // If a real GITHUB_TOKEN leaks back in, suppression is NOT active.
  assert.equal(isCredSuppressionActive({ ...env, GITHUB_TOKEN: 'ghp_leak' }), false);
  // If SSH_AUTH_SOCK leaks back in, not active.
  assert.equal(isCredSuppressionActive({ ...env, SSH_AUTH_SOCK: '/tmp/x' }), false);
  // If the ssh deny command is missing, not active.
  const noSsh = { ...env }; delete noSsh.GIT_SSH_COMMAND;
  assert.equal(isCredSuppressionActive(noSsh), false);
  // If GIT_CONFIG_SYSTEM isn't the null device, not active.
  assert.equal(isCredSuppressionActive({ ...env, GIT_CONFIG_SYSTEM: '/etc/gitconfig' }), false);
});

test('scrubAgentEnv is pure and does not mutate the input', (t) => {
  const hive = tmpHive(t);
  const base = baseEnvWithCreds();
  const before = JSON.stringify(base);
  const guard = buildAgentCredGuard(hive, 'oscar-1', 'Oscar');
  scrubAgentEnv(base, guard.env);
  assert.equal(JSON.stringify(base), before, 'input env must not be mutated');
});

test('non-hive base env (no guard applied) is a no-op path — scrub only removes creds when guard given', (t) => {
  // scrubAgentEnv itself always strips creds; the pty wiring only CALLS it for
  // hive agents. Here we assert the strip happens given a guard env, and that a
  // benign var with a forge-ish but non-secret name survives.
  const hive = tmpHive(t);
  const guard = buildAgentCredGuard(hive, 'phyllis-1', 'Phyllis');
  const out = scrubAgentEnv(
    { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'owner/repo', GH_REPO: 'owner/repo', PATH: '/bin' },
    guard.env
  );
  assert.equal(out.GITHUB_TOKEN, undefined, 'token stripped');
  assert.equal(out.GITHUB_REPOSITORY, 'owner/repo', 'non-secret forge var (repository name) preserved');
  assert.equal(out.GH_REPO, 'owner/repo', 'non-secret gh repo var preserved');
});
