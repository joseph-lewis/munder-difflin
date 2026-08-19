/**
 * OAuth (Phase J) — interactive "Sign in with Google / Microsoft" via the SYSTEM
 * browser + a loopback redirect, PKCE-S256, no client secret.
 *
 * Flow (per account link):
 *   1. Bind a short-lived HTTP listener on 127.0.0.1:<ephemeral> BEFORE opening the
 *      browser (so the redirect can never race a not-yet-listening socket).
 *   2. Open the provider's auth URL in the user's DEFAULT browser (shell.openExternal)
 *      with a high-entropy `state`, a random callback path, and the PKCE challenge.
 *   3. The provider redirects back to our loopback path; we validate method + exact
 *      path + `state`, extract `code`, and immediately tear the listener down.
 *   4. Exchange `code` + `code_verifier` at the token endpoint (host-pinned, redirect-
 *      refusing) for access + refresh tokens.
 *
 * SECURITY (Codex plan review):
 *   - PKCE-S256; high-entropy state + callback path; exact method/path checks.
 *   - One active flow per process; short timeout; guaranteed listener shutdown.
 *   - Token/authorization HOSTS are pinned; token exchange refuses redirects.
 *   - Tokens and provider error bodies NEVER cross IPC or hit logs — callers get a
 *     redacted {ok, accountLabel, scopes} or a fixed error string.
 */
import { createServer, type Server } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { shell } from 'electron';
import type { AddressInfo } from 'node:net';
import { providerSpec, type OAuthProviderSpec } from './oauthProviders';
import type { OAuthProviderId } from '../../shared/integrations';
import type { OAuthTokenBundle } from '../integrations';

const FLOW_TIMEOUT_MS = 3 * 60_000;   // user has 3 min to complete the browser consent
const TOKEN_TIMEOUT_MS = 15_000;

/** base64url without padding. */
function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(64));                 // 43–128 chars, high entropy
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** Only one interactive flow at a time (a second "Sign in" while one is pending must
 *  not hijack the first's listener/state). */
let flowInFlight = false;

export interface OAuthResult {
  ok: true;
  bundle: OAuthTokenBundle;
  /** Best-effort account label (email/UPN) parsed from the id_token, or '' . */
  label: string;
  /** Granted scopes (from the token response, falling back to requested). */
  scopes: string[];
}
export type OAuthOutcome = OAuthResult | { ok: false; error: string };

/** Parse the `email`/`preferred_username` claim out of an id_token WITHOUT verifying
 *  the signature (display-only; we never trust it for authz). Returns '' on any doubt. */
function labelFromIdToken(idToken: string | undefined): string {
  if (!idToken || typeof idToken !== 'string') return '';
  const parts = idToken.split('.');
  if (parts.length < 2) return '';
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const v = payload.email || payload.preferred_username || payload.upn || '';
    return typeof v === 'string' ? v.slice(0, 200) : '';
  } catch {
    return '';
  }
}

/** Shape of a provider token response (both Google + MS use these field names). */
interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;   // seconds
  scope?: string;
  token_type?: string;
  id_token?: string;
  error?: string;
}

/** POST an x-www-form-urlencoded body to the token endpoint, host-pinned, refusing
 *  redirects (a 3xx must never carry the code/verifier elsewhere). Returns the parsed
 *  JSON or a fixed error — never the raw provider error body. */
async function postToken(
  spec: OAuthProviderSpec,
  form: Record<string, string>
): Promise<{ ok: true; data: TokenResponse } | { ok: false; error: string }> {
  const url = new URL(spec.tokenUrl);
  if (url.hostname !== spec.tokenHost) return { ok: false, error: 'token host mismatch' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  timer.unref?.();
  try {
    const body = new URLSearchParams(form).toString();
    const resp = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body,
      redirect: 'manual',
      signal: controller.signal
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      return { ok: false, error: 'token endpoint redirect refused' };
    }
    // Read a size-capped body by STREAMING (don't buffer an unbounded body first).
    const MAX_TOKEN_BODY = 100_000;
    const declared = Number(resp.headers.get('content-length') || '0');
    if (declared && declared > MAX_TOKEN_BODY) return { ok: false, error: 'token response too large' };
    const reader = resp.body?.getReader();
    let text: string;
    if (!reader) {
      text = (await resp.text()).slice(0, MAX_TOKEN_BODY);
    } else {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_TOKEN_BODY) { try { await reader.cancel(); } catch { /* noop */ } return { ok: false, error: 'token response too large' }; }
          chunks.push(value);
        }
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    }
    let data: TokenResponse;
    try { data = JSON.parse(text) as TokenResponse; } catch { return { ok: false, error: 'bad token JSON' }; }
    if (!resp.ok || data.error || !data.access_token) {
      // Do NOT surface the provider's error body (may include hints/tokens) — a fixed
      // string with the redacted error CODE only.
      const code = typeof data.error === 'string' ? data.error.slice(0, 64).replace(/[^a-z_]/gi, '') : `http_${resp.status}`;
      return { ok: false, error: `token exchange failed (${code || 'unknown'})` };
    }
    return { ok: true, data };
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'AbortError';
    return { ok: false, error: timedOut ? 'token exchange timed out' : 'token exchange failed' };
  } finally {
    clearTimeout(timer);
  }
}

/** Build the durable bundle from a token response, preserving a prior refresh token
 *  when the provider omits one (Google omits it on refresh; on initial consent with
 *  prompt=consent it is present). */
function bundleFromResponse(
  provider: OAuthProviderId,
  data: TokenResponse,
  priorRefresh: string | undefined
): OAuthTokenBundle {
  const refresh = (typeof data.refresh_token === 'string' && data.refresh_token) ? data.refresh_token : (priorRefresh ?? '');
  const expiresInMs = Math.max(0, (typeof data.expires_in === 'number' ? data.expires_in : 3600)) * 1000;
  return {
    v: 1,
    provider,
    accessToken: data.access_token ?? '',
    refreshToken: refresh,
    expiresAt: Date.now() + expiresInMs,
    scope: typeof data.scope === 'string' ? data.scope : '',
    tokenType: typeof data.token_type === 'string' ? data.token_type : 'Bearer'
  };
}

/** Refresh an access token using a stored refresh token. Exported for the token
 *  manager. Host-pinned; preserves the refresh token when the provider omits it. */
export async function refreshAccessToken(
  provider: OAuthProviderId,
  refreshToken: string
): Promise<{ ok: true; bundle: OAuthTokenBundle } | { ok: false; error: string; invalidGrant?: boolean }> {
  const spec = providerSpec(provider);
  if (!spec.clientId) return { ok: false, error: 'provider not configured' };
  if (!refreshToken) return { ok: false, error: 'no refresh token' };
  const res = await postToken(spec, {
    client_id: spec.clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    // Some Graph flows want the scope echoed; Google ignores it on refresh.
    scope: spec.scopes.join(' ')
  });
  if (!res.ok) {
    // invalid_grant = the refresh token is dead (revoked/expired) → caller must relink.
    const invalidGrant = /invalid_grant/i.test(res.error);
    return { ok: false, error: res.error, invalidGrant };
  }
  return { ok: true, bundle: bundleFromResponse(provider, res.data, refreshToken) };
}

/** Minimal HTML shown in the browser tab after the redirect, so the user knows to
 *  return to the app. No secrets, no reflection of query params. */
const DONE_HTML = (ok: boolean): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Munder Difflin</title></head>` +
  `<body style="font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;` +
  `display:flex;align-items:center;justify-content:center;height:100vh;margin:0">` +
  `<div style="text-align:center"><h2>${ok ? '✓ Signed in' : '✗ Sign-in failed'}</h2>` +
  `<p>You can close this tab and return to Munder Difflin.</p></div></body></html>`;

/**
 * Run the interactive OAuth flow for a provider. Resolves with the token bundle +
 * a display label + granted scopes, or a fixed error. Never throws to the caller.
 */
export async function runOAuthFlow(provider: OAuthProviderId): Promise<OAuthOutcome> {
  const spec = providerSpec(provider);
  if (!spec.clientId) return { ok: false, error: `${spec.displayName} sign-in is not configured (set its OAuth client id — see docs/meeting-recorder/OAUTH_SETUP.md)` };
  if (flowInFlight) return { ok: false, error: 'another sign-in is already in progress' };
  flowInFlight = true;

  const state = b64url(randomBytes(32));
  // Google's loopback flow accepts any path → use a high-entropy random one for extra
  // local isolation. Microsoft matches the path, so it dictates a FIXED registered path.
  const callbackPath = spec.callbackPath === 'random' ? `/cb/${b64url(randomBytes(16))}` : spec.callbackPath;
  const { verifier, challenge } = makePkce();

  let server: Server | undefined;
  // The port is captured ONCE at listen() time and reused for BOTH the auth request
  // and the token exchange (a drifting port would fail the redirect_uri match).
  let boundPort = 0;
  // The exact redirect_uri sent in the auth request; the token exchange MUST reuse it
  // byte-for-byte, so we compute it once at listen() time.
  let authRedirectUri = '';
  // Claimed the moment the FIRST valid-state callback arrives, so a second concurrent
  // valid-state request (or a stray hit during the exchange) can't race a second
  // exchange or cancel the in-flight one.
  let claimed = false;
  const cleanup = (): void => {
    try { server?.close(); } catch { /* best-effort */ }
    server = undefined;
    flowInFlight = false;
  };

  return await new Promise<OAuthOutcome>((resolve) => {
    let settled = false;
    const finish = (out: OAuthOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(out);
    };

    const timeout = setTimeout(() => finish({ ok: false, error: 'sign-in timed out' }), FLOW_TIMEOUT_MS);
    timeout.unref?.();

    server = createServer((req, res) => {
      // Only the exact callback path + GET is honoured; anything else is a 404 and
      // does NOT settle the flow (a stray probe can't cancel a legitimate consent).
      const reqUrl = req.url || '';
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET') { res.writeHead(405); res.end(); return; }
      const parsed = (() => { try { return new URL(reqUrl, `http://${spec.loopbackHost}`); } catch { return null; } })();
      if (!parsed || parsed.pathname !== callbackPath) { res.writeHead(404); res.end(); return; }

      const gotState = parsed.searchParams.get('state') || '';
      const code = parsed.searchParams.get('code') || '';
      const err = parsed.searchParams.get('error') || '';
      // A missing/wrong state is a stray or CSRF probe — REFUSE it WITHOUT settling the
      // flow (a local process hitting the path with a bad state must not cancel the
      // user's legitimate consent that may still be in progress).
      if (!gotState || gotState !== state) { res.writeHead(400); res.end(); return; }
      // First valid-state callback wins and CLAIMS the flow; ignore any later ones so
      // two valid codes can't both be exchanged.
      if (claimed) { res.writeHead(409); res.end(); return; }
      claimed = true;
      if (err || !code) {
        res.writeHead(400, { 'Content-Type': 'text/html' }); res.end(DONE_HTML(false));
        finish({ ok: false, error: 'authorization denied' });
        return;
      }
      // Respond to the browser immediately, then STOP LISTENING before the exchange so
      // no further request can touch this flow, then exchange the code server-side.
      res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(DONE_HTML(true));
      try { server?.close(); } catch { /* best-effort */ }

      // MUST byte-match the redirect_uri sent in the authorization request.
      void postToken(spec, {
        client_id: spec.clientId,
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: authRedirectUri
      }).then((tok) => {
        if (!tok.ok) { finish({ ok: false, error: tok.error }); return; }
        const bundle = bundleFromResponse(provider, tok.data, undefined);
        if (!bundle.refreshToken) {
          // Without a refresh token the link won't persist — treat as a soft failure so
          // the user is told to retry (Google needs prompt=consent, which we set).
          finish({ ok: false, error: 'no refresh token returned — retry sign-in and grant offline access' });
          return;
        }
        finish({
          ok: true,
          bundle,
          label: labelFromIdToken(tok.data.id_token),
          scopes: (bundle.scope || spec.scopes.join(' ')).split(/\s+/).filter(Boolean)
        });
      });
    });

    server.on('error', () => finish({ ok: false, error: 'could not start local sign-in listener' }));

    // Bind BEFORE opening the browser so the redirect can't beat us to the socket.
    // Bind the SAME loopback literal we advertise so the browser's callback reaches the
    // exact socket we're listening on (Google → 127.0.0.1 IPv4 literal, avoiding the
    // dual-stack ::1 hang; Microsoft → localhost, matching its registered redirect).
    server.listen(0, spec.loopbackHost, () => {
      const addr = server?.address() as AddressInfo | null;
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      if (!port) { finish({ ok: false, error: 'could not bind local sign-in listener' }); return; }
      boundPort = port;
      // For the root path advertise `http://host:port` (no trailing component) — MS
      // registers `http://localhost` and matches path exactly. For a random Google path
      // advertise it verbatim.
      authRedirectUri = callbackPath === '/'
        ? `http://${spec.loopbackHost}:${port}/`
        : `http://${spec.loopbackHost}:${port}${callbackPath}`;
      const authUrl = new URL(spec.authUrl);
      authUrl.searchParams.set('client_id', spec.clientId);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('redirect_uri', authRedirectUri);
      authUrl.searchParams.set('scope', spec.scopes.join(' '));
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      for (const [k, v] of Object.entries(spec.extraAuthParams ?? {})) authUrl.searchParams.set(k, v);
      shell.openExternal(authUrl.toString()).catch(() => finish({ ok: false, error: 'could not open the browser' }));
    });
  });
}
