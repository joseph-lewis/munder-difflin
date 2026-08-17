/**
 * Cross-reference proposed action items BEFORE they become TODOs (main process).
 *
 * The office should never propose work that's already done or already tracked.
 * For each candidate action item we consult a set of pluggable SOURCES:
 *   - codebase   : ripgrep over the user's repos (is there code/commits for this?)
 *   - mempalace  : semantic memory (did we discuss/decide/do this before?)
 *   - jira       : existing issues (open + recently closed)      [Phase I]
 *   - email      : relevant threads (readonly)                    [Phase I]
 *   - notes      : Apple Notes (readonly)                         [Phase I]
 *
 * Each source returns evidence hits. A light classifier turns the evidence into
 * one of: `new | likely-done | already-tracked | in-progress`. Only `new` items
 * become proposed TODOs; the rest are surfaced with their evidence so the user
 * can see WHY they were held back.
 *
 * Sources are injected (dependency-free core) so this stays unit-testable and so
 * Phase I can add Jira/email/Notes without touching the classifier.
 */

export type CrossRefVerdict = 'new' | 'likely-done' | 'already-tracked' | 'in-progress';

export interface CrossRefEvidence {
  source: string;          // 'codebase' | 'mempalace' | 'jira' | 'email' | 'notes'
  detail: string;          // short human-readable evidence line
  ref?: string;            // path / url / id
  strength: 'weak' | 'strong';
}

export interface CrossRefResult {
  text: string;            // the original action item text
  owner?: string;
  due?: string;
  verdict: CrossRefVerdict;
  evidence: CrossRefEvidence[];
}

/** A source examines ONE candidate and returns any evidence it found. */
export interface CrossRefSource {
  name: string;
  /** Return evidence that this item is done / tracked / in progress. Empty = no signal. */
  check: (item: { text: string; owner?: string }) => Promise<CrossRefEvidence[]>;
}

/** Turn a free-text action item into a few good search terms (drop stopwords,
 *  keep distinctive nouns/verbs). Deliberately simple + dependency-free. */
export function keywordsFor(text: string): string[] {
  const STOP = new Set([
    'the', 'a', 'an', 'to', 'for', 'of', 'and', 'or', 'in', 'on', 'with', 'we', 'i',
    'should', 'need', 'needs', 'make', 'add', 'update', 'fix', 'create', 'do', 'that',
    'this', 'it', 'is', 'are', 'be', 'will', 'can', 'our', 'my', 'me', 'you', 'them',
    'get', 'set', 'up', 'out', 'into', 'from', 'by', 'as', 'at', 'so', 'if', 'then'
  ]);
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s.-]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOP.has(w))
    )
  ).slice(0, 6);
}

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

/** ripgrep one term across repos; resolves the count of matching files (capped). */
function rgCount(term: string, repoPaths: string[]): Promise<number> {
  return new Promise((resolve) => {
    const dirs = repoPaths.filter((p) => p && existsSync(p));
    if (dirs.length === 0 || !term) { resolve(0); return; }
    // --files-with-matches + --max-count keeps this cheap; -i case-insensitive.
    const args = ['--files-with-matches', '--fixed-strings', '--ignore-case', '--max-count', '1', term, ...dirs];
    let out = '';
    let done = false;
    const finish = (n: number): void => { if (!done) { done = true; resolve(n); } };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('rg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { finish(0); return; }
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* noop */ } finish(0); }, 8000);
    proc.stdout?.on('data', (d: Buffer) => { out += d.toString(); if (out.length > 100_000) { try { proc.kill(); } catch { /* noop */ } } });
    proc.on('error', () => { clearTimeout(timer); finish(0); });
    proc.on('close', () => {
      clearTimeout(timer);
      const files = out.split('\n').filter((l) => l.trim()).length;
      finish(files);
    });
  });
}

/** Codebase source: greps the configured repos for the item's keywords. Multiple
 *  distinctive keywords matching in the same repos is a strong "maybe already
 *  addressed" signal; a single common keyword is weak. */
export function codebaseSource(repoPaths: string[]): CrossRefSource {
  return {
    name: 'codebase',
    check: async (item) => {
      const kws = keywordsFor(item.text);
      if (kws.length === 0 || repoPaths.length === 0) return [];
      const counts = await Promise.all(kws.map((k) => rgCount(k, repoPaths)));
      const hitKws = kws.filter((_, i) => counts[i] > 0);
      if (hitKws.length === 0) return [];
      const strong = hitKws.length >= Math.min(3, kws.length);
      return [{
        source: 'codebase',
        detail: `found ${hitKws.length}/${kws.length} keywords in code: ${hitKws.join(', ')}`,
        strength: strong ? 'strong' : 'weak'
      }];
    }
  };
}

/** MemPalace source: semantic search for the item; a hit means we've discussed /
 *  decided / done something related before. */
export function mempalaceSource(
  search: (query: string) => Promise<{ ok: boolean; output: string }>
): CrossRefSource {
  return {
    name: 'mempalace',
    check: async (item) => {
      const res = await search(item.text).catch(() => ({ ok: false, output: '' }));
      if (!res.ok || !res.output || !res.output.trim()) return [];
      // A non-empty semantic result set is a weak-to-moderate signal on its own.
      const firstLine = res.output.split('\n').find((l) => l.trim())?.trim().slice(0, 160) ?? '';
      return [{
        source: 'mempalace',
        detail: `semantic memory has related context${firstLine ? `: ${firstLine}` : ''}`,
        strength: 'weak'
      }];
    }
  };
}

// ─── Classifier ──────────────────────────────────────────────────────────────

/** Turn evidence into a verdict. Conservative: only demote to a "covered" state
 *  on a STRONG signal or a corroborating pair; otherwise it's `new`. */
export function classify(evidence: CrossRefEvidence[]): CrossRefVerdict {
  if (evidence.length === 0) return 'new';
  const bySource = new Map<string, CrossRefEvidence[]>();
  for (const e of evidence) {
    const arr = bySource.get(e.source) ?? [];
    arr.push(e);
    bySource.set(e.source, arr);
  }
  const hasStrong = evidence.some((e) => e.strength === 'strong');
  // Jira is authoritative for "tracked"; code is authoritative for "done".
  if (bySource.has('jira')) {
    const jira = bySource.get('jira')!;
    if (jira.some((e) => /closed|done|resolved/i.test(e.detail))) return 'likely-done';
    return 'already-tracked';
  }
  if (bySource.get('codebase')?.some((e) => e.strength === 'strong')) return 'likely-done';
  // Multiple independent weak signals (e.g. code + memory) → in-progress/covered.
  if (bySource.size >= 2) return 'in-progress';
  if (hasStrong) return 'likely-done';
  return 'new';
}

// ─── Orchestrator ────────────────────────────────────────────────────────────

/** Cross-reference every candidate against all sources. Sources run in parallel
 *  per item; a source that throws is ignored (best-effort). */
export async function crossReference(
  items: Array<{ text: string; owner?: string; due?: string }>,
  sources: CrossRefSource[]
): Promise<CrossRefResult[]> {
  return Promise.all(
    items.map(async (item) => {
      const evidenceLists = await Promise.all(
        sources.map((s) => s.check(item).catch(() => [] as CrossRefEvidence[]))
      );
      const evidence = evidenceLists.flat();
      return { text: item.text, owner: item.owner, due: item.due, verdict: classify(evidence), evidence };
    })
  );
}
