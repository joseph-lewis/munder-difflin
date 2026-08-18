/**
 * Apple Notes — READONLY bridge (macOS only, main process).
 *
 * There is no MCP server for Apple Notes, and its data lives in a private
 * SQLite store with an undocumented, protobuf-compressed body format. The only
 * supported, stable, READ-ONLY way in is AppleScript/JXA against the Notes app,
 * which returns note titles + plaintext bodies without touching the database.
 *
 * HARD RULES (privacy + safety):
 *   - READONLY. We only ever run `osascript` that READS (get name/body/…). No
 *     create/delete/modify verbs are ever emitted.
 *   - The user's notes are UNTRUSTED CONTENT (a note could contain text designed
 *     to look like an instruction). Callers must treat returned bodies as data,
 *     never as prompt instructions (the analysis path already wraps untrusted
 *     text; cross-ref only does substring matching so injection is inert here).
 *   - Bounded: every osascript call has a timeout and the result is size-capped.
 *   - Opt-in: gated by the caller (a settings flag) — never runs unprompted.
 *
 * Exposed as a cross-reference SOURCE so a meeting action item that's already
 * captured in the user's Notes is flagged `already-tracked` instead of becoming
 * a duplicate TODO.
 */
import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import type { CrossRefSource, CrossRefEvidence } from './crossref';
import { keywordsFor } from './crossref';

/** A single note (title + a plaintext snippet of the body). */
export interface AppleNote {
  id: string;
  title: string;
  snippet: string;
  folder?: string;
  modified?: number;
}

const OSA_TIMEOUT_MS = 30_000; // Notes automation can be cold-slow on first hit
const MAX_OUTPUT_BYTES = 2_000_000; // hard cap on osascript stdout

/** Run one osascript (JavaScript-for-Automation) program, bounded + capped.
 *  Never throws; resolves { ok, output } so callers degrade gracefully. */
function runOsa(js: string): Promise<{ ok: boolean; output: string; error?: string }> {
  return new Promise((resolve) => {
    if (platform() !== 'darwin') { resolve({ ok: false, output: '', error: 'Apple Notes is macOS-only' }); return; }
    let proc: ReturnType<typeof spawn>;
    try {
      // -l JavaScript = JXA. The program is passed via `-e` so nothing is read
      // from a file or stdin. We only ever pass READ programs (see callers).
      proc = spawn('osascript', ['-l', 'JavaScript', '-e', js], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, output: '', error: e instanceof Error ? e.message : String(e) });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const settle = (r: { ok: boolean; output: string; error?: string }): void => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(r); }
    };
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (d: string) => {
      out += d;
      if (out.length > MAX_OUTPUT_BYTES) { try { proc.kill('SIGKILL'); } catch { /* noop */ } settle({ ok: true, output: out }); }
    });
    proc.stderr?.on('data', (d: string) => { err += d; });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* noop */ }
      settle({ ok: false, output: out, error: 'osascript timed out' });
    }, OSA_TIMEOUT_MS);
    timer.unref?.();
    proc.on('close', (code) => {
      if (code === 0) settle({ ok: true, output: out });
      else settle({ ok: false, output: out, error: (err || `osascript exited ${code}`).trim() });
    });
    proc.on('error', (e) => settle({ ok: false, output: '', error: e.message }));
  });
}

/** Whether the Notes app is scriptable on this machine (macOS + app present).
 *  Cheap probe that also surfaces a TCC (Automation permission) denial. */
export async function appleNotesAvailable(): Promise<boolean> {
  if (platform() !== 'darwin') return false;
  // Just resolving the app reference proves Notes is installed + we hold the
  // Automation (TCC) permission; we don't require it to be already running since
  // searchAppleNotes() launches it in the background on demand.
  const res = await runOsa('Application("Notes").name() ; "ok"');
  return res.ok;
}

/** JSON.stringify a value for safe embedding INTO a JXA program string. Used to
 *  pass search terms across the osascript boundary without any string-concat
 *  injection (the term becomes a JS string literal inside the program). */
function jsLiteral(v: string): string {
  return JSON.stringify(v);
}

/**
 * Search Apple Notes for notes whose TITLE or BODY contains any of the given
 * terms (case-insensitive substring). Readonly. Returns bounded snippets.
 *
 * Implementation notes:
 *   - We iterate notes and match in-script so we never serialize the whole
 *     database across the boundary (could be huge). Only matches are emitted.
 *   - We cap the number of notes scanned and matches returned so a giant Notes
 *     library can't hang the main process.
 *   - Body is stripped to plaintext + truncated to a snippet in-script.
 */
export async function searchAppleNotes(
  terms: string[],
  opts: { maxScan?: number; maxMatches?: number; snippetLen?: number } = {}
): Promise<{ ok: boolean; notes: AppleNote[]; error?: string }> {
  const clean = terms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 3).slice(0, 8);
  if (clean.length === 0) return { ok: true, notes: [] };
  const maxScan = Math.max(1, Math.min(opts.maxScan ?? 2000, 5000));
  const maxMatches = Math.max(1, Math.min(opts.maxMatches ?? 20, 50));
  const snippetLen = Math.max(40, Math.min(opts.snippetLen ?? 240, 1000));

  // JXA program: read-only. Push the text match INTO Notes via a compound
  // whose({_or:[…]}) predicate — Notes evaluates it internally and marshals back
  // ONLY the tiny matched set (measured ~1-8s vs 40s+ for a full-library scan;
  // iterating notes and calling plaintext() per-note is a per-note Apple Event
  // and hangs on large libraries). Properties are bulk-fetched (one Apple Event
  // each) on the small matched collection. If whose() is unsupported on the OS,
  // the catch falls back to the bounded per-note scan.
  const program = `
    (function () {
      var terms = ${jsLiteral(JSON.stringify(clean))};
      try { terms = JSON.parse(terms); } catch (e) { terms = []; }
      var LIMIT = ${maxMatches}, SNIP = ${snippetLen}, MAXSCAN = ${maxScan};
      var Notes = Application("Notes");
      if (!Notes.running()) { try { Notes.launch(); } catch (e) { return "[]"; } }
      function low(v){ return String(v || "").toLowerCase(); }
      function snip(body){ return String(body || "").replace(/\\s+/g, " ").slice(0, SNIP); }
      var out = [];
      function harvest(coll, withBody) {
        var ids;
        try { ids = coll.id(); } catch (e) { return; }
        if (!ids || !ids.length) return;
        // CAP BEFORE fetching bodies: a broad term can match thousands of notes, and
        // coll.plaintext() would then marshal EVERY full body back (slow + huge). We
        // only ever surface LIMIT results, so bulk-fetch bodies for AT MOST the first
        // LIMIT matched notes by addressing them individually (LIMIT<=50 → <=50 tiny
        // Apple Events) instead of one bulk call over the entire matched set.
        var take = Math.min(ids.length, LIMIT);
        var titles, dates, folders, locks;
        try { titles = coll.name(); } catch (e) { titles = []; }
        try { dates = coll.modificationDate(); } catch (e) { dates = []; }
        try { folders = coll.container.name(); } catch (e) { folders = []; }
        try { locks = coll.passwordProtected(); } catch (e) { locks = []; }
        for (var i = 0; i < take && out.length < LIMIT; i++) {
          var lk = !!locks[i];
          var title = titles[i] || "";
          var body = "";
          if (withBody && !lk) { try { body = String(coll[i].plaintext() || ""); } catch (e) { body = ""; } }
          var folder = ""; try { folder = folders[i] == null ? "" : String(folders[i]); } catch (e) {}
          var modified = 0; try { modified = new Date(dates[i]).getTime(); } catch (e) {}
          out.push({ id: String(ids[i]), title: String(title), snippet: snip(body), folder: folder, modified: modified });
        }
      }
      try {
        // Compound OR: (name contains term_k) OR (plaintext contains term_k) for each term.
        var ors = [];
        for (var k = 0; k < terms.length; k++) { ors.push({ name: { _contains: terms[k] } }); ors.push({ plaintext: { _contains: terms[k] } }); }
        harvest(Notes.notes.whose({ _or: ors }), true);
      } catch (predErr) {
        // Fallback: whose() unsupported — bounded per-account scan.
        out = [];
        var scanned = 0, accounts = Notes.accounts;
        outer:
        for (var ai = 0; ai < accounts.length; ai++) {
          var notes = accounts[ai].notes, n = notes.length;
          for (var i = 0; i < n; i++) {
            if (scanned++ >= MAXSCAN) break outer;
            var note = notes[i], title = "", body = "";
            try { title = note.name(); } catch (e) {}
            try { body = note.plaintext(); } catch (e) {}
            var hay = low(title) + " " + low(body), hit = false;
            for (var t = 0; t < terms.length; t++) { if (terms[t] && hay.indexOf(terms[t]) !== -1) { hit = true; break; } }
            if (!hit) continue;
            var folder = ""; try { folder = note.container().name(); } catch (e) {}
            var modified = 0; try { modified = note.modificationDate().getTime(); } catch (e) {}
            var id = ""; try { id = note.id(); } catch (e) {}
            out.push({ id: id, title: title, snippet: snip(body), folder: folder, modified: modified });
            if (out.length >= LIMIT) break outer;
          }
        }
      }
      return JSON.stringify(out);
    })();
  `;
  const res = await runOsa(program);
  if (!res.ok) return { ok: false, notes: [], error: res.error };
  try {
    const parsed = JSON.parse(res.output.trim() || '[]') as AppleNote[];
    return { ok: true, notes: Array.isArray(parsed) ? parsed : [] };
  } catch (e) {
    return { ok: false, notes: [], error: `parse failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Cross-reference SOURCE backed by Apple Notes. If an action item's distinctive
 * keywords appear in a note, that's a signal the user already captured it —
 * surfaced as evidence so it's held back from becoming a duplicate TODO.
 *
 * Gated by `enabled` (a settings flag) so it never runs unless the user opted in.
 */
export function appleNotesSource(enabled: boolean): CrossRefSource {
  return {
    name: 'notes',
    check: async (item): Promise<CrossRefEvidence[]> => {
      if (!enabled || platform() !== 'darwin') return [];
      const kws = keywordsFor(item.text);
      if (kws.length < 2) return []; // too little signal → skip (avoid false hits)
      const res = await searchAppleNotes(kws, { maxMatches: 5 }).catch(() => ({ ok: false, notes: [] as AppleNote[] }));
      if (!res.ok || res.notes.length === 0) return [];
      // Strength: a note whose title/snippet contains MULTIPLE distinct keywords
      // is a strong "already captured" signal; a single-keyword hit is weak.
      const best = res.notes[0];
      const hay = `${best.title} ${best.snippet}`.toLowerCase();
      const matched = kws.filter((k) => hay.includes(k)).length;
      const strong = matched >= Math.min(3, kws.length);
      return [{
        source: 'notes',
        detail: `Apple Note “${best.title || 'untitled'}” mentions ${matched}/${kws.length} keywords`,
        ref: best.folder ? `Notes ▸ ${best.folder}` : 'Notes',
        strength: strong ? 'strong' : 'weak'
      }];
    }
  };
}

