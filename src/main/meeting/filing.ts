/**
 * Filing + purge for the meeting recorder — the main process is the SOLE
 * side-effect writer (Codex's requirement). Agents produce structured proposals;
 * this module renders the canonical dossier, writes it to the user's Obsidian
 * vault, upserts todos, and only then — after every required sink returns a
 * verified receipt — is A/V eligible for a fail-closed purge.
 *
 * Nothing here trusts a timer or an agent's word: every write is read back and
 * checksummed before it counts as a receipt.
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, lstatSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { MeetingManifest, SinkReceipt, ManifestFile } from './types';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Render the curated meeting dossier markdown from the transcript + proposals.
 *  Follows the user's Obsidian project-doc / AI-Capture conventions (frontmatter
 *  + tags) so it's searchable in future sessions. */
export function renderDossier(input: {
  manifest: MeetingManifest;
  date: string; // YYYY-MM-DD
  summary?: string;
  actionItems?: Array<{ text: string; owner?: string; due?: string; verdict?: string; evidence?: string }>;
  decisions?: string[];
  risks?: string[];
  followUps?: string[];
  notes?: string;
  transcriptRef: string; // relative path to transcript.md
  attendees?: string[];
}): string {
  const { manifest, date, summary, actionItems, decisions, risks, followUps, notes, transcriptRef, attendees } = input;
  const lines: string[] = [];
  lines.push('---');
  lines.push('tags: [meeting, ai-capture, munder-difflin]');
  lines.push(`date: ${date}`);
  lines.push(`meeting_id: ${manifest.id}`);
  lines.push('---');
  lines.push(`# ${manifest.title || 'Meeting'} — ${date}`);
  lines.push('');
  if (attendees && attendees.length) {
    lines.push(`**Attendees:** ${attendees.join(', ')}`);
    lines.push('');
  }
  lines.push('## Summary');
  lines.push(summary?.trim() || '_No summary produced._');
  lines.push('');
  lines.push('## Action Items');
  const fresh = (actionItems ?? []).filter((a) => !a.verdict || a.verdict === 'new');
  const covered = (actionItems ?? []).filter((a) => a.verdict && a.verdict !== 'new');
  if (fresh.length) {
    for (const a of fresh) {
      const owner = a.owner ? ` _(@${a.owner})_` : '';
      const due = a.due ? ` _(due ${a.due})_` : '';
      lines.push(`- [ ] ${a.text}${owner}${due}`);
    }
  } else {
    lines.push('_None captured._');
  }
  lines.push('');
  if (covered.length) {
    lines.push('## Already Covered (not added as TODOs)');
    for (const a of covered) {
      const why = a.evidence ? ` — ${a.evidence}` : '';
      lines.push(`- ~~${a.text}~~ _[${a.verdict}]_${why}`);
    }
    lines.push('');
  }
  lines.push('## Decisions');
  if (decisions && decisions.length) {
    for (const d of decisions) lines.push(`- ${d}`);
  } else {
    lines.push('_None captured._');
  }
  lines.push('');
  if (risks && risks.length) {
    lines.push('## Risks & Blockers');
    for (const r of risks) lines.push(`- ${r}`);
    lines.push('');
  }
  if (followUps && followUps.length) {
    lines.push('## Follow-ups');
    for (const f of followUps) lines.push(`- ${f}`);
    lines.push('');
  }
  if (notes && notes.trim()) {
    lines.push('## Notes');
    lines.push(notes.trim());
    lines.push('');
  }
  lines.push('## Transcript');
  lines.push(`See [[${transcriptRef}]] (retained; A/V purged after filing).`);
  lines.push('');
  return lines.join('\n');
}

/**
 * Write the dossier into the meeting dir AND (if configured) the Obsidian vault,
 * reading each back to verify. When filing to an external vault we also COPY the
 * transcript next to the note under a unique name, so the note's [[link]]
 * resolves inside the vault (Obsidian can't link to a file outside it, and a
 * bare "transcript.md" collides across meetings).
 *
 * `renderNote(transcriptLinkTarget)` is called once per destination so each note
 * embeds a link that resolves in THAT destination.
 */
export function fileDossier(input: {
  meetingDir: string;
  /** Renders the dossier given the transcript link target (a vault-relative
   *  note name for Obsidian, or the basename for the local copy). */
  renderNote: (transcriptLinkTarget: string) => string;
  transcriptPath?: string; // absolute path to transcript.md in the meeting dir
  obsidianVaultPath?: string;
  obsidianFolder: string;
  date: string;
  meetingId: string;
  title: string;
}): { receipts: SinkReceipt[]; noteFiles: ManifestFile[] } {
  const receipts: SinkReceipt[] = [];
  const noteFiles: ManifestFile[] = [];
  const idShort = input.meetingId.slice(0, 8);
  const baseName = `${input.date}-${slug(input.title || 'meeting')}-${idShort}`;

  // 1) Local dossier (always) — the durable source of truth in the meeting dir.
  //    Its transcript link is the local basename (they sit side by side).
  const localMd = input.renderNote('transcript.md');
  const localWanted = sha256(localMd);
  const localPath = join(input.meetingDir, 'dossier.md');
  try {
    writeFileSync(localPath, localMd, 'utf8');
    const back = readFileSync(localPath, 'utf8');
    const ok = sha256(back) === localWanted;
    receipts.push({ sink: 'local-dossier', ok, ref: localPath, sha256: localWanted, at: Date.now(), error: ok ? undefined : 'read-back mismatch' });
    if (ok) noteFiles.push({ path: localPath, bytes: Buffer.byteLength(back), sha256: localWanted, purgeable: false, kind: 'note' });
  } catch (e) {
    receipts.push({ sink: 'local-dossier', ok: false, ref: localPath, at: Date.now(), error: e instanceof Error ? e.message : String(e) });
  }

  // 2) Obsidian vault (if configured) — copy the transcript into the vault under
  //    a unique name, render a note whose link targets that name, write + verify.
  if (input.obsidianVaultPath && input.obsidianVaultPath.trim()) {
    const folder = join(input.obsidianVaultPath, input.obsidianFolder);
    const transcriptVaultName = `${baseName}-transcript.md`;
    let transcriptLink = 'transcript.md';
    try {
      mkdirSync(folder, { recursive: true });
      // Copy the transcript beside the note so the [[link]] resolves in-vault.
      if (input.transcriptPath && existsSync(input.transcriptPath)) {
        copyFileSync(input.transcriptPath, join(folder, transcriptVaultName));
        transcriptLink = transcriptVaultName.replace(/\.md$/, ''); // wikilink form
      }
      const vaultMd = input.renderNote(transcriptLink);
      const vaultWanted = sha256(vaultMd);
      const notePath = join(folder, `${baseName}.md`);
      writeFileSync(notePath, vaultMd, 'utf8');
      const back = readFileSync(notePath, 'utf8');
      const ok = sha256(back) === vaultWanted;
      receipts.push({ sink: 'obsidian', ok, ref: notePath, sha256: vaultWanted, at: Date.now(), error: ok ? undefined : 'read-back mismatch' });
    } catch (e) {
      receipts.push({ sink: 'obsidian', ok: false, ref: join(folder, `${baseName}.md`), at: Date.now(), error: e instanceof Error ? e.message : String(e) });
    }
  }

  return { receipts, noteFiles };
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'meeting';
}

/**
 * FAIL-CLOSED PURGE. Deletes ONLY explicit manifest files marked purgeable that
 * live under the meeting's own directory. Rejects symlinks, path traversal, and
 * anything outside the meeting dir. Idempotent: already-gone files are fine.
 *
 * Preconditions the CALLER must have checked (this function re-checks the ones
 * it can): state is PURGE_ELIGIBLE, every required sink has an ok receipt, and
 * the transcript is retained (purgeable:false). We additionally verify no
 * purgeable file's path escapes the meeting dir before unlinking anything.
 */
export function purgeAv(input: {
  meetingDir: string;
  files: ManifestFile[];
}): { ok: boolean; deleted: string[]; skipped: string[]; error?: string } {
  const meetingDirAbs = resolve(input.meetingDir) + sep;
  const deleted: string[] = [];
  const skipped: string[] = [];

  // Pre-flight: the transcript must be present and NOT in the purge set.
  const purgeable = input.files.filter((f) => f.purgeable);
  const retained = input.files.filter((f) => !f.purgeable);
  const transcript = retained.find((f) => f.kind === 'transcript');
  if (!transcript) {
    return { ok: false, deleted, skipped, error: 'refusing to purge: no retained transcript in manifest' };
  }
  // REVALIDATE the transcript on disk RIGHT NOW (defends against a grace-window
  // where the file was deleted/truncated/corrupted after it was recorded). Only
  // once we've confirmed the retained backup is intact do we delete any source.
  try {
    const st = existsSync(transcript.path) ? lstatSync(transcript.path) : null;
    if (!st || !st.isFile() || st.size <= 0) {
      return { ok: false, deleted, skipped, error: 'refusing to purge: retained transcript missing or empty on disk' };
    }
    if (transcript.sha256) {
      const actual = createHash('sha256').update(readFileSync(transcript.path)).digest('hex');
      if (actual !== transcript.sha256) {
        return { ok: false, deleted, skipped, error: 'refusing to purge: retained transcript checksum mismatch (corrupted?)' };
      }
    }
  } catch (e) {
    return { ok: false, deleted, skipped, error: `refusing to purge: transcript revalidation failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  for (const f of purgeable) {
    const abs = resolve(f.path);
    // 1) Must live strictly under the meeting dir.
    if (!(abs + '').startsWith(meetingDirAbs)) {
      skipped.push(`${f.path} (outside meeting dir)`);
      continue;
    }
    // 2) Never follow symlinks.
    try {
      if (existsSync(abs)) {
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          skipped.push(`${f.path} (symlink)`);
          continue;
        }
        if (!st.isFile()) {
          skipped.push(`${f.path} (not a regular file)`);
          continue;
        }
      } else {
        // Already gone — idempotent success.
        deleted.push(f.path);
        continue;
      }
    } catch (e) {
      skipped.push(`${f.path} (stat failed: ${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    // 3) Delete the single file (never recursive, never a glob).
    try {
      rmSync(abs, { force: true, recursive: false });
      deleted.push(f.path);
    } catch (e) {
      skipped.push(`${f.path} (unlink failed: ${e instanceof Error ? e.message : String(e)})`);
    }
  }

  const ok = skipped.length === 0;
  return { ok, deleted, skipped, error: ok ? undefined : `${skipped.length} file(s) skipped` };
}
