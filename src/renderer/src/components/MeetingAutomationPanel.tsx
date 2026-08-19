import { useCallback, useEffect, useState } from 'react';
import { PixelButton } from './PixelButton';

/**
 * MeetingAutomationPanel (Phase J) — the calendar + auto-arm control surface, kept
 * separate from the already-large MeetingsTab.
 *
 * Three sections:
 *   1. Connected accounts — "Sign in with Google / Microsoft" (OAuth), status, unlink,
 *      and the "let office agents use this" toggle.
 *   2. Calendar — enable reading + pick which accounts to poll + upcoming events list.
 *   3. Auto-arm — consent-gated toggle so a detected meeting / live calendar event pops
 *      a pre-focused Record prompt (never silent). Optional countdown auto-accept.
 *
 * Everything flows through window.cth.* (typed preload bridge).
 */

type OAuthAccount = { id: string; provider: 'google' | 'microsoft'; label: string; scopes: string[]; status: string; exposeToWorkers?: boolean };
type UpcomingEvent = {
  accountId: string; provider: string; id: string; title: string;
  startsAt: number; endsAt: number; allDay: boolean; response: string;
  meetingProvider: string; hasJoin: boolean; organizer?: string;
};
type MeetingSettings = Record<string, unknown>;

const CONSENT_COPY =
  'Auto-arm will pop a pre-focused "Record now" prompt (with an OS notification) when a ' +
  'meeting/call is detected on screen, or when a calendar event with a join link is live. ' +
  'It NEVER records silently — you confirm each time (or let a visible, cancellable ' +
  'countdown accept it). You are responsible for informing participants where recording ' +
  'consent is required. Recording only starts if Screen Recording + Microphone permissions ' +
  'are granted. Enable auto-arm?';

function statusPill(status: string): { text: string; color: string } {
  switch (status) {
    case 'connected': return { text: 'connected ✓', color: '#3fb950' };
    case 'refreshing': return { text: 'refreshing…', color: '#d29922' };
    case 'needs_relink': return { text: 'needs sign-in', color: '#f85149' };
    default: return { text: status, color: '#8b949e' };
  }
}

export function MeetingAutomationPanel({
  settings, onSettingsChanged
}: {
  settings: MeetingSettings;
  onSettingsChanged: () => void;
}): JSX.Element {
  const [accounts, setAccounts] = useState<OAuthAccount[]>([]);
  const [providers, setProviders] = useState<{ google: boolean; microsoft: boolean }>({ google: false, microsoft: false });
  const [upcoming, setUpcoming] = useState<UpcomingEvent[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [permOk, setPermOk] = useState(true);

  const s = settings as {
    calendarEnabled?: boolean; autoArm?: boolean; autoArmFromCalendar?: boolean;
    autoArmCountdownAccept?: boolean; autoArmCountdownMs?: number; autoArmLeadMs?: number;
    calendarAccountIds?: string[]; autoArmConsentVersion?: number;
  };

  const reload = useCallback(() => {
    window.cth.oauthList().then((a) => setAccounts(a as OAuthAccount[])).catch(() => {});
    window.cth.oauthProviders().then(setProviders).catch(() => {});
    window.cth.calendarUpcoming().then((u) => setUpcoming(u as unknown as UpcomingEvent[])).catch(() => {});
    window.cth.meetingArmStatus().then((st) => setPermOk(!!st.permissionsOk)).catch(() => {});
  }, []);

  useEffect(() => {
    reload();
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [reload]);

  // Live calendar-upcoming pushes.
  useEffect(() => {
    const off = window.cth.onMeetingEvent(({ event, payload }) => {
      if (event === 'calendar-upcoming') setUpcoming((payload as UpcomingEvent[]) ?? []);
      if (event === 'auto-arm-needs-permission') setPermOk(false);
    });
    return off;
  }, []);

  const patch = useCallback(async (p: MeetingSettings) => {
    setErr(null);
    const res = await window.cth.meetingSetSettings(p);
    if (!res.ok) setErr(res.error ?? 'could not save');
    onSettingsChanged();
    reload();
  }, [onSettingsChanged, reload]);

  const link = useCallback(async (provider: 'google' | 'microsoft') => {
    setBusy('link:' + provider); setErr(null);
    try {
      const res = await window.cth.oauthLink(provider);
      if (!res.ok) setErr(res.error ?? 'sign-in failed');
      reload();
    } finally { setBusy(null); }
  }, [reload]);

  const unlink = useCallback(async (id: string) => {
    if (!confirm('Sign out and remove this account? Its stored tokens are deleted.')) return;
    setBusy('unlink:' + id);
    try { await window.cth.oauthUnlink(id); reload(); } finally { setBusy(null); }
  }, [reload]);

  const toggleCalendarAccount = useCallback((id: string) => {
    const cur = new Set(s.calendarAccountIds ?? []);
    if (cur.has(id)) cur.delete(id); else cur.add(id);
    void patch({ calendarAccountIds: [...cur] });
  }, [patch, s.calendarAccountIds]);

  // Enabling auto-arm requires a native confirmation + recorded consent version.
  const enableAutoArm = useCallback(async () => {
    if (!confirm(CONSENT_COPY)) return;
    await window.cth.meetingConsentAutoArm(true);
    await patch({ autoArm: true });
  }, [patch]);

  const disableAutoArm = useCallback(async () => {
    await patch({ autoArm: false });
  }, [patch]);

  const consented = (s.autoArmConsentVersion ?? 0) >= 1;
  const label = (p: string): string => (p === 'google' ? 'Google' : 'Microsoft');
  const box: React.CSSProperties = { border: '2px solid var(--cth-ink-700)', padding: 12, marginBottom: 12, background: 'var(--cth-cream-50)' };
  const h: React.CSSProperties = { fontWeight: 700, marginBottom: 8, fontSize: 13 };
  const sub: React.CSSProperties = { fontSize: 11, opacity: 0.75, marginBottom: 8, lineHeight: 1.4 };

  return (
    <div>
      {err && <div style={{ color: '#f85149', fontSize: 12, marginBottom: 8 }}>{err}</div>}

      {/* ── 1. Connected accounts ── */}
      <div style={box}>
        <div style={h}>Connected accounts (email + calendar)</div>
        <div style={sub}>
          Sign in once — the app keeps you connected and refreshes access automatically
          (read-only mail + calendar). Opens your default browser.
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <PixelButton size="sm" disabled={!providers.google || busy === 'link:google'} onClick={() => link('google')}
            title={providers.google ? '' : 'Google sign-in not configured — see OAUTH_SETUP.md'}>
            {busy === 'link:google' ? 'Signing in…' : 'Sign in with Google'}
          </PixelButton>
          <PixelButton size="sm" disabled={!providers.microsoft || busy === 'link:microsoft'} onClick={() => link('microsoft')}
            title={providers.microsoft ? '' : 'Microsoft sign-in not configured — see OAUTH_SETUP.md'}>
            {busy === 'link:microsoft' ? 'Signing in…' : 'Sign in with Microsoft'}
          </PixelButton>
        </div>
        {(!providers.google || !providers.microsoft) && (
          <div style={{ fontSize: 10, opacity: 0.7, marginBottom: 8 }}>
            {!providers.google && 'Google '}
            {(!providers.google && !providers.microsoft) && '+ '}
            {!providers.microsoft && 'Microsoft '}
            sign-in {(!providers.google && !providers.microsoft) ? 'buttons are' : 'button is'} greyed out until you add a free OAuth client id (see docs/meeting-recorder/OAUTH_SETUP.md).
          </div>
        )}
        {accounts.length === 0 && <div style={{ fontSize: 11, opacity: 0.6 }}>No accounts linked yet.</div>}
        {accounts.map((a) => {
          const pill = statusPill(a.status);
          return (
            <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', borderTop: '1px solid var(--cth-cream-300)' }}>
              <span style={{ fontSize: 12, fontWeight: 600 }}>{label(a.provider)}</span>
              <span style={{ fontSize: 11, opacity: 0.8, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.label || a.id}</span>
              <span style={{ fontSize: 10, color: pill.color }}>{pill.text}</span>
              {a.status === 'needs_relink' && (
                <PixelButton size="sm" variant="secondary" onClick={() => link(a.provider)}>Re-sign in</PixelButton>
              )}
              <PixelButton size="sm" variant="ghost" disabled={busy === 'unlink:' + a.id} onClick={() => unlink(a.id)}>Sign out</PixelButton>
            </div>
          );
        })}
      </div>

      {/* ── 2. Calendar ── */}
      <div style={box}>
        <div style={h}>Calendar</div>
        <div style={sub}>Read upcoming meetings so the office can show what&apos;s coming up and (optionally) auto-arm when one is live.</div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 8 }}>
          <input type="checkbox" checked={s.calendarEnabled === true} onChange={(e) => void patch({ calendarEnabled: e.target.checked })} />
          Read my calendar
        </label>
        {s.calendarEnabled && accounts.length > 0 && (
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 11, opacity: 0.75, marginBottom: 4 }}>Poll these calendars:</div>
            {accounts.map((a) => (
              <label key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                <input type="checkbox" checked={(s.calendarAccountIds ?? []).includes(a.id)} onChange={() => toggleCalendarAccount(a.id)} />
                {label(a.provider)} · {a.label || a.id}
              </label>
            ))}
          </div>
        )}
        {s.calendarEnabled && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Upcoming ({upcoming.length})</div>
            {upcoming.length === 0 && <div style={{ fontSize: 11, opacity: 0.6 }}>Nothing scheduled in the next 12h (or still loading).</div>}
            {upcoming.slice(0, 8).map((e) => (
              <div key={`${e.accountId}:${e.id}:${e.startsAt}`} style={{ fontSize: 11, padding: '3px 0', display: 'flex', gap: 8 }}>
                <span style={{ opacity: 0.7, minWidth: 92 }}>{new Date(e.startsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{e.title}</span>
                {e.hasJoin && <span style={{ fontSize: 9, color: '#3fb950' }}>{e.meetingProvider !== 'unknown' ? e.meetingProvider : 'join'}</span>}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── 3. Auto-arm ── */}
      <div style={box}>
        <div style={h}>Auto-arm (never silent)</div>
        <div style={sub}>
          When a meeting/call is detected — or a calendar event with a join link is live —
          pop a pre-focused Record prompt + OS notification. You still confirm (or let a
          cancellable countdown accept it). Nothing is ever recorded without this prompt.
        </div>
        {!permOk && (
          <div style={{ fontSize: 11, color: '#d29922', marginBottom: 8 }}>
            ⚠ Screen Recording + Microphone permission not granted — auto-arm will prompt but can&apos;t start until you grant both in System Settings → Privacy &amp; Security.
          </div>
        )}
        {!consented || s.autoArm !== true ? (
          <PixelButton size="sm" onClick={enableAutoArm}>Enable auto-arm…</PixelButton>
        ) : (
          <>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 6 }}>
              <input type="checkbox" checked readOnly />
              Auto-arm ON
              <PixelButton size="sm" variant="ghost" onClick={disableAutoArm}>Turn off</PixelButton>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, marginBottom: 6, marginLeft: 16 }}>
              <input type="checkbox" checked={s.autoArmFromCalendar === true} onChange={(e) => void patch({ autoArmFromCalendar: e.target.checked })} />
              Also arm from live calendar events
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, marginLeft: 16 }}>
              <input type="checkbox" checked={s.autoArmCountdownAccept === true} onChange={(e) => void patch({ autoArmCountdownAccept: e.target.checked })} />
              Auto-accept after a {Math.round((s.autoArmCountdownMs ?? 5000) / 1000)}s cancellable countdown
            </label>
          </>
        )}
      </div>
    </div>
  );
}
