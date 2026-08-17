import { useCallback, useEffect, useState } from 'react';
import type { Agent } from '@/store/store';

/** Minimal project shape this panel needs (id + name for the membership chips). */
interface Project { id: string; name: string }

/**
 * OrgRolePanel — set an agent's org rank, per-agent model override, project
 * memberships, floater flag, and report-chain target. Writes through the validated
 * main-process path (hive.updateAgentMeta via window.cth.hiveUpdateAgentMeta), so
 * cycles / protected-god / invalid roles are rejected server-side.
 *
 * The BOSS (god) is fixed to orchestrator and not editable here.
 */

const MODEL_TIERS: Array<{ id: string; label: string }> = [
  { id: '', label: 'Auto (by role)' },
  { id: 'claude-opus-4-8', label: 'Opus (highest)' },
  { id: 'claude-sonnet-4-6', label: 'Sonnet (general)' },
  { id: 'claude-haiku-4-5-20251001', label: 'Haiku (fast/cheap)' }
];

const labelStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' };
const selStyle: React.CSSProperties = { fontFamily: 'var(--cth-font-mono)', fontSize: 11, maxWidth: 220 };

/** The org fields we read from the live registry (source of truth) so the panel
 *  reflects persisted values even before the store VM catches up on respawn. */
interface OrgLive { orgRole?: 'orchestrator' | 'manager' | 'worker'; model?: string; projects?: string[]; canWorkAnyProject?: boolean }

export function OrgRolePanel({ agent }: { agent: Agent }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [live, setLive] = useState<OrgLive | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const isGod = !!agent.isGod;

  const refreshLive = useCallback(async () => {
    try {
      const reg = await window.cth.hiveRegistry();
      const rec = (reg?.agents as Record<string, OrgLive> | undefined)?.[agent.id];
      if (rec) setLive({ orgRole: rec.orgRole, model: rec.model, projects: rec.projects, canWorkAnyProject: rec.canWorkAnyProject });
    } catch { /* registry not ready */ }
  }, [agent.id]);

  useEffect(() => {
    window.cth.projectsList().then(setProjects).catch(() => { /* not ready */ });
    void refreshLive();
  }, [refreshLive]);

  // Effective values: live registry wins, else the store VM.
  const role = live?.orgRole ?? agent.orgRole ?? (isGod ? 'orchestrator' : 'worker');
  const model = live?.model ?? agent.model ?? '';
  const memberProjects = live?.projects ?? agent.projects ?? [];
  const floater = live?.canWorkAnyProject ?? agent.canWorkAnyProject ?? false;

  const save = useCallback(async (patch: Parameters<typeof window.cth.hiveUpdateAgentMeta>[1]) => {
    setBusy(true); setNote('');
    try {
      const res = await window.cth.hiveUpdateAgentMeta(agent.id, patch);
      if (!res.ok) { setNote(res.reason || 'could not save'); }
      else { setNote('saved — applies on next spawn'); setTimeout(() => setNote(''), 1800); await refreshLive(); }
    } finally { setBusy(false); }
  }, [agent.id, refreshLive]);

  const toggleProject = (pid: string) => {
    const cur = new Set(memberProjects);
    if (cur.has(pid)) cur.delete(pid); else cur.add(pid);
    void save({ projects: [...cur] });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 10px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
      <div style={{ ...labelStyle }}>Org role &amp; delegation</div>

      {/* Rank */}
      <div style={rowStyle}>
        <span style={labelStyle}>Rank</span>
        {isGod ? (
          <span style={{ fontSize: 11, fontFamily: 'var(--cth-font-mono)' }}>Boss (orchestrator)</span>
        ) : (
          <select value={role} disabled={busy} style={selStyle}
            onChange={(e) => void save({ orgRole: e.target.value as 'manager' | 'worker' })}>
            <option value="manager">Manager</option>
            <option value="worker">Worker</option>
          </select>
        )}
      </div>

      {/* Per-agent model override */}
      {!isGod && (
        <div style={rowStyle}>
          <span style={labelStyle}>Model</span>
          <select value={model} disabled={busy} style={selStyle}
            onChange={(e) => void save({ model: e.target.value || null })}>
            {MODEL_TIERS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </div>
      )}

      {/* Project memberships */}
      {!isGod && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={labelStyle}>Projects (may pull work from)</span>
          {projects.length === 0 ? (
            <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>No projects yet — add them in Settings → Connections → Projects.</span>
          ) : (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
              {projects.map((p) => {
                const on = memberProjects.includes(p.id);
                return (
                  <button key={p.id} type="button" disabled={busy} onClick={() => toggleProject(p.id)}
                    style={{
                      padding: '2px 8px 1px', border: 'none', cursor: 'pointer',
                      fontFamily: 'var(--cth-font-mono)', fontSize: 11,
                      background: on ? 'var(--cth-mint, #bfe9cf)' : 'var(--cth-cream-200)',
                      boxShadow: `inset 0 0 0 1px ${on ? 'var(--cth-ink-700)' : 'var(--cth-ink-300)'}`
                    }}>{p.name}</button>
                );
              })}
            </div>
          )}
          <label style={{ ...rowStyle, cursor: 'pointer', marginTop: 2 }}>
            <span style={{ fontSize: 11 }}>Floater — can work any project</span>
            <input type="checkbox" checked={floater === true} disabled={busy}
              onChange={(e) => void save({ canWorkAnyProject: e.target.checked })} />
          </label>
        </div>
      )}

      {note && <span style={{ fontSize: 11, color: note.startsWith('saved') ? 'var(--cth-mint)' : 'var(--cth-danger, #c0392b)' }}>{note}</span>}
    </div>
  );
}
