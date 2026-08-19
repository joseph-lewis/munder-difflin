import { useCallback, useEffect, useRef, useState } from 'react';
import { PixelButton } from './PixelButton';
import { integrationsClient, type IntegrationRecordView, type IntegrationProvider } from '@/integrations/registryClient';
import { MeetingAutomationPanel } from './MeetingAutomationPanel';

/** Small live "auto-records in Ns" countdown for the auto-arm banner. */
function ArmCountdown({ deadline }: { deadline?: number }): JSX.Element | null {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!deadline) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [deadline]);
  if (!deadline) return null;
  const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return <span style={{ opacity: 0.75, fontWeight: 400 }}> · auto-records in {secs}s</span>;
}

/**
 * MEETINGS — the Meeting Recorder control surface.
 *
 * Records a chosen meeting window (screen + mic + far-end audio) via the Swift
 * ScreenCaptureKit sidecar, transcribes it locally with whisper, has the office
 * analyse it, files curated notes to Obsidian / MemPalace, then SAFELY deletes
 * the raw A/V (keeping the transcript). Nothing is ever recorded silently — the
 * user picks the window and confirms here.
 *
 * All data flows through the typed `window.cth.meeting*` bridge (main process).
 */

// Types derived from the preload bridge so there's no cross-package import.
type MeetingStatus = Awaited<ReturnType<typeof window.cth.meetingStatus>>;
type WindowsResult = Awaited<ReturnType<typeof window.cth.meetingListWindows>>;
type MeetingSettings = Awaited<ReturnType<typeof window.cth.meetingGetSettings>>;

/** One capturable window as returned by the sidecar `list-windows` command. */
interface CaptureWindow {
  windowId: number;
  title: string;
  app: string;
  bundleId: string;
  isOnScreen?: boolean;
  width?: number;
  height?: number;
}

/** A persisted meeting manifest (subset the UI reads). Kept loose on purpose —
 *  the durable shape lives in src/main/meeting/types.ts and evolves per phase. */
interface ActionItem { text: string; owner?: string; due?: string; verdict?: string; evidence?: string }
interface SinkReceipt { sink: string; ok: boolean; ref?: string; error?: string; at?: number }
interface MeetingManifest {
  id: string;
  title?: string;
  /** The recorded window (app/title live here, not at the top level). */
  window?: { windowId: number; title: string; app: string; bundleId: string };
  state: string;
  createdAt: number;
  endedAt?: number;
  durationMs?: number;
  error?: string;
  analysisOk?: boolean;
  files?: Array<{ path: string; kind: string; bytes?: number; purgeable?: boolean }>;
  outputs?: {
    summary?: string;
    actionItems?: ActionItem[];
    decisions?: string[];
    risks?: string[];
    followUps?: string[];
    notes?: string;
    attendees?: string[];
  };
  /** Durable filing receipts (this is `receipts`, an array — not a `sinks` map). */
  receipts?: SinkReceipt[];
}

const POLL_MS = 2500;

const card: React.CSSProperties = {
  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
  padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6
};
const metaRow: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontFamily: 'var(--cth-font-mono)',
  fontSize: 11, color: 'var(--cth-ink-700)'
};
const sectionHead: React.CSSProperties = {
  fontFamily: 'var(--cth-font-ui)', fontSize: 12, fontWeight: 700, textTransform: 'uppercase',
  letterSpacing: 0.5, color: 'var(--cth-ink-900)', margin: '2px 0'
};
const label: React.CSSProperties = {
  fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-700)'
};

function fmtDur(ms?: number): string {
  if (!ms || ms < 0) return '0:00';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${m}:${String(sec).padStart(2, '0')}`;
}

function fmtBytes(n?: number): string {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtWhen(ms: number): string {
  try { return new Date(ms).toLocaleString(); } catch { return String(ms); }
}

/** Human label + colour for each durable state. */
function stateStyle(state: string): { text: string; bg: string; fg: string } {
  const S = (bg: string, fg = 'var(--cth-paper-100)') => ({ bg, fg });
  const map: Record<string, { bg: string; fg?: string }> = {
    CAPTURING: S('var(--cth-red, #c0392b)'),
    FINALIZING: S('var(--cth-ink-700)'),
    CAPTURE_VERIFIED: S('var(--cth-ink-700)'),
    TRANSCRIBING: S('var(--cth-amber, #b8860b)'),
    TRANSCRIPT_VERIFIED: S('var(--cth-ink-700)'),
    ANALYZING: S('var(--cth-amber, #b8860b)'),
    OUTPUTS_STAGED: S('var(--cth-ink-700)'),
    FILING: S('var(--cth-amber, #b8860b)'),
    FILED_VERIFIED: S('var(--cth-green, #2f8f4e)'),
    PURGE_ELIGIBLE: S('var(--cth-green, #2f8f4e)'),
    PURGING: S('var(--cth-amber, #b8860b)'),
    PURGED: S('var(--cth-green, #2f8f4e)'),
    FAILED: S('var(--cth-red, #c0392b)'),
    CANCELLED: S('var(--cth-ink-500, #888)')
  };
  const m = map[state] ?? { bg: 'var(--cth-ink-700)' };
  return { text: state.replace(/_/g, ' ').toLowerCase(), bg: m.bg, fg: m.fg ?? 'var(--cth-paper-100)' };
}

function StateBadge({ state }: { state: string }) {
  const s = stateStyle(state);
  return (
    <span style={{
      fontFamily: 'var(--cth-font-mono)', fontSize: 10, padding: '1px 6px',
      textTransform: 'uppercase', letterSpacing: 0.5, color: s.fg, background: s.bg,
      boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', whiteSpace: 'nowrap'
    }}>
      {s.text}
    </span>
  );
}

// ─── Main tab ────────────────────────────────────────────────────────────────

export function MeetingsTab() {
  const [status, setStatus] = useState<MeetingStatus | null>(null);
  const [meetings, setMeetings] = useState<MeetingManifest[]>([]);
  const [windows, setWindows] = useState<CaptureWindow[]>([]);
  const [suggestedId, setSuggestedId] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [loadingWindows, setLoadingWindows] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [live, setLive] = useState<{ event: string; text: string } | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // Auto-detect suggestions (confirm-first — the user still clicks Record/Stop).
  const [suggestStart, setSuggestStart] = useState<CaptureWindow | null>(null);
  const [suggestEnd, setSuggestEnd] = useState(false);
  // Phase J: auto-arm prompt (pre-focused Record banner + optional countdown).
  const [armPrompt, setArmPrompt] = useState<{ title: string; app: string; source: string; deadline?: number; countdownMs?: number } | null>(null);
  // Elapsed clock for the active recording (client-side tick).
  const [nowTick, setNowTick] = useState(Date.now());
  const recordingStartRef = useRef<number | null>(null);

  const refresh = useCallback(() => {
    window.cth.meetingStatus().then((st) => {
      setStatus(st);
      // Hydrate auto-detect suggestions from status so a reloaded/second window
      // recovers a suggestion it missed the live event for. Only overwrite when
      // status has an opinion; don't clobber a locally-dismissed suggestion with
      // a stale one (status clears it via TTL / dismiss broadcast).
      // Status is authoritative: adopt a suggestion it reports, and CLEAR one it
      // no longer reports (TTL expired, or dismissed in another window) so a stale
      // banner can't linger and try to record a dead window id.
      if (st.suggestStart) setSuggestStart(st.suggestStart as CaptureWindow);
      else if (!st.recording) setSuggestStart(null);
      if (typeof st.suggestEnd === 'boolean') setSuggestEnd(st.suggestEnd);
    }).catch(() => { /* main not ready */ });
    window.cth.meetingList()
      .then((list) => setMeetings((list as MeetingManifest[]).sort((a, b) => b.createdAt - a.createdAt)))
      .catch(() => { /* main not ready */ });
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  // Tick a 1s clock only while something is recording (keeps the elapsed live).
  useEffect(() => {
    if (!status?.recording) { recordingStartRef.current = null; return; }
    const active = meetings.find((m) => m.id === status.recording);
    recordingStartRef.current = active?.createdAt ?? Date.now();
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [status?.recording, meetings]);

  // Live lifecycle events → a one-line status ribbon + refresh on state changes.
  useEffect(() => {
    const off = window.cth.onMeetingEvent(({ event, payload }) => {
      const p = (payload ?? {}) as Record<string, unknown>;
      let text = event;
      if (event === 'progress' && typeof p.state === 'string') text = `→ ${String(p.state).replace(/_/g, ' ').toLowerCase()}`;
      else if (event === 'frames' && typeof p.frames === 'number') text = `${p.frames} frames captured`;
      else if (event === 'stream_stopped') text = `stream paused (window minimized?) — audio still recording`;
      else if (event === 'failed' && typeof p.error === 'string') text = `failed: ${p.error}`;
      else if (event === 'warning' && typeof p.msg === 'string') text = `warning: ${p.msg}`;
      else if (event === 'capture-error' && typeof p.error === 'string') text = `capture error: ${p.error}`;
      else if (event === 'recording-started') { text = 'recording started'; setSuggestStart(null); }
      else if (event === 'recording-stopped') text = 'recording stopped — processing…';
      else if (event === 'cancelled') text = 'cancelled';
      else if (event === 'suggest-start') {
        // A meeting window appeared. Offer to record — never auto-start.
        const w = p as unknown as CaptureWindow;
        setSuggestStart(w);
        text = `meeting detected: ${w.app || w.title || 'window'}`;
      } else if (event === 'suggest-end') {
        setSuggestEnd(true);
        text = 'meeting window closed — stop recording?';
      } else if (event === 'auto-arm') {
        const w = p as unknown as { title?: string; app?: string; source?: string; deadline?: number; countdownMs?: number };
        setArmPrompt({ title: w.title ?? '', app: w.app ?? '', source: w.source ?? 'detector', deadline: w.deadline, countdownMs: w.countdownMs });
        text = `auto-arm: ${w.title || w.app || 'meeting'} — Record?`;
      } else if (event === 'auto-disarm' || event === 'auto-armed-started') {
        setArmPrompt(null);
        text = event === 'auto-armed-started' ? 'auto-arm: recording started' : 'auto-arm dismissed';
      }
      setLive({ event, text });
      // Any lifecycle change is worth a fresh pull of the manifest list.
      refresh();
    });
    return off;
  }, [refresh]);

  const openPicker = useCallback(async () => {
    setPickerOpen(true);
    setLoadingWindows(true);
    try {
      const res: WindowsResult = await window.cth.meetingListWindows();
      if (res.ok) {
        setWindows((res.windows as CaptureWindow[]) ?? []);
        setSuggestedId(typeof res.suggestedId === 'number' ? res.suggestedId : null);
      } else {
        setWindows([]);
        setLive({ event: 'error', text: res.error ?? 'could not list windows' });
      }
    } finally {
      setLoadingWindows(false);
    }
  }, []);

  const startRecording = useCallback(async (w: CaptureWindow) => {
    setBusy('start');
    try {
      const res = await window.cth.meetingStart({
        windowId: w.windowId, title: w.title || w.app || 'Meeting',
        app: w.app, bundleId: w.bundleId, mic: true, system: true
      });
      if (!res.ok) setLive({ event: 'error', text: res.error ?? 'failed to start' });
      setPickerOpen(false);
      refresh();
    } finally {
      setBusy(null);
    }
  }, [refresh]);

  const stopRecording = useCallback(async () => {
    setBusy('stop');
    setSuggestEnd(false);
    try { await window.cth.meetingStop(); refresh(); } finally { setBusy(null); }
  }, [refresh]);

  const cancelRecording = useCallback(async () => {
    if (!confirm('Cancel this recording? The partial capture will be discarded (never filed, never analysed).')) return;
    setBusy('cancel');
    try { await window.cth.meetingCancel(); refresh(); } finally { setBusy(null); }
  }, [refresh]);

  const purgeMeeting = useCallback(async (id: string) => {
    if (!confirm('Delete this meeting\u2019s raw audio/video now? The transcript and notes are kept. This cannot be undone.')) return;
    setBusy('purge:' + id);
    try {
      const res = await window.cth.meetingPurge(id);
      if (res && res.ok === false) setLive({ event: 'error', text: res.error ?? 'purge failed' });
      refresh();
    } finally { setBusy(null); }
  }, [refresh]);

  const activeMeeting = status?.recording ? meetings.find((m) => m.id === status.recording) : undefined;
  const elapsed = recordingStartRef.current ? nowTick - recordingStartRef.current : 0;
  const detail = selected ? meetings.find((m) => m.id === selected) : undefined;

  // ── Feature disabled: explain how to turn it on ──
  if (status && !status.enabled) {
    return (
      <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 560 }}>
        <div style={sectionHead}>Meeting Recorder</div>
        <p style={{ ...label, lineHeight: 1.5 }}>
          The Meeting Recorder is <strong>off</strong>. When enabled it records the meeting
          window you choose (screen + your mic + the far-end audio), transcribes it locally
          on your Mac, has the office write notes / action items, files them to your vault
          and memory, then safely deletes the raw audio & video (keeping the transcript).
        </p>
        <p style={{ ...label, lineHeight: 1.5 }}>
          Nothing is ever recorded silently — you pick the window and confirm each time.
        </p>
        <div>
          <PixelButton
            onClick={async () => { await window.cth.meetingSetSettings({ enabled: true }); refresh(); }}
          >
            Enable Meeting Recorder
          </PixelButton>
        </div>
        <p style={{ ...label, fontSize: 10, opacity: 0.7 }}>
          {status.captureAvailable
            ? 'Screen capture sidecar detected.'
            : 'Note: the capture sidecar isn\u2019t built yet (macOS only). Run npm run build:sidecar.'}
        </p>
      </div>
    );
  }

  return (
    <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', height: '100%' }}>
      {/* Header + primary action */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={sectionHead}>Meeting Recorder</div>
        <div style={{ display: 'flex', gap: 6 }}>
          {!status?.recording && (
            <PixelButton onClick={openPicker} disabled={busy !== null || !status?.captureAvailable}>
              ● Record a meeting
            </PixelButton>
          )}
          <PixelButton onClick={() => setShowSettings((v) => !v)} variant="ghost">
            {showSettings ? 'Close settings' : 'Settings'}
          </PixelButton>
        </div>
      </div>

      {/* Capability / live status ribbon */}
      <div style={metaRow}>
        <span>capture: {status?.captureAvailable ? 'ready' : 'unavailable'}</span>
        <span>transcribe: {status?.transcribeAvailable ? 'ready (whisper)' : 'unavailable'}</span>
        {live && <span style={{ color: 'var(--cth-ink-900)' }}>· {live.text}</span>}
      </div>

      {/* Auto-detect: "a meeting is starting — record it?" (confirm-first) */}
      {/* Phase J: auto-arm — a pre-focused Record prompt (never silent). Takes priority
          over the passive suggest banner. */}
      {armPrompt && !status?.recording && (
        <div style={{ ...card, boxShadow: 'inset 0 0 0 2px var(--cth-green, #2f8f4e)', background: 'var(--cth-green-050, rgba(47,143,78,0.12))' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13 }}>
              ⏺ Auto-arm — record “{armPrompt.title || armPrompt.app || 'this meeting'}”?
              {armPrompt.source === 'calendar' ? ' (calendar event live)' : ''}
              <ArmCountdown deadline={armPrompt.deadline} />
            </strong>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <PixelButton size="sm" disabled={busy !== null}
                onClick={async () => { setArmPrompt(null); const r = await window.cth.meetingArmAccept(); if (!r.ok) setLive({ event: 'error', text: r.reason ?? 'could not start' }); refresh(); }}>
                ● Record now
              </PixelButton>
              <PixelButton size="sm" variant="ghost" onClick={() => { setArmPrompt(null); void window.cth.meetingArmDismiss(); }}>Dismiss</PixelButton>
            </span>
          </div>
        </div>
      )}

      {suggestStart && !status?.recording && !armPrompt && (
        <div style={{ ...card, boxShadow: 'inset 0 0 0 2px var(--cth-green, #2f8f4e)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13 }}>
              Meeting detected: {suggestStart.app || suggestStart.title || 'window'}
            </strong>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <PixelButton size="sm" onClick={() => startRecording(suggestStart)} disabled={busy !== null}>
                ● Record it
              </PixelButton>
              <PixelButton size="sm" variant="ghost" onClick={() => { setSuggestStart(null); void window.cth.meetingDismissSuggestion('start'); }}>Dismiss</PixelButton>
            </span>
          </div>
        </div>
      )}

      {/* Auto-detect: "the meeting window closed — stop?" */}
      {suggestEnd && status?.recording && (
        <div style={{ ...card, boxShadow: 'inset 0 0 0 2px var(--cth-amber, #b8860b)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13 }}>
              The meeting window closed. Stop recording &amp; process?
            </strong>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <PixelButton size="sm" onClick={() => { setSuggestEnd(false); stopRecording(); }} disabled={busy !== null}>
                ■ Stop &amp; process
              </PixelButton>
              <PixelButton size="sm" variant="ghost" onClick={() => { setSuggestEnd(false); void window.cth.meetingDismissSuggestion('end'); }}>Keep recording</PixelButton>
            </span>
          </div>
        </div>
      )}

      {/* Active recording banner */}
      {activeMeeting && (
        <div style={{ ...card, boxShadow: 'inset 0 0 0 2px var(--cth-red, #c0392b)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{
              width: 10, height: 10, borderRadius: '50%', background: 'var(--cth-red, #c0392b)',
              boxShadow: '0 0 6px var(--cth-red, #c0392b)', animation: 'pulse 1.4s infinite'
            }} />
            <strong style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13 }}>
              Recording · {activeMeeting.title || activeMeeting.window?.app || 'Meeting'}
            </strong>
            <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 13, marginLeft: 'auto' }}>
              {fmtDur(elapsed)}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <PixelButton onClick={stopRecording} disabled={busy !== null}>
              ■ Stop &amp; process
            </PixelButton>
            <PixelButton onClick={cancelRecording} disabled={busy !== null} variant="ghost">
              Discard
            </PixelButton>
          </div>
        </div>
      )}

      {/* Settings */}
      {showSettings && <MeetingSettingsPanel onClose={() => setShowSettings(false)} />}

      {/* Window picker (confirm-to-record) */}
      {pickerOpen && (
        <div style={{ ...card, gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={sectionHead}>Choose the meeting window</div>
            <PixelButton size="sm" variant="ghost" onClick={() => setPickerOpen(false)}>Close</PixelButton>
          </div>
          <p style={{ ...label, margin: 0 }}>
            Pick the window to record. It keeps recording even if you switch apps, minimize it,
            or move it to another monitor. Your mic and the meeting audio are both captured.
          </p>
          {loadingWindows && <div style={label}>scanning windows…</div>}
          {!loadingWindows && windows.length === 0 && (
            <div style={label}>No capturable windows found. Grant Screen Recording permission in System Settings → Privacy, then retry.</div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 260, overflowY: 'auto' }}>
            {windows.map((w) => {
              const isSuggested = w.windowId === suggestedId;
              return (
                <button
                  key={w.windowId}
                  onClick={() => startRecording(w)}
                  disabled={busy !== null}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left',
                    padding: '6px 8px', cursor: 'pointer', background: isSuggested ? 'var(--cth-cream-100, #fff8e7)' : 'transparent',
                    boxShadow: `inset 0 0 0 1px ${isSuggested ? 'var(--cth-green, #2f8f4e)' : 'var(--cth-ink-100)'}`,
                    fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
                  }}
                >
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <strong>{w.app || 'App'}</strong>
                    {w.title ? ` — ${w.title}` : ''}
                  </span>
                  {isSuggested && (
                    <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 9, padding: '1px 5px', background: 'var(--cth-green, #2f8f4e)', color: 'var(--cth-paper-100)' }}>
                      likely meeting
                    </span>
                  )}
                  <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 10, opacity: 0.6 }}>
                    {w.width && w.height ? `${w.width}×${w.height}` : ''}
                  </span>
                </button>
              );
            })}
          </div>
          <div>
            <PixelButton size="sm" variant="ghost" onClick={openPicker} disabled={loadingWindows}>↻ Rescan</PixelButton>
          </div>
        </div>
      )}

      {/* Meeting list */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={sectionHead}>Meetings ({meetings.length})</div>
        {meetings.length === 0 && (
          <div style={label}>No meetings yet. Click “Record a meeting” to capture your first one.</div>
        )}
        {meetings.map((m) => (
          <div key={m.id} style={card}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <StateBadge state={m.state} />
              <strong style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {m.title || m.window?.app || 'Meeting'}
              </strong>
              <span style={{ ...label }}>{fmtWhen(m.createdAt)}</span>
            </div>
            <div style={metaRow}>
              <span>duration: {fmtDur(m.durationMs)}</span>
              {m.outputs?.actionItems && <span>{m.outputs.actionItems.length} action items</span>}
              {m.files && <span>{m.files.length} files</span>}
              {m.error && <span style={{ color: 'var(--cth-red, #c0392b)' }}>error: {m.error}</span>}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <PixelButton size="sm" variant="ghost" onClick={() => setSelected(selected === m.id ? null : m.id)}>
                {selected === m.id ? 'Hide details' : 'Details'}
              </PixelButton>
              {(m.state === 'FILED_VERIFIED' || m.state === 'PURGE_ELIGIBLE') && m.analysisOk !== false &&
                m.files?.some((f) => f.purgeable && (f.kind === 'video' || f.kind.includes('audio'))) && (
                <PixelButton size="sm" variant="destructive" onClick={() => purgeMeeting(m.id)} disabled={busy === 'purge:' + m.id}>
                  Delete raw A/V now
                </PixelButton>
              )}
            </div>
            {selected === m.id && detail && <MeetingDetail m={detail} />}
          </div>
        ))}
      </div>

      <style>{`@keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.35 } }`}</style>
    </div>
  );
}

// ─── Detail viewer ───────────────────────────────────────────────────────────

function MeetingDetail({ m }: { m: MeetingManifest }) {
  const o = m.outputs ?? {};
  const list = (title: string, items?: string[]) =>
    items && items.length > 0 ? (
      <div>
        <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>{title}</div>
        <ul style={{ margin: '2px 0 6px', paddingLeft: 16 }}>
          {items.map((it, i) => (
            <li key={i} style={{ ...label, lineHeight: 1.4 }}>{it}</li>
          ))}
        </ul>
      </div>
    ) : null;
  // Action items are structured: `new` ones are real TODOs, others were found
  // already-covered by the cross-referencer (shown struck-through with why).
  const actionItems = o.actionItems ?? [];
  const fresh = actionItems.filter((a) => !a.verdict || a.verdict === 'new');
  const covered = actionItems.filter((a) => a.verdict && a.verdict !== 'new');
  const receipts = m.receipts ?? [];
  return (
    <div style={{ marginTop: 6, paddingTop: 8, boxShadow: 'inset 0 1px 0 var(--cth-ink-100)', display: 'flex', flexDirection: 'column', gap: 6 }}>
      {o.attendees && o.attendees.length > 0 && (
        <div style={metaRow}><span>attendees: {o.attendees.join(', ')}</span></div>
      )}
      {o.summary && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Summary</div>
          <p style={{ ...label, lineHeight: 1.5, margin: '2px 0 4px' }}>{o.summary}</p>
        </div>
      )}

      {/* Action items — new (become TODOs) */}
      {fresh.length > 0 && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Action items</div>
          <ul style={{ margin: '2px 0 6px', paddingLeft: 16 }}>
            {fresh.map((a, i) => (
              <li key={i} style={{ ...label, lineHeight: 1.4 }}>
                {a.text}
                {a.owner ? <em style={{ opacity: 0.7 }}> (@{a.owner})</em> : null}
                {a.due ? <em style={{ opacity: 0.7 }}> · due {a.due}</em> : null}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Action items already covered — not added as TODOs */}
      {covered.length > 0 && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Already covered (not added as TODOs)</div>
          <ul style={{ margin: '2px 0 6px', paddingLeft: 16 }}>
            {covered.map((a, i) => (
              <li key={i} style={{ ...label, lineHeight: 1.4, textDecoration: 'line-through', opacity: 0.75 }}>
                {a.text} <em style={{ textDecoration: 'none' }}>[{a.verdict}]{a.evidence ? ` — ${a.evidence}` : ''}</em>
              </li>
            ))}
          </ul>
        </div>
      )}

      {list('Decisions', o.decisions)}
      {list('Risks', o.risks)}
      {list('Follow-ups', o.followUps)}
      {o.notes && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Notes</div>
          <p style={{ ...label, lineHeight: 1.5, margin: '2px 0 4px', whiteSpace: 'pre-wrap' }}>{o.notes}</p>
        </div>
      )}

      {/* Filing receipts */}
      {receipts.length > 0 && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Filed to</div>
          <div style={metaRow}>
            {receipts.map((r, i) => (
              <span key={i} style={{ color: r.ok ? 'var(--cth-green, #2f8f4e)' : 'var(--cth-red, #c0392b)' }}>
                {r.ok ? '✓' : '✗'} {r.sink}{r.error ? ` (${r.error})` : ''}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Files */}
      {m.files && m.files.length > 0 && (
        <div>
          <div style={{ ...label, fontWeight: 700, color: 'var(--cth-ink-900)' }}>Files</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {m.files.map((f, i) => (
              <div key={i} style={{ ...metaRow, gap: 8 }}>
                <span style={{ minWidth: 90 }}>{f.kind}</span>
                <span>{fmtBytes(f.bytes)}</span>
                <span style={{ opacity: 0.6 }}>{f.purgeable ? 'purgeable' : 'kept'}</span>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>{f.path}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Settings panel ──────────────────────────────────────────────────────────

function MeetingSettingsPanel({ onClose }: { onClose: () => void }) {
  const [s, setS] = useState<MeetingSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [records, setRecords] = useState<IntegrationRecordView[]>([]);

  useEffect(() => {
    window.cth.meetingGetSettings().then(setS).catch(() => { /* main not ready */ });
    integrationsClient.list().then(setRecords).catch(() => { /* registry not ready */ });
  }, []);

  const patch = useCallback(async (p: Record<string, unknown>) => {
    setSaving(true);
    try {
      const res = await window.cth.meetingSetSettings(p);
      if (res.ok && res.meeting) setS(res.meeting as MeetingSettings);
    } finally { setSaving(false); }
  }, []);

  const pickVault = useCallback(async () => {
    const res = await window.cth.meetingPickVault();
    if (res.ok) setS((prev) => ({ ...(prev ?? {}), obsidianVaultPath: res.path }));
  }, []);

  if (!s) return <div style={{ ...card }}><span style={label}>loading settings…</span></div>;
  const get = <T,>(k: string, d: T): T => (s[k as keyof MeetingSettings] as T) ?? d;
  const sinks = (get('requiredSinks', {}) as Record<string, boolean>) ?? {};

  const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' };
  const toggle = (key: string, text: string, val: boolean, onChange: (v: boolean) => void) => (
    <label style={{ ...row, cursor: 'pointer' }} key={key}>
      <span style={label}>{text}</span>
      <input type="checkbox" checked={val} onChange={(e) => onChange(e.target.checked)} disabled={saving} />
    </label>
  );

  /** Is a record actually usable as a cross-ref source? (enabled + token-bearing + secret) */
  const recUsable = (r: IntegrationRecordView): boolean =>
    r.enabled && (r.authType === 'bearer' || r.authType === 'header') && r.hasSecret;

  /**
   * A cross-ref source row: enable toggle + a dropdown to bind WHICH connected
   * integration this source uses (by record id → written to *IntegrationId), plus a
   * live connected/needs-token status. Candidates = records tagged with this provider.
   * "auto" binds to the single eligible record when there's exactly one (matches the
   * main-process resolveSource fallback), and is the default.
   */
  const sourceRow = (
    key: string,
    text: string,
    provider: IntegrationProvider,
    flagKey: 'crossRefJira' | 'crossRefGmail' | 'crossRefOutlook',
    idKey: 'jiraIntegrationId' | 'gmailIntegrationId' | 'outlookIntegrationId'
  ) => {
    const on = get(flagKey, false);
    const candidates = records.filter((r) => r.provider === provider);
    const usableCandidates = candidates.filter(recUsable);
    const boundId = get(idKey, '') as string;
    // Resolve which record is actually in effect (explicit id, else the sole usable one).
    const effective = (boundId && candidates.find((r) => r.id === boundId))
      || (usableCandidates.length === 1 ? usableCandidates[0] : undefined);
    const status: { text: string; color: string } = !on
      ? { text: '', color: 'transparent' }
      : candidates.length === 0
        ? { text: 'not connected', color: 'var(--cth-danger, #c0392b)' }
        : effective
          ? (recUsable(effective) ? { text: 'connected ✓', color: 'var(--cth-success, #2e9e5b)' } : { text: 'needs token', color: 'var(--cth-warn, #d68a1e)' })
          : usableCandidates.length > 1
            ? { text: 'pick one →', color: 'var(--cth-warn, #d68a1e)' }
            : { text: 'needs token', color: 'var(--cth-warn, #d68a1e)' };
    return (
      <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <label style={{ ...row, cursor: 'pointer' }}>
          <span style={label}>{text}</span>
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {status.text && <span style={{ fontSize: 10, color: status.color, fontFamily: 'var(--cth-font-mono)' }}>{status.text}</span>}
            <input type="checkbox" checked={on} onChange={(e) => patch({ [flagKey]: e.target.checked })} disabled={saving} />
          </span>
        </label>
        {on && (
          <div style={{ ...row, paddingLeft: 12 }}>
            <span style={{ ...label, fontSize: 10, opacity: 0.75 }}>Account</span>
            {candidates.length === 0 ? (
              <span style={{ fontSize: 10, opacity: 0.7 }}>Connect one in Settings → Integrations</span>
            ) : (
              <select
                value={boundId || '__auto__'}
                onChange={(e) => patch({ [idKey]: e.target.value === '__auto__' ? '' : e.target.value })}
                disabled={saving}
                style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, maxWidth: 200 }}
              >
                <option value="__auto__">Auto ({usableCandidates.length === 1 ? usableCandidates[0].label : `${usableCandidates.length} connected`})</option>
                {candidates.map((r) => (
                  <option key={r.id} value={r.id}>{r.label}{recUsable(r) ? '' : ' (needs token)'}</option>
                ))}
              </select>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={{ ...card, gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={sectionHead}>Settings</div>
        <PixelButton size="sm" variant="ghost" onClick={onClose}>Done</PixelButton>
      </div>

      {toggle('enabled', 'Meeting Recorder enabled', get('enabled', false), (v) => patch({ enabled: v }))}
      {toggle('autoDetect', 'Auto-detect meetings (suggest recording, still confirm-first)', get('autoDetect', false), (v) => patch({ autoDetect: v }))}
      {toggle('purge', 'Delete raw A/V after filing (keep transcript)', get('purgeAvAfterFiling', true), (v) => patch({ purgeAvAfterFiling: v }))}

      {/* Phase J: connected accounts, calendar, auto-arm. */}
      <MeetingAutomationPanel
        settings={s as Record<string, unknown>}
        onSettingsChanged={() => window.cth.meetingGetSettings().then(setS).catch(() => {})}
      />

      <div style={row}>
        <span style={label}>Whisper model</span>
        <select
          value={get('whisperModel', 'base.en')}
          onChange={(e) => patch({ whisperModel: e.target.value })}
          disabled={saving}
          style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11 }}
        >
          {['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3'].map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
      </div>

      <div style={row}>
        <span style={label}>My mic label</span>
        <input
          type="text"
          defaultValue={get('meLabel', 'Me')}
          onBlur={(e) => patch({ meLabel: e.target.value || 'Me' })}
          disabled={saving}
          style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, width: 140 }}
        />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div style={row}>
          <span style={label}>Obsidian vault</span>
          <PixelButton size="sm" variant="ghost" onClick={pickVault} disabled={saving}>Choose folder…</PixelButton>
        </div>
        <span style={{ ...label, fontSize: 10, opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {get('obsidianVaultPath', '') || '(not set — notes filed locally only)'}
        </span>
      </div>

      <div style={row}>
        <span style={label}>Notes sub-folder</span>
        <input
          type="text"
          defaultValue={get('obsidianFolder', 'Meetings')}
          onBlur={(e) => patch({ obsidianFolder: e.target.value || 'Meetings' })}
          disabled={saving}
          style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, width: 140 }}
        />
      </div>

      <div style={{ ...sectionHead, fontSize: 11, marginTop: 4 }}>Required before deleting A/V</div>
      {toggle('sink-localDossier', 'Local dossier written', sinks.localDossier !== false, (v) => patch({ requiredSinks: { ...sinks, localDossier: v } }))}
      {toggle('sink-obsidian', 'Obsidian note filed', sinks.obsidian === true, (v) => patch({ requiredSinks: { ...sinks, obsidian: v } }))}
      {toggle('sink-mempalace', 'MemPalace drawer filed', sinks.mempalace === true, (v) => patch({ requiredSinks: { ...sinks, mempalace: v } }))}
      {toggle('sink-todos', 'TODOs filed', sinks.todos === true, (v) => patch({ requiredSinks: { ...sinks, todos: v } }))}

      <div style={{ ...sectionHead, fontSize: 11, marginTop: 4 }}>Cross-reference before creating TODOs</div>
      <p style={{ ...label, fontSize: 10, opacity: 0.7, margin: '0 0 2px' }}>
        Check these read-only sources so a meeting doesn’t create a TODO that’s already
        done or tracked. Each also needs its integration connected (Settings → Integrations).
      </p>
      {sourceRow('xref-jira', 'Jira (readonly)', 'jira', 'crossRefJira', 'jiraIntegrationId')}
      {sourceRow('xref-gmail', 'Gmail (readonly)', 'gmail', 'crossRefGmail', 'gmailIntegrationId')}
      {sourceRow('xref-outlook', 'Outlook (readonly)', 'outlook', 'crossRefOutlook', 'outlookIntegrationId')}
      {toggle('xref-notes', 'Apple Notes (readonly, macOS)', get('crossRefNotes', false), (v) => patch({ crossRefNotes: v }))}
    </div>
  );
}
