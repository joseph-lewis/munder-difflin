import { useCallback, useEffect, useState } from 'react';
import { PixelButton } from '../PixelButton';

/** Mirror of main/gitMerge PrSummary (kept renderer-local like GitTab shapes). */
interface PrSummary {
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  headSha: string;
  url: string;
  author: string;
  mergeable?: string;
  reviewDecision?: string;
}

type GuardTier = 'unknown' | 'active' | 'degraded';

/** The PR panel — the HUMAN's merge surface. Agents open PRs via the broker;
 *  only the human merges, here, with an explicit confirm. Shows an honest
 *  guardrail label (never "Enforced"). */
export function PrPanel({ projectId }: { projectId: string }) {
  const [prs, setPrs] = useState<PrSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<number | null>(null);
  const [strategy, setStrategy] = useState<'squash' | 'merge' | 'rebase'>('squash');
  const [guard, setGuard] = useState<{ brokerRunning: boolean; credSuppressed: boolean; tier: GuardTier } | null>(null);
  const [noRepo, setNoRepo] = useState(false);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    setLoading(true);
    setError(undefined);
    try {
      const [g, list] = await Promise.all([
        window.cth.git.guardStatus().catch(() => null),
        window.cth.git.prList(projectId, 'open')
      ]);
      if (g) setGuard(g);
      if (list.ok) { setPrs(list.prs ?? []); setNoRepo(false); }
      else {
        if (/no configured githubRepo/i.test(list.error || '')) setNoRepo(true);
        else setError(list.error);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, 15000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const doReady = async (pr: PrSummary) => {
    setBusy(pr.number);
    setError(undefined);
    try {
      const r = await window.cth.git.prReady({ projectId, number: pr.number });
      if (!r.ok) { if (r.error !== 'cancelled') setError(r.error); }
      else await refresh();
    } finally {
      setBusy(null);
    }
  };

  const doMerge = async (pr: PrSummary) => {
    setBusy(pr.number);
    setError(undefined);
    try {
      // The native OS confirm dialog is shown in the main process; this is the
      // renderer request. Merge is bound to the head SHA in main.
      const r = await window.cth.git.prMerge({
        projectId,
        number: pr.number,
        sha: pr.headSha,
        strategy,
        deleteBranch: true
      });
      if (!r.ok) { if (r.error !== 'cancelled') setError(r.error); }
      else await refresh();
    } finally {
      setBusy(null);
    }
  };

  if (noRepo) {
    return (
      <div style={{ padding: '8px 12px', fontSize: 12, color: 'var(--cth-ink-500)' }}>
        No <code style={{ fontFamily: 'var(--cth-font-mono)' }}>githubRepo</code> configured for this project — PRs unavailable.
      </div>
    );
  }

  return (
    <div>
      <GuardBadge guard={guard} />

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px' }}>
        <label style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>merge as</label>
        <select
          value={strategy}
          onChange={(e) => setStrategy(e.target.value as 'squash' | 'merge' | 'rebase')}
          style={{
            fontFamily: 'var(--cth-font-ui)', fontSize: 12, padding: '1px 4px',
            background: 'var(--cth-cream-100)', color: 'var(--cth-ink-900)',
            border: '1px solid var(--cth-ink-300)'
          }}
        >
          <option value="squash">squash</option>
          <option value="merge">merge commit</option>
          <option value="rebase">rebase</option>
        </select>
        <div style={{ marginLeft: 'auto' }}>
          <PixelButton variant="ghost" size="sm" onClick={refresh} disabled={loading}>
            {loading ? '...' : 'refresh'}
          </PixelButton>
        </div>
      </div>

      {error && (
        <div style={{
          padding: '4px 10px', margin: '0 8px 4px',
          background: 'var(--cth-coral-light)', color: 'var(--cth-ink-900)',
          fontSize: 12, boxShadow: 'inset 0 0 0 1px var(--cth-coral)'
        }}>{error}</div>
      )}

      {prs.length === 0 ? (
        <div style={{ padding: '4px 12px', color: 'var(--cth-ink-500)', fontSize: 13 }}>
          {loading ? 'loading…' : 'no open PRs'}
        </div>
      ) : (
        prs.map((pr) => (
          <div key={pr.number} style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '6px 10px', borderBottom: '1px solid var(--cth-ink-100)'
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{
                fontSize: 13, color: 'var(--cth-ink-900)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
              }} title={pr.title}>
                <span style={{ color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>#{pr.number}</span>
                {' '}{pr.title}
                {pr.isDraft && <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--cth-ink-500)' }}>DRAFT</span>}
              </div>
              <div style={{ fontSize: 11, color: 'var(--cth-ink-500)', fontFamily: 'var(--cth-font-mono)' }}>
                {pr.baseRefName} ← {pr.headRefName} · {pr.headSha.slice(0, 8)} · @{pr.author}
                {pr.mergeable === 'CONFLICTING' && <span style={{ color: 'var(--cth-coral)' }}> · conflicts</span>}
              </div>
            </div>
            <button
              onClick={() => window.open ? window.open(pr.url, '_blank') : undefined}
              title="Open on GitHub"
              style={{ background: 'transparent', border: 'none', cursor: 'pointer', color: 'var(--cth-ink-500)', fontSize: 12 }}
            >↗</button>
            {pr.isDraft ? (
              <PixelButton
                variant="ghost"
                size="sm"
                disabled={busy === pr.number}
                onClick={() => doReady(pr)}
              >
                {busy === pr.number ? '…' : 'mark ready'}
              </PixelButton>
            ) : (
              <PixelButton
                variant="primary"
                size="sm"
                disabled={busy === pr.number || pr.mergeable === 'CONFLICTING'}
                onClick={() => doMerge(pr)}
              >
                {busy === pr.number ? '…' : 'merge'}
              </PixelButton>
            )}
          </div>
        ))
      )}
    </div>
  );
}

function GuardBadge({ guard }: { guard: { brokerRunning: boolean; credSuppressed: boolean; tier: GuardTier } | null }) {
  if (!guard) return null;
  const tier = guard.tier;
  const bg = tier === 'active' ? 'var(--cth-mint)' : tier === 'degraded' ? 'var(--cth-coral-light)' : 'var(--cth-cream-100)';
  const label =
    tier === 'active' ? 'best-effort guardrails active'
      : tier === 'degraded' ? 'guardrails degraded — agent ran without full suppression'
        : 'guardrails: no isolated agent yet';
  const detail = guard.brokerRunning ? 'broker up' : 'broker down';
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 6,
      padding: '4px 10px', margin: '4px 8px',
      background: bg, boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
      fontSize: 11, color: 'var(--cth-ink-900)'
    }}>
      <span style={{ width: 6, height: 6, background: tier === 'active' ? 'var(--cth-ink-900)' : 'var(--cth-coral)' }} />
      <span>{label}</span>
      <span style={{ marginLeft: 'auto', color: 'var(--cth-ink-500)' }} title="Best-effort in-app guardrails: agents' GitHub credentials are suppressed and they publish/PR via the broker; merges are human-only from this app. This is NOT an OS sandbox — a same-UID process could still bypass it. Treat as a strong default, not a hard boundary.">
        {detail} · human-only merge
      </span>
    </div>
  );
}
