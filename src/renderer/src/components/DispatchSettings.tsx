import { useEffect, useState, type CSSProperties } from 'react';

/**
 * DispatchSettings — the operator control for #23 auto-dispatch.
 *
 * Auto-dispatch lets IDLE workers autonomously pull eligible, God-authored,
 * project-scoped kanban cards (project must opt in via its dispatch policy). It ships
 * OFF. Three modes:
 *   - off      — fully inert (no ledger read/write).
 *   - observe  — computes matches + audits them, mutates NOTHING (dry-run to build
 *                trust before flipping it live).
 *   - on       — claims → delivers → maintains leases. Routes WORK only; merges to a
 *                repo's main stay HUMAN-ONLY (this never touches GitHub).
 *
 * Switching to 'on' requires an explicit confirm — it's the one mode that mutates the
 * ledger and hands real work to workers.
 */

type DispatchMode = 'off' | 'observe' | 'on';

interface AuditEvent {
  at: number;
  mode: string;
  kind: string;
  taskId?: string;
  workerId?: string;
  projectId?: string;
  taskRev?: number;
  reason?: string;
}

const box: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10 };
const label: CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase', marginBottom: 2
};
const seg: CSSProperties = {
  display: 'inline-flex', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', borderRadius: 3, overflow: 'hidden'
};
function segBtn(active: boolean): CSSProperties {
  return {
    padding: '5px 12px', fontSize: 12, fontFamily: 'var(--cth-font-mono)', cursor: 'pointer', border: 'none',
    background: active ? 'var(--cth-ink-900)' : 'transparent',
    color: active ? 'var(--cth-paper-100)' : 'var(--cth-ink-700)'
  };
}

const MODE_HELP: Record<DispatchMode, string> = {
  off: 'Inert. Nothing is read or written.',
  observe: 'Dry-run: computes and logs which idle worker WOULD take which card. Mutates nothing.',
  on: 'Live: idle workers claim + start eligible God-authored project cards. Merges stay human-only.'
};

export function DispatchSettings(): JSX.Element {
  const [mode, setMode] = useState<DispatchMode>('off');
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const refresh = async (): Promise<void> => {
    try {
      const s = await window.cth.dispatchStatus();
      setMode((s.mode ?? 'off') as DispatchMode);
      setAudit(Array.isArray(s.audit) ? s.audit.slice(-40).reverse() : []);
    } catch { /* best-effort */ }
  };

  useEffect(() => {
    void refresh();
    // Live audit stream (observe + on).
    const off = window.cth.onDispatchAudit((e) => {
      setAudit((prev) => [e, ...prev].slice(0, 40));
    });
    return off;
  }, []);

  const change = async (next: DispatchMode): Promise<void> => {
    if (next === mode) return;
    setErr('');
    if (next === 'on') {
      const ok = window.confirm(
        'Turn ON auto-dispatch?\n\nIdle workers will autonomously CLAIM and START eligible ' +
        'God-authored project cards (only projects that opted in). This mutates the task ' +
        'ledger. Merges to a repo\u2019s main branch remain human-only \u2014 this only routes work.\n\n' +
        'You can drop back to Observe or Off at any time.'
      );
      if (!ok) return;
    }
    setBusy(true);
    try {
      const r = await window.cth.dispatchSetMode(next);
      if (r.ok) { setMode(next); }
      else { setErr(r.error ?? 'could not change mode'); }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  return (
    <div style={box}>
      <div style={label}>Auto-dispatch (idle workers pull work)</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={seg} role="group" aria-label="Auto-dispatch mode">
          {(['off', 'observe', 'on'] as DispatchMode[]).map((m) => (
            <button key={m} type="button" style={segBtn(mode === m)} disabled={busy}
              onClick={() => void change(m)}>
              {m}
            </button>
          ))}
        </div>
        {err && <span style={{ fontSize: 12, color: 'var(--cth-danger, #c0392b)' }}>{err}</span>}
      </div>
      <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{MODE_HELP[mode]}</span>

      {mode !== 'off' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
          <div style={label}>Recent dispatch activity</div>
          {audit.length === 0 ? (
            <span style={{ fontSize: 12, color: 'var(--cth-ink-400)' }}>No events yet.</span>
          ) : (
            <div style={{
              maxHeight: 180, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2,
              padding: 6, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
            }}>
              {audit.map((e, i) => (
                <div key={`${e.at}-${i}`} style={{ fontSize: 11, fontFamily: 'var(--cth-font-mono)', color: 'var(--cth-ink-600)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  <span style={{ color: 'var(--cth-ink-400)' }}>{new Date(e.at).toLocaleTimeString()}</span>
                  {' '}<b style={{ color: 'var(--cth-ink-800)' }}>{e.kind}</b>
                  {e.taskId ? ` ${e.taskId}` : ''}{e.workerId ? ` → ${e.workerId}` : ''}
                  {e.projectId ? ` [${e.projectId}]` : ''}{e.reason ? ` · ${e.reason}` : ''}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
