import { useCallback, useEffect, useState } from 'react';

/**
 * Projects settings — create/edit the office's Projects (Settings → Connections).
 * A Project ties work to a repo + manager + reviewers + dispatch policy, which is
 * what makes escalation and (later) autonomous pull-work deterministic. All writes
 * go through the validated main path (window.cth.projectsUpsert/Remove).
 */

interface Project {
  id: string;
  name: string;
  repoRoot?: string;
  defaultBranch?: string;
  githubRepo?: string;
  primaryManagerId?: string | null;
  reviewerIds?: string[];
  /** Review-gate policy. 'off' (or unset with no reviewers) disables the gate. */
  reviewPolicy?: 'off' | 'smart' | 'every' | 'risky-only';
  /** How many fix rounds a worker gets on a FAIL before the card is parked blocked. */
  reviewMaxRounds?: number;
  dispatchPolicy?: 'assigned-only' | 'pull-when-idle' | 'auto';
  /** Tools that require human approval for this project's unattended workers. */
  approvalTools?: string[];
  /** Deterministic verification bookend: a shell command run in the worker's worktree
   *  when a task completes. Non-zero exit / a dirty tree REOPENS the card. Runs with
   *  your privileges — arming it requires a native confirm. */
  verifyCommand?: string;
  /** Wall-clock timeout for verifyCommand (ms). Blank ⇒ 120s default. */
  verifyTimeoutMs?: number;
}

/** Parse a comma/space-separated tool list into a clean array (UI-side; main
 *  re-validates on save). */
function parseToolList(raw: string): string[] {
  return Array.from(new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)));
}

const DISPATCH: Array<{ id: NonNullable<Project['dispatchPolicy']>; label: string }> = [
  { id: 'assigned-only', label: 'Assigned only (safest — workers act only on pushed cards)' },
  { id: 'pull-when-idle', label: 'Pull when idle (idle workers may lease eligible cards)' },
  { id: 'auto', label: 'Auto (fully autonomous claim; still human-gated at merge)' }
];

const REVIEW_POLICY: Array<{ id: NonNullable<Project['reviewPolicy']>; label: string }> = [
  { id: 'off', label: 'Off (no independent review gate)' },
  { id: 'smart', label: 'Smart (review non-trivial/risky diffs; skip tiny docs changes)' },
  { id: 'risky-only', label: 'Risky only (review only auth/payments/migrations/large diffs)' },
  { id: 'every', label: 'Every (review every completed card)' }
];

const labelStyle: React.CSSProperties = {
  fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px',
  color: 'var(--cth-ink-500)', textTransform: 'uppercase'
};
const input: React.CSSProperties = {
  width: '100%', padding: '5px 8px', background: 'var(--cth-paper-100)', border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', fontSize: 12, fontFamily: 'var(--cth-font-mono)'
};
const field: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 3 };
const btn: React.CSSProperties = {
  padding: '5px 12px 3px', background: 'var(--cth-lemon)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-900)',
  border: 'none', fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '14px',
  color: 'var(--cth-ink-900)', cursor: 'pointer', textTransform: 'uppercase'
};
const ghost: React.CSSProperties = { ...btn, background: 'transparent', boxShadow: 'inset 0 0 0 1px var(--cth-ink-500)', color: 'var(--cth-ink-700)' };

const blankDraft = (): Project => ({ id: '', name: '', defaultBranch: 'main', dispatchPolicy: 'pull-when-idle' });

export function ProjectsSettings() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [draft, setDraft] = useState<Project | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');

  const refresh = useCallback(async () => {
    try { setProjects(await window.cth.projectsList()); } catch { /* not ready */ }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const flash = (m: string) => { setNote(m); setTimeout(() => setNote(''), 1800); };
  const startNew = () => { setDraft(blankDraft()); setIsNew(true); setErr(''); };
  // Normalise the draft so what the form SHOWS is what will be SAVED. Legacy projects
  // may have an undefined dispatchPolicy/reviewPolicy; the selects render a default
  // for those, so we materialise that default into the draft up front — otherwise a
  // save-without-touching-the-select would silently persist `undefined` (which the
  // dispatcher reads as 'assigned-only' and the review gate reads as 'off'),
  // contradicting the displayed value (Codex review).
  const startEdit = (p: Project) => {
    setDraft({
      ...p,
      dispatchPolicy: p.dispatchPolicy ?? 'pull-when-idle',
      reviewPolicy: p.reviewPolicy ?? ((p.reviewerIds && p.reviewerIds.length) ? 'smart' : 'off')
    });
    setIsNew(false); setErr('');
  };
  const cancel = () => { setDraft(null); setErr(''); };
  const patch = (p: Partial<Project>) => setDraft((d) => (d ? { ...d, ...p } : d));

  const save = async () => {
    if (!draft) return;
    setErr('');
    const res = await window.cth.projectsUpsert(draft);
    if (!res.ok) { setErr(res.error || 'Could not save'); return; }
    flash(isNew ? 'Project created' : 'Project updated');
    setDraft(null);
    await refresh();
  };

  const remove = async (id: string) => {
    await window.cth.projectsRemove(id);
    flash('Removed');
    await refresh();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <div style={{ ...labelStyle, marginBottom: 6 }}>Projects</div>
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)' }}>
          A project ties work to a repo, a manager, reviewers, and a dispatch policy. Meeting TODOs and
          escalation route by project; workers pull work only from projects they belong to.
        </span>
      </div>

      {draft ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '10px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
          <div style={field}>
            <span style={labelStyle}>Name</span>
            <input style={input} value={draft.name} placeholder="e.g. BusMinder"
              onChange={(e) => patch({ name: e.target.value, ...(isNew ? { id: e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) } : {}) })} />
          </div>
          <div style={field}>
            <span style={labelStyle}>Id {isNew ? '' : '(fixed)'}</span>
            <input style={{ ...input, opacity: isNew ? 1 : 0.6 }} value={draft.id} readOnly={!isNew}
              onChange={(e) => patch({ id: e.target.value })} />
          </div>
          <div style={field}>
            <span style={labelStyle}>Repo root (absolute path)</span>
            <input style={input} value={draft.repoRoot ?? ''} placeholder="/Users/you/src/Projects/BusMinder"
              onChange={(e) => patch({ repoRoot: e.target.value })} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ ...field, flex: 1 }}>
              <span style={labelStyle}>Default branch</span>
              <input style={input} value={draft.defaultBranch ?? ''} placeholder="main"
                onChange={(e) => patch({ defaultBranch: e.target.value })} />
            </div>
            <div style={{ ...field, flex: 1 }}>
              <span style={labelStyle}>GitHub repo (owner/repo)</span>
              <input style={input} value={draft.githubRepo ?? ''} placeholder="owner/repo"
                onChange={(e) => patch({ githubRepo: e.target.value })} />
            </div>
          </div>
          <div style={field}>
            <span style={labelStyle}>Project manager (agent id)</span>
            <input style={input} value={draft.primaryManagerId ?? ''} placeholder="e.g. jim  (workers escalate here first)"
              onChange={(e) => patch({ primaryManagerId: e.target.value || null })} />
          </div>
          <div style={field}>
            <span style={labelStyle}>Reviewers (agent ids)</span>
            <input style={input}
              value={(draft.reviewerIds ?? []).join(', ')}
              placeholder="e.g. dwight, jim  (blank = gate off unless a policy + PM is set)"
              onChange={(e) => patch({ reviewerIds: parseToolList(e.target.value) })} />
            <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', lineHeight: '15px' }}>
              Independent reviewers who approve a worker's completed cards before they're accepted. A
              reviewer is never the card's assignee (no self-review); the project manager above is
              preferred as reviewer when the gate is active. Merge always stays human-only.
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ ...field, flex: 3 }}>
              <span style={labelStyle}>Review policy</span>
              <select style={{ ...input, fontFamily: 'var(--cth-font-mono)' }}
                value={draft.reviewPolicy ?? ((draft.reviewerIds && draft.reviewerIds.length) ? 'smart' : 'off')}
                onChange={(e) => patch({ reviewPolicy: e.target.value as Project['reviewPolicy'] })}>
                {REVIEW_POLICY.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
              </select>
            </div>
            <div style={{ ...field, flex: 1 }}>
              <span style={labelStyle}>Max fix rounds</span>
              <input style={input} type="number" min={0} max={10}
                value={draft.reviewMaxRounds != null ? draft.reviewMaxRounds : ''}
                placeholder="1"
                onChange={(e) => {
                  const s = e.target.value.trim();
                  patch({ reviewMaxRounds: s === '' ? undefined : Math.max(0, Math.min(10, Math.round(Number(s)))) });
                }} />
            </div>
          </div>
          <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', lineHeight: '15px', marginTop: -4 }}>
            The gate is OFF unless this project lists at least one reviewer, OR sets a non-Off policy
            together with a project manager (who then reviews). A PM alone with no policy never gates.
          </span>
          <div style={field}>
            <span style={labelStyle}>Dispatch policy</span>
            <select style={{ ...input, fontFamily: 'var(--cth-font-mono)' }} value={draft.dispatchPolicy ?? 'pull-when-idle'}
              onChange={(e) => patch({ dispatchPolicy: e.target.value as Project['dispatchPolicy'] })}>
              {DISPATCH.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
            </select>
          </div>
          <div style={field}>
            <span style={labelStyle}>Approval-required tools</span>
            <input style={input}
              value={(draft.approvalTools ?? []).join(', ')}
              placeholder="e.g. Bash, WebFetch  (blank = none)"
              onChange={(e) => patch({ approvalTools: parseToolList(e.target.value) })} />
            <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', lineHeight: '15px' }}>
              An unattended worker on this project is BLOCKED from these exact tool calls until you
              approve them on the Ask&nbsp;Me board (union with the global list in Settings). Case-sensitive
              Claude Code tool ids.
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ ...field, flex: 3 }}>
              <span style={labelStyle}>Verification command</span>
              <input style={input} value={draft.verifyCommand ?? ''}
                placeholder="e.g. npm test  (blank = off)"
                onChange={(e) => patch({ verifyCommand: e.target.value })} />
            </div>
            <div style={{ ...field, flex: 1 }}>
              <span style={labelStyle}>Timeout (s)</span>
              <input style={input} type="number" min={1} max={1800}
                value={draft.verifyTimeoutMs != null ? Math.round(draft.verifyTimeoutMs / 1000) : ''}
                placeholder="120"
                onChange={(e) => {
                  const s = e.target.value.trim();
                  patch({ verifyTimeoutMs: s === '' ? undefined : Math.max(1, Math.round(Number(s))) * 1000 });
                }} />
            </div>
          </div>
          <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', lineHeight: '15px', marginTop: -4 }}>
            When a task on this project completes, this command runs in the worker's worktree BEFORE
            the reviewer sees it. A non-zero exit, or any uncommitted changes it leaves, REOPENS the card
            for the worker to fix. <strong style={{ color: 'var(--cth-ink-700)' }}>This is not a sandbox</strong> — it
            runs with your privileges, like a git hook you configured. Changing it needs a confirm.
          </span>
          {err && <span style={{ fontSize: 12, color: 'var(--cth-danger, #c0392b)' }}>{err}</span>}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={btn} onClick={() => void save()}>{isNew ? 'Create' : 'Save'}</button>
            <button type="button" style={ghost} onClick={cancel}>Cancel</button>
          </div>
        </div>
      ) : (
        <button type="button" style={{ ...btn, alignSelf: 'flex-start' }} onClick={startNew}>+ Add project</button>
      )}

      {projects.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {projects.map((p) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--cth-ink-900)' }}>
                  {p.name} <code style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-ink-500)', fontWeight: 400 }}>{p.id}</code>
                </span>
                <span style={{ fontSize: 11, color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {p.dispatchPolicy ?? 'dispatch: unset'}{p.primaryManagerId ? ` · PM: ${p.primaryManagerId}` : ''}{(p.reviewerIds && p.reviewerIds.length) ? ` · review: ${p.reviewerIds.length}` : ''}{p.verifyCommand?.trim() ? ' · verify ✓' : ''}{p.repoRoot ? ` · ${p.repoRoot}` : ''}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                <button type="button" style={ghost} onClick={() => startEdit(p)}>edit</button>
                <button type="button" style={ghost} onClick={() => void remove(p.id)}>remove</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {note && <span style={{ fontSize: 12, color: 'var(--cth-mint)' }}>{note}</span>}
    </div>
  );
}
