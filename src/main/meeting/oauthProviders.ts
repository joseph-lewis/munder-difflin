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
 *   2. built-in placeholder below (empty by default → the flow reports "not configured"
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
  /** How this provider wants the loopback redirect. Google accepts an ephemeral
   *  127.0.0.1:<port>; Microsoft's desktop registration expects a fixed
   *  http://localhost (any port) — so we bind an ephemeral port but present the URI
   *  as http://localhost:<port> for MS and http://127.0.0.1:<port> for Google. */
  loopbackHost: '127.0.0.1' | 'localhost';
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

export function providerSpec(id: OAuthProviderId): OAuthProviderSpec {
  if (id === 'google') {
    return {
      id: 'google',
      displayName: 'Google',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenHost: 'oauth2.googleapis.com',
      clientId: envId('MD_GOOGLE_OAUTH_CLIENT_ID'),
      scopes: GOOGLE_SCOPES,
      loopbackHost: '127.0.0.1',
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
    clientId: envId('MD_MS_OAUTH_CLIENT_ID'),
    scopes: MS_SCOPES,
    loopbackHost: 'localhost',
    extraAuthParams: { prompt: 'select_account' }
  };
}

/** Is a provider ready to run (has a client id)? */
export function providerConfigured(id: OAuthProviderId): boolean {
  return providerSpec(id).clientId.length > 0;
}
