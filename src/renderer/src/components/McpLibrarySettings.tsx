import { useCallback, useEffect, useState } from 'react';
import type { UserMcpServer, UserMcpImportCandidate } from '@shared/userMcp';

/**
 * MCP Library — import the user's own Cursor MCP servers (~/.cursor/mcp.json) into
 * an office-owned library and grant them to agents by ORG ROLE. Distinct from the
 * built-in catalog (McpDefaultsSettings):
 *   - Imported servers are UNTRUSTED user commands: disabled + ungranted by default.
 *   - The picker shows the executable, argv (secrets redacted), remote host, and
 *     env/header KEY names BEFORE consent, and warns on `sh -c …` shells.
 *   - Grants here are role-based (orchestrator/manager/worker); per-agent grants are
 *     available in each agent's own panel.
 *
 * Everything flows through window.cth.mcp* (main process). Secret VALUES never reach
 * the renderer — the preview only ever shows key names + host.
 */

const ROLES: Array<{ id: string; label: string }> = [
  { id: 'orchestrator', label: 'Boss (Michael)' },
  { id: 'manager', label: 'Managers' },
  { id: 'worker', label: 'Workers' }
];

const labelStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const chip: React.CSSProperties = {
  fontFamily: 'var(--cth-font-mono)', fontSize: 10, padding: '1px 5px',
  background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
};
const card: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px',
  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
};

export function McpLibrarySettings() {
  const [lib, setLib] = useState<UserMcpServer[]>([]);
  const [candidates, setCandidates] = useState<UserMcpImportCandidate[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');

  const refreshLib = useCallback(async () => {
    try { setLib(await window.cth.mcpListUser()); } catch { /* main not ready */ }
  }, []);

  useEffect(() => { void refreshLib(); }, [refreshLib]);

  const flash = (m: string) => { setNote(m); setTimeout(() => setNote(''), 1800); };

  const scan = useCallback(async () => {
    setBusy(true); setErr('');
    try {
      const res = await window.cth.mcpListImportable();
      if (!res.ok) { setErr(res.error); setCandidates([]); return; }
      setCandidates(res.candidates);
      // Pre-select servers not already imported (the common case).
      setPicked(new Set(res.candidates.filter((c) => !c.alreadyImported).map((c) => c.key)));
    } catch {
      setErr('Could not read ~/.cursor/mcp.json');
      setCandidates([]);
    } finally { setBusy(false); }
  }, []);

  const doImport = useCallback(async () => {
    if (picked.size === 0) return;
    setBusy(true); setErr('');
    try {
      const res = await window.cth.mcpImport([...picked]);
      if (!res.ok) { setErr(res.error); return; }
      flash(`Imported ${res.imported.length} server(s) — disabled + ungranted. Enable + grant below.`);
      setCandidates(null); setPicked(new Set());
      await refreshLib();
    } finally { setBusy(false); }
  }, [picked, refreshLib]);

  const patchServer = useCallback(async (id: string, patch: Partial<Pick<UserMcpServer, 'enabled' | 'grantedRoles'>>) => {
    try {
      await window.cth.mcpUpdateUser(id, patch);
      await refreshLib();
    } catch { setErr('Could not save'); }
  }, [refreshLib]);

  const removeServer = useCallback(async (id: string) => {
    try { await window.cth.mcpRemoveUser(id); await refreshLib(); flash('Removed'); }
    catch { setErr('Could not remove'); }
  }, [refreshLib]);

  const toggleRole = (s: UserMcpServer, role: string) => {
    const cur = new Set(s.grantedRoles ?? []);
    if (cur.has(role)) cur.delete(role); else cur.add(role);
    void patchServer(s.id, { grantedRoles: [...cur] });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <div style={{ ...labelStyle, marginBottom: 6 }}>MCP library — import from Cursor</div>
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)' }}>
          Import the MCP servers from your own Cursor config (<code>~/.cursor/mcp.json</code>) so office
          agents can use them as tools. Imported servers are <strong>untrusted user commands</strong>: they
          arrive <strong>disabled and granted to no one</strong>. Enable each one and grant it to the roles
          that should have it. Secrets are read from your config and stored encrypted — their values are never
          shown here. Takes effect on the next agent spawn. <em>(Currently applied to Claude-based agents.)</em>
        </span>
      </div>

      {/* Scan / import flow */}
      {candidates === null ? (
        <button type="button" onClick={() => void scan()} disabled={busy} style={importBtn}>
          {busy ? 'Scanning…' : 'Scan ~/.cursor/mcp.json'}
        </button>
      ) : candidates.length === 0 ? (
        <div style={{ ...card }}>
          <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{err || 'No MCP servers found in ~/.cursor/mcp.json.'}</span>
          <button type="button" onClick={() => setCandidates(null)} style={ghostBtn}>Back</button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span style={{ ...labelStyle }}>Found {candidates.length} — pick which to import</span>
          {candidates.map((c) => {
            const on = picked.has(c.key);
            return (
              <div key={c.key} style={{ ...card, boxShadow: `inset 0 0 0 1px ${on ? 'var(--cth-ink-900)' : 'var(--cth-ink-300)'}` }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input type="checkbox" checked={on} onChange={() => {
                    const next = new Set(picked); if (on) next.delete(c.key); else next.add(c.key); setPicked(next);
                  }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{c.key}</span>
                  <span style={chip}>{c.transport}</span>
                  {c.tier === 'secret' && <span style={{ ...chip, color: '#6E1423' }}>secret</span>}
                  {c.alreadyImported && <span style={{ ...chip }}>re-import</span>}
                  {c.warnShell && <span style={{ ...chip, color: '#9a1e1e', background: '#f6d3c4' }}>⚠ shell -c</span>}
                </label>
                <div style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)', wordBreak: 'break-all', paddingLeft: 24 }}>
                  {c.transport === 'stdio'
                    ? <>{c.command} {(c.argsRedacted ?? []).join(' ')}</>
                    : <>{c.host ?? '(remote)'}</>}
                </div>
                {(c.envKeys.length > 0 || c.headerKeys.length > 0) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingLeft: 24 }}>
                    {c.envKeys.map((k) => <span key={`e-${k}`} style={chip}>{k}</span>)}
                    {c.headerKeys.map((k) => <span key={`h-${k}`} style={chip}>hdr:{k}</span>)}
                  </div>
                )}
                {c.warnShell && (
                  <span style={{ fontSize: 11, color: '#9a1e1e', paddingLeft: 24 }}>
                    Runs a shell command line — review it above before importing.
                  </span>
                )}
              </div>
            );
          })}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" onClick={() => void doImport()} disabled={busy || picked.size === 0} style={importBtn}>
              Import {picked.size || ''} server(s)
            </button>
            <button type="button" onClick={() => setCandidates(null)} style={ghostBtn}>Cancel</button>
          </div>
        </div>
      )}

      {/* The imported library */}
      {lib.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span style={{ ...labelStyle }}>Your imported servers</span>
          {lib.map((s) => (
            <div key={s.id} style={{ ...card }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--cth-ink-900)' }}>
                  {s.label} <code style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)', fontWeight: 400 }}>{s.id}</code>
                  {s.tier === 'secret' && <span style={{ ...chip, marginLeft: 6, color: '#6E1423' }}>secret</span>}
                  {s.warnShell && <span style={{ ...chip, marginLeft: 4, color: '#9a1e1e', background: '#f6d3c4' }}>⚠ shell</span>}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" onClick={() => void patchServer(s.id, { enabled: !s.enabled })} style={{
                    ...toggleBtn, background: s.enabled ? 'var(--cth-lemon)' : 'var(--cth-cream-200)'
                  }}>{s.enabled ? 'enabled' : 'disabled'}</button>
                  <button type="button" onClick={() => void removeServer(s.id)} style={ghostBtn}>remove</button>
                </div>
              </div>
              {/* Role grants (only meaningful when enabled) */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, opacity: s.enabled ? 1 : 0.5, paddingTop: 2 }}>
                <span style={{ ...labelStyle }}>Grant to</span>
                {ROLES.map((r) => {
                  const granted = (s.grantedRoles ?? []).includes(r.id);
                  return (
                    <button key={r.id} type="button" disabled={!s.enabled}
                      onClick={() => toggleRole(s, r.id)}
                      style={{ ...toggleBtn, background: granted ? 'var(--cth-mint, #bfe9cf)' : 'var(--cth-cream-200)' }}>
                      {r.label}
                    </button>
                  );
                })}
              </div>
              {s.enabled && (s.grantedRoles ?? []).length === 0 && (
                <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>Enabled but granted to no role — no agent gets it yet.</span>
              )}
            </div>
          ))}
          <span style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
            Grants apply on the next agent spawn. Per-agent grants are set in each agent's panel.
          </span>
        </div>
      )}

      {err && <span style={{ fontSize: 12, color: 'var(--cth-danger, #c0392b)' }}>{err}</span>}
      {note && <span style={{ fontSize: 12, color: 'var(--cth-mint)' }}>{note}</span>}
    </div>
  );
}

const importBtn: React.CSSProperties = {
  alignSelf: 'flex-start', padding: '5px 12px 3px', background: 'var(--cth-lemon)',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-900)', border: 'none',
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '14px',
  color: 'var(--cth-ink-900)', cursor: 'pointer', textTransform: 'uppercase'
};
const ghostBtn: React.CSSProperties = {
  padding: '4px 10px 2px', background: 'transparent', boxShadow: 'inset 0 0 0 1px var(--cth-ink-500)',
  border: 'none', fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '14px',
  color: 'var(--cth-ink-700)', cursor: 'pointer', textTransform: 'uppercase'
};
const toggleBtn: React.CSSProperties = {
  padding: '3px 9px 1px', boxShadow: 'inset 0 0 0 1px var(--cth-ink-700)', border: 'none',
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '14px',
  color: 'var(--cth-ink-900)', cursor: 'pointer', textTransform: 'uppercase'
};
