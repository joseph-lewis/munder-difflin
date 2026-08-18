/**
 * Multi-angle memory FILING for a meeting (main process).
 *
 * The dossier + transcript are already written to disk and (optionally) the
 * Obsidian vault by filing.ts. This module files the SAME meeting from the OTHER
 * angles so future lookups hit it however they're phrased:
 *
 *   - mempalace : mine the meeting dir into a `meetings` wing (semantic recall)
 *   - hive      : write the meeting's action items into the hive task ledger so
 *                 the office can pick them up and assign them
 *   - todos     : (covered by hive tasks here; a separate TODO store can be added)
 *
 * Each returns a SinkReceipt so the manager's required-sink gate can decide
 * whether the raw A/V may be purged. All best-effort: a sink that isn't required
 * and fails just records a non-ok receipt without blocking.
 *
 * Dependencies are injected (no direct import of the app's managers) so this
 * stays testable and decoupled.
 */
import type { SinkReceipt, MeetingManifest } from './types';

export interface MemoryFilingDeps {
  /** Mine a directory into a wing (MemPalace). */
  mineDir: (dir: string, wing: string) => Promise<{ ok: boolean; error?: string }>;
  /** Append tasks to the hive ledger. Returns ids written. */
  addHiveTasks?: (tasks: Array<{ title: string; owner?: string; due?: string; source: string }>) => { ok: boolean; ids?: string[]; error?: string };
  /** Wing to file meeting memory under. Default 'munder-difflin'. */
  wing?: string;
}

export interface MemoryFilingInput {
  manifest: MeetingManifest;
  meetingDir: string;
  actionItems?: Array<{ text: string; owner?: string; due?: string; verdict?: string }>;
}

/**
 * File the meeting from the memory + task angles. Returns the receipts to append
 * to the manifest. Never throws — every sink is guarded.
 */
export async function fileMemoryAngles(
  deps: MemoryFilingDeps,
  input: MemoryFilingInput
): Promise<SinkReceipt[]> {
  const receipts: SinkReceipt[] = [];
  const wing = deps.wing || 'munder-difflin';

  // ── MemPalace: mine the meeting directory (dossier + transcript) ──
  try {
    const res = await deps.mineDir(input.meetingDir, wing);
    receipts.push({
      sink: 'mempalace',
      ok: res.ok,
      ref: `wing:${wing}`,
      at: Date.now(),
      error: res.ok ? undefined : res.error
    });
  } catch (e) {
    receipts.push({ sink: 'mempalace', ok: false, ref: `wing:${wing}`, at: Date.now(), error: e instanceof Error ? e.message : String(e) });
  }

  // ── Hive task ledger: write real (cross-referenced-`new`) action items ──
  // The manager passes only items that survived cross-reference as clean TODOs;
  // annotated "already covered" items keep their bracketed note and are skipped
  // here so the office isn't handed duplicate work.
  if (deps.addHiveTasks) {
    // Only items the cross-referencer classified `new` (or unclassified) become
    // real office TODOs — never the ones already done / tracked / in progress.
    const fresh = (input.actionItems ?? []).filter((a) => a.text && (!a.verdict || a.verdict === 'new'));
    if (fresh.length > 0) {
      try {
        const r = deps.addHiveTasks(fresh.map((a) => ({ title: a.text, owner: a.owner, due: a.due, source: `meeting:${input.manifest.id}` })));
        receipts.push({
          sink: 'hive',
          ok: r.ok,
          ref: r.ids && r.ids.length ? `tasks:${r.ids.length}` : 'tasks:0',
          at: Date.now(),
          error: r.ok ? undefined : r.error
        });
        // Mirror as the 'todos' sink too (hive tasks ARE the office TODOs).
        receipts.push({ sink: 'todos', ok: r.ok, ref: r.ids && r.ids.length ? `tasks:${r.ids.length}` : 'tasks:0', at: Date.now(), error: r.ok ? undefined : r.error });
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        receipts.push({ sink: 'hive', ok: false, ref: 'tasks:0', at: Date.now(), error: err });
        receipts.push({ sink: 'todos', ok: false, ref: 'tasks:0', at: Date.now(), error: err });
      }
    } else {
      // No fresh tasks is a successful no-op (don't block the purge gate).
      receipts.push({ sink: 'hive', ok: true, ref: 'tasks:0', at: Date.now() });
      receipts.push({ sink: 'todos', ok: true, ref: 'tasks:0', at: Date.now() });
    }
  }

  return receipts;
}
