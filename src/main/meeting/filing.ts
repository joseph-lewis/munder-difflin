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
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync } from 'node:fs';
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
  actionItems?: Array<{ text: string; owner?: string }>;
  decisions?: string[];
  notes?: string;
  transcriptRef: string; // relative path to transcript.md
  attendees?: string[];
}): string {
  const { manifest, date, summary, actionItems, decisions, notes, transcriptRef, attendees } = input;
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
  if (actionItems && actionItems.length) {
    for (const a of actionItems) {
      const owner = a.owner ? ` _(@${a.owner})_` : '';
      lines.push(`- [ ] ${a.text}${owner}`);
    }
  } else {
    lines.push('_None captured._');
  }
  lines.push('');
  lines.push('## Decisions');
  if (decisions && decisions.length) {
    for (const d of decisions) lines.push(`- ${d}`);
  } else {
    lines.push('_None captured._');
  }
  lines.push('');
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

/** Write the dossier into the meeting dir AND (if configured) the Obsidian
 *  vault, reading each back to verify. Returns receipts for each sink. */
export function fileDossier(input: {
  meetingDir: string;
  dossierMarkdown: string;
  obsidianVaultPath?: string;
  obsidianFolder: string;
  date: string;
  meetingId: string;
  title: string;
}): { receipts: SinkReceipt[]; noteFiles: ManifestFile[] } {
  const receipts: SinkReceipt[] = [];
  const noteFiles: ManifestFile[] = [];
  const wanted = sha256(input.dossierMarkdown);

  // 1) Local dossier (always) — the durable source of truth in the meeting dir.
  const localPath = join(input.meetingDir, 'dossier.md');
  try {
    writeFileSync(localPath, input.dossierMarkdown, 'utf8');
    const back = readFileSync(localPath, 'utf8');
    const ok = sha256(back) === wanted;
    receipts.push({ sink: 'local-dossier', ok, ref: localPath, sha256: wanted, at: Date.now(), error: ok ? undefined : 'read-back mismatch' });
    if (ok) noteFiles.push({ path: localPath, bytes: Buffer.byteLength(back), sha256: wanted, purgeable: false, kind: 'note' });
  } catch (e) {
    receipts.push({ sink: 'local-dossier', ok: false, ref: localPath, at: Date.now(), error: e instanceof Error ? e.message : String(e) });
  }

  // 2) Obsidian vault (if a vault path is configured) — main-process direct
  //    write, read back + checksum. This is the authoritative filing path; agent
  //    MCP writes (if any) are enrichment, never the deletion receipt.
  if (input.obsidianVaultPath && input.obsidianVaultPath.trim()) {
    const safeName = `${input.date}-${slug(input.title || 'meeting')}-${input.meetingId.slice(0, 8)}.md`;
    const folder = join(input.obsidianVaultPath, input.obsidianFolder);
    const notePath = join(folder, safeName);
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(notePath, input.dossierMarkdown, 'utf8');
      const back = readFileSync(notePath, 'utf8');
      const ok = sha256(back) === wanted;
      receipts.push({ sink: 'obsidian', ok, ref: notePath, sha256: wanted, at: Date.now(), error: ok ? undefined : 'read-back mismatch' });
    } catch (e) {
      receipts.push({ sink: 'obsidian', ok: false, ref: notePath, at: Date.now(), error: e instanceof Error ? e.message : String(e) });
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
  const hasTranscript = retained.some((f) => f.kind === 'transcript');
  if (!hasTranscript) {
    return { ok: false, deleted, skipped, error: 'refusing to purge: no retained transcript in manifest' };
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
