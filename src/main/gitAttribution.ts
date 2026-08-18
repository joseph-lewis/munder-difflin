// gitAttribution.ts — broker-injected attribution for one-account agent posts.
//
// All agents share the USER's single GitHub account, so every PR body / comment /
// review the broker posts on their behalf MUST carry a broker-generated signature
// identifying the agent, its org role, and its project — so the thread reads as a
// real org and hierarchy/context is legible. The identity comes ENTIRELY from the
// broker's trusted context (keyed by capability token), never from agent input,
// so one agent can't impersonate another.
//
// Honest limit (Codex): no Markdown technique makes the VISIBLE banner
// unforgeable — an agent can always write prose that looks like another identity.
// So integrity rests on (a) stripping reserved markers + banner-shaped lines from
// the agent body, (b) a main-process AUDIT record (event id → agent/op/repo/PR/
// SHA/URL), and (c) an optional hidden content-bound HMAC marker verified later.
// This module handles (a) and the banner; the broker owns (b)/(c).

/** Reserved HTML comment markers the agent body may never contain (they delimit
 *  broker-authored regions + the HMAC marker). NO `g` flag — a global regex is
 *  stateful (`lastIndex` persists between `.test()` calls) and can be tricked
 *  into skipping a marker on a later, shorter body (finding #7). We also match
 *  any HTML comment mentioning the broker prefix defensively. */
const RESERVED_MARKERS = [/<!--[\s\S]*?md-broker[\s\S]*?-->/i, /<!--[\s\S]*?md-broker/i];

/** Map an orgRole to a fixed, human label. */
export function roleLabel(orgRole?: string): string {
  switch (orgRole) {
    case 'orchestrator': return 'Orchestrator';
    case 'manager': return 'Manager';
    case 'worker': return 'Worker';
    default: return 'Agent';
  }
}

/** Normalize a trusted label: NFKC, strip control/bidi chars, cap length. */
export function normLabel(s: string, max = 60): string {
  let out = (s || '').normalize('NFKC');
  // Remove C0/C1 controls and bidi/zero-width formatting.
  out = out.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
  out = out.trim();
  if (out.length > max) out = out.slice(0, max);
  return out;
}

export interface Attribution {
  agentId: string;
  agentName?: string;
  orgRole?: string;
  projectName?: string;
}

/** The trusted signature line, e.g. "— Dwight (Manager · BusMinder)". */
export function signatureLine(a: Attribution): string {
  const name = normLabel(a.agentName || a.agentId, 60);
  const role = roleLabel(a.orgRole);
  const proj = a.projectName ? ` · ${normLabel(a.projectName, 40)}` : '';
  return `— ${name} (${role}${proj})`;
}

/** Grammar for a banner-shaped line the agent must NOT be allowed to forge:
 *  an em-dash / hyphen signature "— Name (Role · Project)". We strip a leading
 *  Markdown blockquote/emphasis prefix first so "> **— Michael (God)**" can't
 *  slip through (finding #7 visual bypass). */
const BANNER_LINE = /^\s*[—-]\s*.+\(.+\)\s*$/;
const MD_DECOR_PREFIX = /^[\s>*_`~#-]*/; // blockquote/emphasis/heading decoration
function stripMdDecor(s: string): string {
  // Remove leading blockquote '>' + emphasis markers, then trailing emphasis.
  let out = s.replace(MD_DECOR_PREFIX, '');
  out = out.replace(/[\s*_`~]*$/, '');
  return out.trim();
}

/** Chatops/merge command grammars that a bot in the repo might act on. This is
 *  DEFENSE IN DEPTH only (findings #6): arbitrary markdown can't be fully
 *  sanitized against every bot grammar — the real mitigation is not posting with
 *  merge-capable identity. We reject the common ones. */
// IMPORTANT: only reject COMMAND-shaped lines (slash/at/bang sigil, or a known
// bot grammar), NOT plain English like "lgtm" or "this approves the change" —
// those are legitimate reviewer prose and false positives would be worse than
// the (defense-in-depth) protection here.
const CHATOPS_PATTERNS: RegExp[] = [
  /^\s*\/(auto[-\s]?merge|merge|approve|lgtm|queue|rebase|squash)\b/i, // /merge, /lgtm …
  /^\s*!(merge|approve|lgtm)\b/i,                                       // !merge …
  /^\s*r\+\s*$/i,                                                        // bors / homu "r+"
  /\bbors\b[\s,:]*(r\+|merge|approve|retry)/i,                           // "bors r+"
  /@mergify(io)?\b[\s\S]{0,40}\b(merge|queue|approve|rebase)/i,          // "@mergifyio merge"
  /@dependabot\b[\s\S]{0,40}\bmerge\b/i,                                 // "@dependabot merge"
  /^\s*\/(approve|lgtm)\s*$/i,                                           // prow /approve /lgtm
  /^\s*(rebase|squash)\s+and\s+merge\s*$/i                               // exact UI action line
];

/** Validate + clean an agent-supplied body. Returns cleaned text or an error.
 *  - rejects reserved broker markers (hard error — likely a spoof attempt)
 *  - strips bidi/zero-width + NUL controls
 *  - rejects lines that look like the attribution banner (anti-impersonation)
 *  - rejects merge/chatops command lines (defense in depth vs indirect merge)
 *  - enforces a size cap
 */
export function cleanAgentBody(
  body: string,
  opts: { maxBytes?: number } = {}
): { ok: true; text: string } | { ok: false; error: string } {
  const maxBytes = opts.maxBytes ?? 60 * 1024;
  if (typeof body !== 'string') return { ok: false, error: 'body must be a string' };
  if (Buffer.byteLength(body, 'utf8') > maxBytes) return { ok: false, error: 'body too large' };

  for (const re of RESERVED_MARKERS) {
    if (re.test(body)) return { ok: false, error: 'body contains a reserved broker marker' };
  }

  // Strip dangerous invisible controls (keep normal whitespace + newlines).
  let text = body.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    const bare = stripMdDecor(trimmed);
    if (BANNER_LINE.test(trimmed) || BANNER_LINE.test(bare)) {
      return { ok: false, error: 'body line looks like an attribution banner — remove it (the broker signs your posts)' };
    }
    for (const re of CHATOPS_PATTERNS) {
      if (re.test(trimmed) || re.test(bare)) {
        return { ok: false, error: 'body contains a merge/chatops command — only the human merges' };
      }
    }
  }
  text = text.trim();
  return { ok: true, text };
}

/** Compose the final post body: broker banner + cleaned agent text. `kind`
 *  tweaks the header ('comment' | 'pr' | 'review'); `reviewDecision` annotates a
 *  review as advisory. `eventId` ties the post to the audit record. */
export function composeBody(opts: {
  attribution: Attribution;
  cleanedText: string;
  kind: 'comment' | 'pr' | 'review';
  eventId: string;
  reviewDecision?: 'approve' | 'request-changes' | 'comment';
}): string {
  const sig = signatureLine(opts.attribution);
  const lines: string[] = [];
  lines.push('> [!NOTE]');
  lines.push(`> **${sig}**`);
  if (opts.kind === 'review' && opts.reviewDecision && opts.reviewDecision !== 'comment') {
    const verdict = opts.reviewDecision === 'approve' ? 'looks-good (advisory)' : 'requests-changes (advisory)';
    lines.push(`> Assessment: **${verdict}** — this is an agent assessment, NOT merge authorization. Only the human merges.`);
  } else if (opts.kind === 'review') {
    lines.push('> Agent review — advisory only. Only the human merges.');
  }
  lines.push('> Posted via the Munder Difflin git broker.');
  lines.push('');
  lines.push(opts.cleanedText);
  lines.push('');
  lines.push(`<!-- md-broker:event=${opts.eventId} agent=${opts.attribution.agentId} -->`);
  return lines.join('\n');
}
