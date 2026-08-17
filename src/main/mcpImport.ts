/**
 * MCP import (main process) — read the user's Cursor MCP config
 * (~/.cursor/mcp.json), present a REDACTED preview of the servers it declares, and
 * import the chosen ones into an office-owned "MCP library" (config.userMcpServers)
 * with any secret env/header values stored ENCRYPTED via the integrations secret
 * store. See src/shared/userMcp.ts for the posture; the short version:
 *
 *   - Preview shows executable, argv (secrets redacted), remote host, env/header KEY
 *     names — NEVER a secret value. `sh -c …` style commands are flagged.
 *   - Import persists metadata to config + secret VALUES to safeStorage under
 *     `umcp:<id>:<KEY>`. Imported servers are DISABLED + granted to NO agent.
 *   - We never read/parse anything but the mcpServers map, and cap the file size so
 *     a huge/hostile config can't OOM us.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readConfig, writeConfig } from './config';
import { setSecret, deleteSecret } from './integrations';
import {
  isShellCommand,
  looksSecretKey,
  looksSecretValue,
  userMcpSecretRef,
  USER_MCP_SLUG_RE,
  type UserMcpImportCandidate,
  type UserMcpServer,
  type UserMcpTier,
  type UserMcpTransport
} from '../shared/userMcp';

/** Hard cap on the mcp.json we'll read (defensive; a normal file is < 32 KB). */
const MAX_MCP_JSON_BYTES = 512 * 1024;

/** Default path to the user's Cursor MCP config. */
export function cursorMcpPath(): string {
  return join(homedir(), '.cursor', 'mcp.json');
}

/** A raw mcp.json server entry (Cursor/Claude shape). Loosely typed on purpose —
 *  we validate field-by-field. */
interface RawMcpEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  type?: unknown;       // 'stdio' | 'sse' | 'http' (Cursor remote transports)
  url?: unknown;
  headers?: unknown;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function asStringMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

/** Read + parse the mcpServers map from a Cursor mcp.json (size-capped, tolerant). */
function readCursorServers(path: string): { ok: true; servers: Record<string, RawMcpEntry> } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: false, error: 'no ~/.cursor/mcp.json found' };
  try {
    const st = statSync(path);
    if (st.size > MAX_MCP_JSON_BYTES) return { ok: false, error: 'mcp.json is unexpectedly large; refusing to parse' };
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers?: unknown };
    const map = parsed?.mcpServers;
    if (!map || typeof map !== 'object') return { ok: true, servers: {} };
    const out: Record<string, RawMcpEntry> = {};
    for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
      if (v && typeof v === 'object') out[k] = v as RawMcpEntry;
    }
    return { ok: true, servers: out };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'could not parse mcp.json' };
  }
}

/** Classify transport from a raw entry. */
function transportOf(e: RawMcpEntry): UserMcpTransport {
  const t = typeof e.type === 'string' ? e.type.toLowerCase() : '';
  if (t === 'sse') return 'sse';
  if (t === 'http' || t === 'streamable-http') return 'http';
  if (typeof e.url === 'string' && !e.command) return 'http';
  return 'stdio';
}

/** Host of a remote url (never the query string, which can carry a token). */
function hostOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try { return new URL(url).host; } catch { return undefined; }
}

/** Redact an argv: replace any value that looks like a secret with «REDACTED». */
function redactArgs(args: string[]): string[] {
  return args.map((a) => (looksSecretValue(a) ? '«REDACTED»' : a));
}

/** Tier for an imported entry: 'secret' if it has env/headers/remote-url, else 'write'. */
function tierOf(transport: UserMcpTransport, envKeys: string[], headerKeys: string[]): UserMcpTier {
  if (envKeys.length || headerKeys.length) return 'secret';
  if (transport !== 'stdio') return 'secret';
  return 'write';
}

/** Build the REDACTED preview list the picker shows before consent. */
export function listImportCandidates(path = cursorMcpPath()): { ok: true; candidates: UserMcpImportCandidate[] } | { ok: false; error: string } {
  const read = readCursorServers(path);
  if (!read.ok) return read;
  const existing = new Set((readConfig().userMcpServers ?? []).map((s) => s.id));
  const candidates: UserMcpImportCandidate[] = [];
  for (const [key, e] of Object.entries(read.servers)) {
    const transport = transportOf(e);
    const command = typeof e.command === 'string' ? e.command : undefined;
    const args = asStringArray(e.args);
    const env = asStringMap(e.env);
    const headers = asStringMap(e.headers);
    const envKeys = Object.keys(env);
    const headerKeys = Object.keys(headers);
    const warnShell = isShellCommand(command, args);
    const hasSecrets =
      envKeys.some((k) => looksSecretKey(k) || looksSecretValue(env[k])) ||
      headerKeys.length > 0 ||
      args.some(looksSecretValue) ||
      (typeof e.url === 'string' && looksSecretValue(e.url));
    candidates.push({
      key,
      transport,
      command,
      argsRedacted: args.length ? redactArgs(args) : undefined,
      host: hostOf(e.url),
      envKeys,
      headerKeys,
      hasSecrets,
      tier: tierOf(transport, envKeys, headerKeys),
      warnShell,
      alreadyImported: existing.has(slug(key))
    });
  }
  return { ok: true, candidates };
}

/** Normalize a source key to a valid library id. */
function slug(key: string): string {
  const base = key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return USER_MCP_SLUG_RE.test(base) ? base : `mcp-${(base || 'x').slice(0, 36)}`;
}

/** Import a set of servers (by their mcp.json keys) into the library. Persists
 *  metadata to config and any secret env/header VALUES to the encrypted store.
 *  Imported servers are DISABLED + granted to no agent (the caller/UI enables +
 *  grants per agent afterwards). Re-importing a key overwrites its metadata and
 *  refreshes its secrets. */
export function importServers(keys: string[], path = cursorMcpPath()): { ok: true; imported: UserMcpServer[] } | { ok: false; error: string } {
  const read = readCursorServers(path);
  if (!read.ok) return read;
  const now = Date.now();
  const wanted = new Set(keys);
  const lib = [...(readConfig().userMcpServers ?? [])];
  const imported: UserMcpServer[] = [];

  for (const [key, e] of Object.entries(read.servers)) {
    if (!wanted.has(key)) continue;
    const id = slug(key);
    const transport = transportOf(e);
    const command = typeof e.command === 'string' ? e.command : undefined;
    const args = asStringArray(e.args);
    const env = asStringMap(e.env);
    const headers = asStringMap(e.headers);
    const envKeys = Object.keys(env);
    const headerKeys = Object.keys(headers);
    const url = typeof e.url === 'string' ? e.url : undefined;

    // Persist secret VALUES encrypted (env + headers). Only non-empty values.
    for (const k of envKeys) { if (env[k]) setSecret(userMcpSecretRef(id, `env:${k}`), env[k]); }
    for (const k of headerKeys) { if (headers[k]) setSecret(userMcpSecretRef(id, `hdr:${k}`), headers[k]); }

    const prev = lib.find((s) => s.id === id);
    const rec: UserMcpServer = {
      id,
      label: prev?.label ?? key,
      source: 'cursor',
      transport,
      command,
      args: args.length ? args : undefined,
      url,
      envKeys: envKeys.length ? envKeys : undefined,
      headerKeys: headerKeys.length ? headerKeys : undefined,
      tier: tierOf(transport, envKeys, headerKeys),
      warnShell: isShellCommand(command, args) || undefined,
      // Preserve prior consent/grants on re-import; default to disabled + ungranted.
      enabled: prev?.enabled ?? false,
      grantedAgentIds: prev?.grantedAgentIds ?? [],
      grantedRoles: prev?.grantedRoles ?? [],
      createdAt: prev?.createdAt ?? now,
      updatedAt: now
    };
    const idx = lib.findIndex((s) => s.id === id);
    if (idx >= 0) lib[idx] = rec; else lib.push(rec);
    imported.push(rec);
  }

  writeConfig({ userMcpServers: lib });
  return { ok: true, imported };
}

/** List the imported library (metadata only; no secret values). */
export function listUserMcpServers(): UserMcpServer[] {
  return readConfig().userMcpServers ?? [];
}

/** Update mutable fields of one imported server (enable/grants/label). Ignores any
 *  attempt to change command/args/url/secrets via this path (those come from a
 *  re-import). Validates grant lists are string arrays. */
export function updateUserMcpServer(
  id: string,
  patch: Partial<Pick<UserMcpServer, 'enabled' | 'label' | 'grantedAgentIds' | 'grantedRoles'>>
): { ok: boolean; error?: string } {
  const lib = [...(readConfig().userMcpServers ?? [])];
  const idx = lib.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, error: 'unknown server' };
  const cur = lib[idx];
  lib[idx] = {
    ...cur,
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    label: typeof patch.label === 'string' && patch.label.trim() ? patch.label.trim().slice(0, 60) : cur.label,
    grantedAgentIds: Array.isArray(patch.grantedAgentIds) ? patch.grantedAgentIds.filter((x) => typeof x === 'string') : cur.grantedAgentIds,
    grantedRoles: Array.isArray(patch.grantedRoles) ? patch.grantedRoles.filter((x) => typeof x === 'string') : cur.grantedRoles,
    updatedAt: Date.now()
  };
  writeConfig({ userMcpServers: lib });
  return { ok: true };
}

/** Remove an imported server AND its stored secrets. */
export function removeUserMcpServer(id: string): { ok: boolean } {
  const lib = readConfig().userMcpServers ?? [];
  const rec = lib.find((s) => s.id === id);
  if (rec) {
    for (const k of rec.envKeys ?? []) deleteSecret(userMcpSecretRef(id, `env:${k}`));
    for (const k of rec.headerKeys ?? []) deleteSecret(userMcpSecretRef(id, `hdr:${k}`));
  }
  writeConfig({ userMcpServers: lib.filter((s) => s.id !== id) });
  return { ok: true };
}
