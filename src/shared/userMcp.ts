/**
 * User-imported MCP servers — shared schema (dependency-free, importable by both
 * main and renderer, like mcpCatalog.ts / integrations.ts).
 *
 * These are MCP servers the user IMPORTS from their own Cursor config
 * (~/.cursor/mcp.json) into an office-owned "MCP library". They are DISTINCT from
 * the built-in MCP_CATALOG:
 *   - catalog servers are curated + shipped with the app;
 *   - user servers are arbitrary commands the user already trusts in Cursor.
 *
 * SECURITY POSTURE (matches Codex plan review office-ux-4411):
 *   - Every imported server is UNTRUSTED executable code. Imported DISABLED and
 *     granted to NO agent by default. The user opts each one in per agent/role.
 *   - Secret-looking env values are NEVER stored in this record — only the KEY
 *     names are kept here; the values go to the same encrypted safeStorage store
 *     the integrations use (secretRef handle `umcp:<id>:<ENV_KEY>`).
 *   - A `warnShell` flag marks servers whose command is a shell interpreter
 *     (sh/bash/zsh/pwsh -c …) so the import UI can warn before consent.
 *   - We never build a shell string ourselves; command+args are passed as an argv
 *     array to the child at spawn (main-process only).
 *
 * Same-UID ceiling still applies (see docs/GIT_BROKER_GATE.md): a server the user
 * imports runs as the same OS user as the office and can read their files/creds.
 * The library is opt-in + per-agent precisely to keep that surface small.
 */

/** MCP transport. Cursor supports stdio (command+args) and remote (sse/http url). */
export type UserMcpTransport = 'stdio' | 'sse' | 'http';

/** Consent tier for an imported server. Anything carrying a secret/env or a remote
 *  URL is at least 'secret'; a bare local command is 'write' (can still touch the
 *  filesystem/network). We never classify an imported server 'safe-readonly'. */
export type UserMcpTier = 'write' | 'secret';

/** An imported MCP server record (metadata only — never secret VALUES). */
export interface UserMcpServer {
  /** Stable slug id (namespaced `munder-user-<id>` when written into a session). */
  id: string;
  /** Human label (defaults to the source key from mcp.json). */
  label: string;
  /** Where it was imported from, for provenance in the UI. */
  source: 'cursor';
  transport: UserMcpTransport;
  /** stdio only — the executable + argv (argv passed as an array, never a shell string). */
  command?: string;
  args?: string[];
  /** sse/http only — the remote endpoint (https or explicit loopback). */
  url?: string;
  /** Env KEY names the server expects. VALUES live in the encrypted secret store
   *  under `umcp:<id>:<KEY>` — never here. */
  envKeys?: string[];
  /** Header KEY names for a remote transport (values in the secret store). */
  headerKeys?: string[];
  tier: UserMcpTier;
  /** True when `command` is a shell interpreter invoked with -c (sh/bash/zsh/pwsh).
   *  The import UI warns; still importable if the user insists. */
  warnShell?: boolean;
  /** Consent gate: is this library entry active at all? (Default false on import.) */
  enabled: boolean;
  /** Agent ids explicitly granted this server. Empty = no agent gets it. */
  grantedAgentIds?: string[];
  /** Org roles granted this server (orchestrator/manager/worker). Empty = none. */
  grantedRoles?: string[];
  createdAt: number;
  updatedAt: number;
}

/** A PREVIEW of an importable server (what the picker shows BEFORE the user
 *  consents). Secret env/header/url values are redacted to key names + host only. */
export interface UserMcpImportCandidate {
  /** The source key from mcp.json (the proposed id/label). */
  key: string;
  transport: UserMcpTransport;
  command?: string;
  /** argv WITHOUT any value that looked like a secret (redacted to «REDACTED»). */
  argsRedacted?: string[];
  /** Remote host only (never the full URL with a token in the query). */
  host?: string;
  /** Env KEY names only (never values). */
  envKeys: string[];
  /** Header KEY names only (never values). */
  headerKeys: string[];
  /** Whether any secret-looking material was detected (env/args/url/header). */
  hasSecrets: boolean;
  tier: UserMcpTier;
  /** True if command is a shell interpreter with -c (sh -c "…"). */
  warnShell: boolean;
  /** True if this key already exists in the library (re-import overwrites metadata). */
  alreadyImported: boolean;
}

/** Slug rule for a user MCP id: lowercase, 2–40, a–z0–9-, no edge hyphen. */
export const USER_MCP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** The secret-store handle for one env/header value of an imported server. */
export function userMcpSecretRef(id: string, key: string): string {
  return `umcp:${id}:${key}`;
}

/** Heuristic: does this env/arg/header KEY or VALUE look like a secret? Used only to
 *  decide redaction + tier — never to gate storage (all values are stored encrypted). */
export function looksSecretKey(key: string): boolean {
  return /(?:key|token|secret|password|passwd|pwd|auth|credential|api|bearer|access|private|session|cookie)/i.test(key);
}

/** Heuristic: a VALUE that itself looks like a live secret (long opaque string, or a
 *  URL carrying a token query). Conservative — false positives just over-redact. */
export function looksSecretValue(v: string): boolean {
  if (!v) return false;
  if (/[?&](?:access_token|token|key|api_key|apikey|secret|password)=/i.test(v)) return true;
  // Long high-entropy-ish opaque token (avoid flagging normal words/paths).
  return /^[A-Za-z0-9_\-.]{24,}$/.test(v) && !v.includes('/') && !v.includes(' ');
}

/** Is a command a shell interpreter that will run an arbitrary -c string? */
export function isShellCommand(command: string | undefined, args: string[] | undefined): boolean {
  if (!command) return false;
  const base = command.split(/[\\/]/).pop() || command;
  const shells = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd'];
  if (!shells.includes(base.toLowerCase())) return false;
  return (args ?? []).some((a) => a === '-c' || a === '/c' || a === '-Command');
}
