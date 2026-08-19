/**
 * TokenManager (Phase J) — the SINGLE place every consumer (email + calendar) gets a
 * fresh access token for a connected OAuth account.
 *
 * Responsibilities (Codex plan review):
 *   - Refresh an access token just BEFORE it expires (skew window), lazily on demand.
 *   - SINGLE-FLIGHT: concurrent callers for the same account share one in-flight
 *     refresh (no refresh stampede, no racing writes to the encrypted store).
 *   - Preserve a Google refresh token across refreshes that omit it; accept a rotated
 *     Microsoft refresh token.
 *   - Distinguish a transient failure (retry later, stay 'connected') from a definitive
 *     invalid_grant (mark the account 'needs_relink').
 *   - Expose only REDACTED state to callers/renderer; never a token or provider error.
 *
 * Persistence is delegated to integrations.ts (encrypted, atomic). Account metadata
 * (status/label) is delegated via injected setters so this file stays free of config
 * import cycles and is unit-testable.
 */
import type { OAuthProviderId } from '../../shared/integrations';
import type { OAuthTokenBundle } from '../integrations';
import { refreshAccessToken } from './oauth';

/** Refresh when the token has < this long left (or is already expired). */
const EXPIRY_SKEW_MS = 120_000; // 2 min

export type AccountStatus = 'connected' | 'refreshing' | 'needs_relink' | 'error';

export interface TokenManagerDeps {
  /** Load the stored token bundle for an account (decrypted, validated). */
  loadBundle: (accountId: string) => OAuthTokenBundle | undefined;
  /** Persist an updated bundle (encrypted, atomic). */
  saveBundle: (accountId: string, bundle: OAuthTokenBundle) => boolean;
  /** Which provider an account uses. */
  providerOf: (accountId: string) => OAuthProviderId | undefined;
  /** Update the redacted account status in config (best-effort). */
  setStatus?: (accountId: string, status: AccountStatus) => void;
  /** Injectable refresh (defaults to the real oauth.ts one) — for tests. */
  refresh?: (provider: OAuthProviderId, refreshToken: string) =>
    Promise<{ ok: true; bundle: OAuthTokenBundle } | { ok: false; error: string; invalidGrant?: boolean }>;
  /** Injectable clock. */
  now?: () => number;
}

export class TokenManager {
  private readonly deps: TokenManagerDeps;
  private readonly inflight = new Map<string, Promise<string | null>>();
  private readonly now: () => number;
  private readonly refresh: NonNullable<TokenManagerDeps['refresh']>;

  constructor(deps: TokenManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.refresh = deps.refresh ?? refreshAccessToken;
  }

  /**
   * Get a valid access token for an account, refreshing if necessary. Returns null when
   * the account is unusable (missing/needs relink/transient failure) — the caller then
   * treats the source as unavailable rather than erroring the whole pipeline.
   */
  async getAccessToken(accountId: string): Promise<string | null> {
    const bundle = this.deps.loadBundle(accountId);
    if (!bundle) return null;
    // Still fresh enough → use it directly.
    if (bundle.expiresAt - this.now() > EXPIRY_SKEW_MS && bundle.accessToken) {
      return bundle.accessToken;
    }
    // Coalesce concurrent refreshes for the same account.
    const existing = this.inflight.get(accountId);
    if (existing) return existing;
    const p = this.doRefresh(accountId, bundle).finally(() => this.inflight.delete(accountId));
    this.inflight.set(accountId, p);
    return p;
  }

  private async doRefresh(accountId: string, bundle: OAuthTokenBundle): Promise<string | null> {
    const provider = this.deps.providerOf(accountId) ?? bundle.provider;
    if (!bundle.refreshToken) { this.deps.setStatus?.(accountId, 'needs_relink'); return null; }
    this.deps.setStatus?.(accountId, 'refreshing');
    const res = await this.refresh(provider, bundle.refreshToken);
    if (!res.ok) {
      if (res.invalidGrant) {
        // Dead refresh token — the user must sign in again.
        this.deps.setStatus?.(accountId, 'needs_relink');
      } else {
        // Transient (network/provider throttle) — stay usable, retry next call.
        this.deps.setStatus?.(accountId, 'error');
      }
      return null;
    }
    // Preserve a refresh token the provider omitted (Google), accept a rotated one (MS).
    const next: OAuthTokenBundle = {
      ...res.bundle,
      refreshToken: res.bundle.refreshToken || bundle.refreshToken
    };
    const saved = this.deps.saveBundle(accountId, next);
    if (!saved) { this.deps.setStatus?.(accountId, 'error'); return null; }
    this.deps.setStatus?.(accountId, 'connected');
    return next.accessToken;
  }

  /** Force-refresh once after a 401 (the access token was revoked mid-flight). Returns
   *  the new token or null. Bypasses the freshness check. */
  async forceRefresh(accountId: string): Promise<string | null> {
    const bundle = this.deps.loadBundle(accountId);
    if (!bundle) return null;
    const existing = this.inflight.get(accountId);
    if (existing) return existing;
    const p = this.doRefresh(accountId, bundle).finally(() => this.inflight.delete(accountId));
    this.inflight.set(accountId, p);
    return p;
  }
}
