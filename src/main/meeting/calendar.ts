/**
 * Calendar (Phase J) — READ-ONLY upcoming-events readers for Google Calendar +
 * Microsoft Graph, feeding the "upcoming meetings" panel and calendar-correlated
 * auto-arm.
 *
 * Both use an access token from the TokenManager (never a raw stored secret). We read
 * OCCURRENCES (expanded recurring instances) in a rolling time window:
 *   - Graph:  GET /me/calendarView?startDateTime&endDateTime  (occurrence-oriented)
 *   - Google: GET /calendars/primary/events?timeMin&timeMax&singleEvents=true
 *
 * SECURITY / PRIVACY (Codex plan review):
 *   - Hosts pinned (graph.microsoft.com / www.googleapis.com); redirect-refusing fetch.
 *   - Join URLs are treated as SECRETS: extracted only from validated meeting hosts,
 *     kept in the normalized event for main-side correlation, but STRIPPED from the
 *     renderer DTO (redactEvent). Never logged, never persisted.
 *   - Event bodies/descriptions are UNTRUSTED text: parsed for join links only, capped,
 *     no instruction following.
 *   - Filters out declined invitations, cancelled, all-day, and free/tentative-free
 *     events for the AUTO-ARM signal (they still appear in the upcoming list, flagged).
 */
import type { OAuthProviderId } from '../../shared/integrations';

/** Which conferencing product a join link points at. */
export type MeetingProvider = 'teams' | 'meet' | 'zoom' | 'webex' | 'unknown';

/** A normalized calendar occurrence (MAIN-side; may contain a join URL secret). */
export interface NormalizedEvent {
  /** Account this came from (ConnectedAccount id). */
  accountId: string;
  provider: OAuthProviderId;
  /** Stable-ish occurrence id (provider event/instance id). */
  id: string;
  title: string;
  startsAt: number;  // epoch ms
  endsAt: number;    // epoch ms
  allDay: boolean;
  /** User's response: accepted/tentative/declined/none/organizer. */
  response: 'accepted' | 'tentative' | 'declined' | 'none' | 'organizer';
  /** Show-as / busy state. */
  busy: boolean;
  cancelled: boolean;
  meetingProvider: MeetingProvider;
  /** SECRET — main only. Stripped from the renderer DTO. */
  joinUrl?: string;
  organizer?: string;
}

/** Renderer-safe DTO — NO join URL, NO body, minimal attendee data. */
export interface UpcomingEventDTO {
  accountId: string;
  provider: OAuthProviderId;
  id: string;
  title: string;
  startsAt: number;
  endsAt: number;
  allDay: boolean;
  response: NormalizedEvent['response'];
  meetingProvider: MeetingProvider;
  /** Whether the event HAS an online-meeting join link (bool only, not the URL). */
  hasJoin: boolean;
  organizer?: string;
}

/** Strip any http(s) URL from a user-facing string. Titles/organizer strings can embed a
 *  join link (e.g. "Join https://zoom.us/j/123 pwd=..."), which is a SECRET; it must
 *  never reach the renderer, an OS notification, or a log line (Codex review P2-13). */
export function scrubUrls(text: string | undefined): string {
  if (!text) return '';
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '[link]').slice(0, 200);
}

export function redactEvent(e: NormalizedEvent): UpcomingEventDTO {
  return {
    accountId: e.accountId,
    provider: e.provider,
    id: e.id,
    title: scrubUrls(e.title),
    startsAt: e.startsAt,
    endsAt: e.endsAt,
    allDay: e.allDay,
    response: e.response,
    meetingProvider: e.meetingProvider,
    hasJoin: !!e.joinUrl,
    organizer: e.organizer ? scrubUrls(e.organizer) : undefined
  };
}

const GRAPH_HOST = 'graph.microsoft.com';
const GOOGLE_CAL_HOST = 'www.googleapis.com';
const CAL_TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 4_000_000;

/** Recognised conferencing hosts → provider. A join link is only trusted if its host
 *  matches one of these (Codex plan review — don't treat arbitrary body URLs as joins). */
/** True iff `host` is exactly `domain` or a subdomain of it (label-boundary safe). Raw
 *  endsWith() would accept `notzoom.us` for `zoom.us` and `evilteams.microsoft.com` for
 *  `teams.microsoft.com` (Codex review P2-11), letting an attacker-controlled body URL
 *  masquerade as a trusted meeting host and drive auto-arm. */
function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}
function classifyJoinUrl(url: string): MeetingProvider | null {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return null; }
  if (hostMatches(host, 'teams.microsoft.com') || hostMatches(host, 'teams.live.com')) return 'teams';
  if (host === 'meet.google.com') return 'meet';
  if (hostMatches(host, 'zoom.us')) return 'zoom';
  if (hostMatches(host, 'webex.com')) return 'webex';
  return null;
}

/** Extract the FIRST recognised meeting join link from a blob of untrusted text
 *  (event body/location), capped. Returns {url, provider} or null. */
function joinFromText(text: string | undefined): { url: string; provider: MeetingProvider } | null {
  if (!text || typeof text !== 'string') return null;
  const capped = text.slice(0, 20_000);
  const urls = capped.match(/https?:\/\/[^\s"'<>)\]]+/g) ?? [];
  for (const raw of urls.slice(0, 50)) {
    const cls = classifyJoinUrl(raw);
    if (cls) return { url: raw, provider: cls };
  }
  return null;
}

/** Hardened JSON GET: host-pinned by the caller, redirect-refusing, size-capped,
 *  single deadline. Returns parsed JSON or a fixed error. */
async function fetchJson(
  url: string,
  token: string,
  pinnedHost: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ ok: boolean; json?: unknown; error?: string }> {
  const u = (() => { try { return new URL(url); } catch { return null; } })();
  if (!u || u.hostname !== pinnedHost) return { ok: false, error: 'host mismatch' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CAL_TIMEOUT_MS);
  timer.unref?.();
  try {
    const resp = await fetch(u.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...extraHeaders },
      redirect: 'manual',
      signal: controller.signal
    });
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) return { ok: false, error: 'redirect refused' };
    if (resp.status === 401) return { ok: false, error: 'unauthorized' };
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    // STREAM with a hard byte cap rather than buffering the whole body first — a huge or
    // endless body must not OOM before the nominal cap applies (Codex review P2-14).
    const declared = Number(resp.headers.get('content-length') || '0');
    if (declared && declared > MAX_JSON_BYTES) return { ok: false, error: 'response too large' };
    const reader = resp.body?.getReader();
    let text: string;
    if (!reader) {
      text = (await resp.text()).slice(0, MAX_JSON_BYTES);
    } else {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_JSON_BYTES) { try { await reader.cancel(); } catch { /* noop */ } return { ok: false, error: 'response too large' }; }
          chunks.push(value);
        }
      }
      text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    }
    try { return { ok: true, json: JSON.parse(text) }; } catch { return { ok: false, error: 'bad JSON' }; }
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'AbortError';
    return { ok: false, error: timedOut ? 'timed out' : 'request failed' };
  } finally {
    clearTimeout(timer);
  }
}

// ─── Microsoft Graph ──────────────────────────────────────────────────────────

interface GraphEvent {
  id?: string;
  subject?: string;
  isAllDay?: boolean;
  isCancelled?: boolean;
  showAs?: string; // free|tentative|busy|oof|workingElsewhere|unknown
  responseStatus?: { response?: string }; // none|organizer|tentativelyAccepted|accepted|declined|notResponded
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  onlineMeeting?: { joinUrl?: string };
  onlineMeetingUrl?: string;
  location?: { displayName?: string };
  bodyPreview?: string;
  organizer?: { emailAddress?: { address?: string; name?: string } };
}

function graphResponse(r: string | undefined): NormalizedEvent['response'] {
  switch (r) {
    case 'organizer': return 'organizer';
    case 'accepted': return 'accepted';
    case 'tentativelyAccepted': return 'tentative';
    case 'declined': return 'declined';
    default: return 'none';
  }
}

/** Parse a Graph dateTime (UTC, no zone suffix) into epoch ms. Graph returns times in
 *  UTC when we send Prefer: outlook.timezone="UTC". */
function parseGraphUtc(dt: string | undefined): number {
  if (!dt) return NaN;
  // Graph omits the trailing Z; append it so Date parses as UTC.
  const iso = /Z$|[+-]\d\d:?\d\d$/.test(dt) ? dt : `${dt}Z`;
  return Date.parse(iso);
}

async function fetchGraph(accountId: string, token: string, startMs: number, endMs: number): Promise<{ events: NormalizedEvent[]; unauthorized?: boolean }> {
  const url = new URL(`https://${GRAPH_HOST}/v1.0/me/calendarView`);
  url.searchParams.set('startDateTime', new Date(startMs).toISOString());
  url.searchParams.set('endDateTime', new Date(endMs).toISOString());
  url.searchParams.set('$select', 'id,subject,isAllDay,isCancelled,showAs,responseStatus,start,end,onlineMeeting,onlineMeetingUrl,location,bodyPreview,organizer');
  url.searchParams.set('$orderby', 'start/dateTime');
  url.searchParams.set('$top', '50');
  const res = await fetchJson(url.toString(), token, GRAPH_HOST, { Prefer: 'outlook.timezone="UTC"' });
  if (!res.ok) return { events: [], unauthorized: res.error === 'unauthorized' };
  const data = (res.json ?? {}) as { value?: GraphEvent[] };
  const out: NormalizedEvent[] = [];
  for (const ev of data.value ?? []) {
    const startsAt = parseGraphUtc(ev.start?.dateTime);
    const endsAt = parseGraphUtc(ev.end?.dateTime);
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) continue;
    let joinUrl = ev.onlineMeeting?.joinUrl || ev.onlineMeetingUrl || '';
    let meetingProvider: MeetingProvider = 'unknown';
    if (joinUrl) { const c = classifyJoinUrl(joinUrl); if (c) meetingProvider = c; else joinUrl = ''; }
    if (!joinUrl) {
      const fromText = joinFromText(`${ev.location?.displayName ?? ''} ${ev.bodyPreview ?? ''}`);
      if (fromText) { joinUrl = fromText.url; meetingProvider = fromText.provider; }
    }
    const showAs = (ev.showAs ?? '').toLowerCase();
    out.push({
      accountId, provider: 'microsoft', id: ev.id ?? `${startsAt}`,
      title: ev.subject ?? '(no subject)', startsAt, endsAt,
      allDay: !!ev.isAllDay, response: graphResponse(ev.responseStatus?.response),
      busy: showAs === 'busy' || showAs === 'oof' || showAs === 'workingelsewhere',
      cancelled: !!ev.isCancelled, meetingProvider,
      joinUrl: joinUrl || undefined,
      organizer: ev.organizer?.emailAddress?.address || ev.organizer?.emailAddress?.name || undefined
    });
  }
  return { events: out };
}

// ─── Google Calendar ──────────────────────────────────────────────────────────

interface GoogleEvent {
  id?: string;
  summary?: string;
  status?: string; // confirmed|tentative|cancelled
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  hangoutLink?: string;
  conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> };
  location?: string;
  description?: string;
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: Array<{ self?: boolean; responseStatus?: string; organizer?: boolean }>;
  transparency?: string; // 'transparent' = free
}

function googleResponse(ev: GoogleEvent): NormalizedEvent['response'] {
  if (ev.organizer?.self) return 'organizer';
  const me = (ev.attendees ?? []).find((a) => a.self);
  switch (me?.responseStatus) {
    case 'accepted': return 'accepted';
    case 'tentative': return 'tentative';
    case 'declined': return 'declined';
    default: return 'none';
  }
}

async function fetchGoogle(accountId: string, token: string, startMs: number, endMs: number): Promise<{ events: NormalizedEvent[]; unauthorized?: boolean }> {
  const url = new URL(`https://${GOOGLE_CAL_HOST}/calendar/v3/calendars/primary/events`);
  url.searchParams.set('timeMin', new Date(startMs).toISOString());
  url.searchParams.set('timeMax', new Date(endMs).toISOString());
  url.searchParams.set('singleEvents', 'true'); // expand recurring occurrences
  url.searchParams.set('orderBy', 'startTime');
  url.searchParams.set('maxResults', '50');
  const res = await fetchJson(url.toString(), token, GOOGLE_CAL_HOST);
  if (!res.ok) return { events: [], unauthorized: res.error === 'unauthorized' };
  const data = (res.json ?? {}) as { items?: GoogleEvent[] };
  const out: NormalizedEvent[] = [];
  for (const ev of data.items ?? []) {
    const allDay = !!(ev.start?.date && !ev.start?.dateTime);
    const startsAt = ev.start?.dateTime ? Date.parse(ev.start.dateTime) : (ev.start?.date ? Date.parse(`${ev.start.date}T00:00:00`) : NaN);
    const endsAt = ev.end?.dateTime ? Date.parse(ev.end.dateTime) : (ev.end?.date ? Date.parse(`${ev.end.date}T00:00:00`) : NaN);
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) continue;
    let joinUrl = ev.hangoutLink || '';
    let meetingProvider: MeetingProvider = 'unknown';
    if (!joinUrl) {
      const video = (ev.conferenceData?.entryPoints ?? []).find((e) => e.entryPointType === 'video' && e.uri);
      if (video?.uri) joinUrl = video.uri;
    }
    if (joinUrl) { const c = classifyJoinUrl(joinUrl); if (c) meetingProvider = c; else joinUrl = ''; }
    if (!joinUrl) {
      const fromText = joinFromText(`${ev.location ?? ''} ${ev.description ?? ''}`);
      if (fromText) { joinUrl = fromText.url; meetingProvider = fromText.provider; }
    }
    out.push({
      accountId, provider: 'google', id: ev.id ?? `${startsAt}`,
      title: ev.summary ?? '(no title)', startsAt, endsAt, allDay,
      response: googleResponse(ev),
      busy: ev.transparency !== 'transparent',
      cancelled: ev.status === 'cancelled', meetingProvider,
      joinUrl: joinUrl || undefined,
      organizer: ev.organizer?.email || ev.organizer?.displayName || undefined
    });
  }
  return { events: out };
}

/** Fetch + normalize upcoming events for one account within [startMs, endMs]. Returns
 *  `{ events, unauthorized }` — never throws. `unauthorized` is set when the provider
 *  returned 401 so the caller can force a token refresh and retry once (Codex review
 *  P2-18). */
export async function fetchUpcoming(
  provider: OAuthProviderId,
  accountId: string,
  token: string,
  startMs: number,
  endMs: number
): Promise<{ events: NormalizedEvent[]; unauthorized?: boolean }> {
  try {
    return provider === 'microsoft'
      ? await fetchGraph(accountId, token, startMs, endMs)
      : await fetchGoogle(accountId, token, startMs, endMs);
  } catch {
    return { events: [] };
  }
}

/** Is this event a live-now, real online meeting worth auto-arming for? Excludes
 *  declined, cancelled, all-day, free/none-response, and joinless events. */
export function isArmableNow(e: NormalizedEvent, now: number, leadMs: number): boolean {
  if (e.cancelled || e.allDay) return false;
  if (!e.joinUrl || e.meetingProvider === 'unknown') return false;
  // Only an event the user is actually ATTENDING may drive auto-arm. A bare invitation
  // the user hasn't accepted (Graph 'notResponded'/Google no-response → 'none', or
  // 'declined') must NOT become an automation signal (Codex review P2-12).
  if (e.response !== 'accepted' && e.response !== 'tentative' && e.response !== 'organizer') return false;
  if (!e.busy) return false;
  const armStart = e.startsAt - Math.max(0, leadMs);
  return now >= armStart && now < e.endsAt;
}
