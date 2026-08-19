/**
 * OAuth provider registrations (Phase J) — the per-provider constants for the
 * interactive "Sign in with Google / Microsoft" flow.
 *
 * These are PUBLIC client identifiers (PKCE, no client secret). Google desktop apps
 * and Microsoft "public client / native" apps are designed to run WITHOUT a secret —
 * the client_id is an identifier, not a trust anchor (Codex plan review). So it is safe
 * to embed a built-in id; a user (or a private fork) can override with their OWN app's
 * id via env or config, which is what we do here for YOUR free personal app.
 *
 * WHERE THE IDS COME FROM (free, see docs/meeting-recorder/OAUTH_SETUP.md):
 *   - Google:    a "Desktop app" OAuth client in a Google Cloud project. No secret is
 *                needed for the loopback (127.0.0.1) PKCE flow.
 *   - Microsoft: an Entra (Azure AD) app registration typed "Mobile & desktop", with a
 *                redirect of http://localhost, "public client flows" enabled, personal +
 *                work accounts allowed.
 *
 * OVERRIDE ORDER (first non-empty wins):
 *   1. env  MD_GOOGLE_OAUTH_CLIENT_ID / MD_MS_OAUTH_CLIENT_ID
 *   2. config  oauthClientIds.{google,microsoft} (persisted; survives a Finder/Dock
 *      launch that does NOT inherit ~/.zshrc env exports on macOS).
 *   3. built-in placeholder below (empty by default → the flow reports "not configured"
 *      with a link to the setup doc, rather than launching a broken browser round-trip).
 */
import type { OAuthProviderId } from '../../shared/integrations';

export interface OAuthProviderSpec {
  id: OAuthProviderId;
  displayName: string;
  /** Authorization endpoint (browser). Host-pinned at exchange time. */
  authUrl: string;
  /** Token endpoint (server-to-server POST). Host-pinned. */
  tokenUrl: string;
  /** The public client id. Empty ⇒ not configured. */
  clientId: string;
  /** Scopes we request. Read-only mail + calendar + offline access for refresh. */
  scopes: string[];
  /** How this provider wants the loopback redirect host advertised in redirect_uri.
   *  Google's loopback flow accepts an ephemeral 127.0.0.1:<port> with ANY path.
   *  Microsoft ignores the PORT for localhost redirects but MATCHES THE PATH, so it
   *  must use a FIXED, registered path (see `callbackPath`). We always BIND on
   *  127.0.0.1 (IPv4 literal — avoids the dual-stack ::1 hang) and advertise the same
   *  literal so the browser's callback reaches the socket we're actually listening on. */
  loopbackHost: '127.0.0.1' | 'localhost';
  /** The redirect callback path.
   *   - Google (loopback IP): path is flexible, so we use a high-entropy random path
   *     for extra local-process isolation → set `callbackPath: 'random'`.
   *   - Microsoft: the registered redirect URI's PATH must match exactly, and the
   *     random part can't be pre-registered, so a FIXED path is required. We register
   *     and send `http://localhost:<port>/` (root) → set `callbackPath: '/'`. */
  callbackPath: 'random' | string;
  /** The host the token endpoint must resolve to (pinning). */
  tokenHost: string;
  /** Extra static auth params (e.g. Google's access_type=offline & prompt=consent to
   *  guarantee a refresh token). */
  extraAuthParams?: Record<string, string>;
}

const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly'
];

const MS_SCOPES = [
  'openid',
  'email',
  'offline_access',      // ← refresh token
  'User.Read',
  'Mail.Read',
  'Calendars.Read'
];

function envId(key: string): string {
  const v = process.env[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** Client id for a provider: env first, then the persisted config fallback.
 *  The config path matters because a Finder/Dock launch on macOS does NOT inherit
 *  interactive-shell (~/.zshrc) env exports, so an env-only lookup silently greys out
 *  the sign-in buttons. `readConfig` is imported lazily to avoid any import cycle and
 *  to tolerate a config read that isn't ready yet (returns '' → "not configured"). */
function resolveClientId(provider: OAuthProviderId, envKey: string): string {
  const fromEnv = envId(envKey);
  if (fromEnv) return fromEnv;
  try {
    // Lazy require so this leaf module never forms a static cycle with config.ts.
    // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
    const { readConfig } = require('../config') as typeof import('../config');
    const v = readConfig().oauthClientIds?.[provider];
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
}

export function providerSpec(id: OAuthProviderId): OAuthProviderSpec {
  if (id === 'google') {
    return {
      id: 'google',
      displayName: 'Google',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenHost: 'oauth2.googleapis.com',
      clientId: resolveClientId('google', 'MD_GOOGLE_OAUTH_CLIENT_ID'),
      scopes: GOOGLE_SCOPES,
      loopbackHost: '127.0.0.1',
      callbackPath: 'random',
      // access_type=offline + prompt=consent → Google returns a refresh_token (it only
      // does so on the FIRST consent otherwise; prompt=consent forces it every time so
      // a relink always yields a fresh refresh token).
      extraAuthParams: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' }
    };
  }
  // microsoft
  return {
    id: 'microsoft',
    displayName: 'Microsoft',
    // 'common' = personal + work/school accounts.
    authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    tokenHost: 'login.microsoftonline.com',
    clientId: resolveClientId('microsoft', 'MD_MS_OAUTH_CLIENT_ID'),
    scopes: MS_SCOPES,
    // MS ignores the port but matches the PATH for localhost redirects, so we use the
    // ROOT path and register exactly `http://localhost` in the Entra app (see
    // OAUTH_SETUP.md). We still bind 127.0.0.1; the browser hits localhost:<port>/ and
    // Node's loopback serves it.
    loopbackHost: 'localhost',
    callbackPath: '/',
    extraAuthParams: { prompt: 'select_account' }
  };
}

/** Is a provider ready to run (has a client id)? */
export function providerConfigured(id: OAuthProviderId): boolean {
  return providerSpec(id).clientId.length > 0;
}
