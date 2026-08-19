/**
 * OAuth accounts registry (Phase J, main process) — config-backed CRUD over
 * ConnectedAccount metadata + a shared TokenManager, keeping index.ts thin.
 *
 * Accounts are the durable result of "Sign in with Google/Microsoft". Metadata lives in
 * config.connectedAccounts (no tokens); tokens live encrypted under oauth:<id> via
 * integrations.setOAuthTokens. This module owns the glue.
 */
import { readConfig, writeConfig } from '../config';
import {
  oauthRefFor, type ConnectedAccount, type OAuthProviderId
} from '../../shared/integrations';
import {
  setOAuthTokens, getOAuthTokens, deleteSecret, type OAuthTokenBundle
} from '../integrations';
import { runOAuthFlow } from './oauth';
import { TokenManager, type AccountStatus } from './tokenManager';
import { INTEGRATION_SLUG_RE } from '../../shared/integrations';

/** All connected accounts (metadata only). */
export function listAccounts(): ConnectedAccount[] {
  return readConfig().connectedAccounts ?? [];
}

export function getAccount(id: string): ConnectedAccount | undefined {
  return listAccounts().find((a) => a.id === id);
}

/** Renderer-safe list (already token-free; ConnectedAccount carries no secret). */
export function listAccountsRedacted(): ConnectedAccount[] {
  return listAccounts();
}

function upsertAccount(acc: ConnectedAccount): void {
  const next = listAccounts().filter((a) => a.id !== acc.id);
  next.push(acc);
  writeConfig({ connectedAccounts: next });
}

/** Update just the redacted status (used by the TokenManager). Best-effort. */
export function setAccountStatus(id: string, status: AccountStatus): void {
  const acc = getAccount(id);
  if (!acc) return;
  if (acc.status === status) return;
  upsertAccount({ ...acc, status, updatedAt: Date.now() });
}

/** Ids that have been unlinked — a refresh already in flight when unlink() ran must NOT
 *  resurrect the account's tokens by writing a fresh bundle afterwards (Codex review
 *  P2-10). We consult this set before every saveBundle. */
const unlinked = new Set<string>();

/** The shared TokenManager — the ONE place email/calendar get a fresh access token. */
export const tokenManager = new TokenManager({
  loadBundle: (accountId) => getOAuthTokens(oauthRefFor(accountId)),
  // Refuse to persist tokens for an account that no longer exists / was just unlinked,
  // so an in-flight refresh can't recreate its encrypted secret after removal.
  saveBundle: (accountId, bundle) => {
    if (unlinked.has(accountId) || !getAccount(accountId)) return false;
    return setOAuthTokens(oauthRefFor(accountId), bundle).ok;
  },
  providerOf: (accountId) => getAccount(accountId)?.provider,
  setStatus: (accountId, status) => setAccountStatus(accountId, status)
});

/** Derive a stable account id for a provider+label (so re-linking the same identity
 *  updates rather than duplicates). Falls back to a provider-N slug. */
function accountIdFor(provider: OAuthProviderId, label: string): string {
  const base = `${provider}-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`.slice(0, 40);
  const cleaned = base.replace(/-+$/g, '');
  if (INTEGRATION_SLUG_RE.test(cleaned)) return cleaned;
  // Fallback: provider + short random suffix.
  return `${provider}-acct`.slice(0, 40);
}

/**
 * Run the interactive sign-in for a provider and persist the account + tokens.
 * Returns a redacted result (never a token). Idempotent per identity: re-linking the
 * same email updates the existing account.
 */
export async function linkAccount(provider: OAuthProviderId):
  Promise<{ ok: true; account: ConnectedAccount } | { ok: false; error: string }> {
  if (provider !== 'google' && provider !== 'microsoft') return { ok: false, error: 'unknown provider' };
  const res = await runOAuthFlow(provider);
  if (!res.ok) return { ok: false, error: res.error };
  const label = res.label || `${provider} account`;
  // Prefer a deterministic id from the identity; if an existing account already has
  // this label+provider, reuse its id.
  const existing = listAccounts().find((a) => a.provider === provider && a.label === label);
  const id = existing?.id ?? uniqueId(accountIdFor(provider, label));
  unlinked.delete(id); // a fresh link clears any prior unlink tombstone for this id
  const saved = setOAuthTokens(oauthRefFor(id), res.bundle);
  if (!saved.ok) return { ok: false, error: saved.error || 'could not store tokens' };
  const now = Date.now();
  const account: ConnectedAccount = {
    id, provider, label, scopes: res.scopes, status: 'connected',
    exposeToWorkers: existing?.exposeToWorkers ?? false,
    createdAt: existing?.createdAt ?? now, updatedAt: now
  };
  upsertAccount(account);
  return { ok: true, account };
}

/** Ensure the id is unique among existing accounts (append -2, -3, … if needed). */
function uniqueId(base: string): string {
  const ids = new Set(listAccounts().map((a) => a.id));
  if (!ids.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const cand = `${base.slice(0, 37)}-${n}`;
    if (!ids.has(cand)) return cand;
  }
  return `${base.slice(0, 36)}-${Date.now() % 1000}`;
}

/** Remove an account + its stored tokens. */
export function unlinkAccount(id: string): { ok: boolean } {
  // Tombstone the id FIRST so any refresh currently in flight for it can't re-save its
  // bundle after we delete the secret below (Codex review P2-10).
  unlinked.add(id);
  const next = listAccounts().filter((a) => a.id !== id);
  writeConfig({ connectedAccounts: next });
  deleteSecret(oauthRefFor(id));
  // Also drop it from any meeting.calendarAccountIds selection.
  const m = readConfig().meeting ?? {};
  if (Array.isArray(m.calendarAccountIds) && m.calendarAccountIds.includes(id)) {
    writeConfig({ meeting: { ...m, calendarAccountIds: m.calendarAccountIds.filter((x) => x !== id) } });
  }
  return { ok: true };
}

/** Get a fresh access token for an account (via the shared TokenManager). */
export function accessTokenFor(accountId: string): Promise<string | null> {
  return tokenManager.getAccessToken(accountId);
}

/** Force a token refresh for an account (used on a 401 to recover a revoked-but-unexpired
 *  access token before the expiry-skew window). */
export function forceRefreshFor(accountId: string): Promise<string | null> {
  return tokenManager.forceRefresh(accountId);
}

/** Accounts selected for calendar polling (id + provider), skipping needs_relink. */
export function calendarAccounts(): Array<{ accountId: string; provider: OAuthProviderId }> {
  const ids = new Set(readConfig().meeting?.calendarAccountIds ?? []);
  return listAccounts()
    .filter((a) => ids.has(a.id) && a.status !== 'needs_relink')
    .map((a) => ({ accountId: a.id, provider: a.provider }));
}

export type { OAuthTokenBundle };
