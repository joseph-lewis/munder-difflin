'use strict';

/**
 * md-mail broker — the consent-gated, read-only mailbox-search path that lets
 * office agents reference the user's Gmail/Outlook on demand. Under test:
 *   - loopback + capability-token enforcement (401 on missing/bad token);
 *   - dynamic per-op authorization (isAuthorizedMailSession false → 403), which is
 *     how a revoked consent toggle / archived agent loses access immediately;
 *   - `accounts` lists ONLY the consented (exposeToWorkers + healthy) mailboxes;
 *   - `search` validates the query, filters by provider, tolerates a per-account
 *     error, and never fails the whole call for one bad account;
 *   - method / op guards (405 non-POST, 404 unknown op);
 *   - the broker NEVER receives or returns a token (searchAccount is the only place
 *     a token would be used, and it is injected via deps, not the wire).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');

const { MailBroker } = loadTs('src/main/mailBroker.ts');

/** Build a broker over controllable deps. `state` lets a test flip consent/auth
 *  and inspect audits mid-flight. */
async function brokerWith(t, opts = {}) {
  const audits = [];
  const state = {
    authorized: opts.authorized !== false,
    accounts: opts.accounts ?? [],
    // accountId -> (query,max) => {ok,hits,error}
    search: opts.search ?? (() => ({ ok: true, hits: [] }))
  };
  const broker = new MailBroker({
    isAuthorizedMailSession: () => state.authorized,
    listConsentedAccounts: () => state.accounts,
    searchAccount: async (accountId, provider, query, max) => state.search(accountId, provider, query, max),
    audit: (e) => audits.push(e)
  });
  const r = await broker.start(0);
  assert.equal(r.ok, true);
  t.after(() => broker.stop());
  return { broker, audits, state };
}

function callOp(broker, token, op, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const u = new URL(broker.url() + '/v1/' + op);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': data.length, ...(token ? { 'x-md-broker-token': token } : {}) }
    }, (res) => {
      let out = ''; res.on('data', (c) => out += c);
      res.on('end', () => { let j; try { j = JSON.parse(out); } catch { j = { raw: out }; } resolve({ status: res.statusCode, json: j }); });
    });
    req.on('error', () => resolve({ status: 0, json: {} }));
    req.end(data);
  });
}

function acct(over = {}) {
  return { accountId: 'google-joe', provider: 'google', label: 'joe@gmail.com', status: 'connected', ...over };
}

// ─── auth / transport ────────────────────────────────────────────────────────

test('mail: missing/invalid token is refused (401)', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  assert.equal((await callOp(broker, null, 'accounts', {})).status, 401);
  assert.equal((await callOp(broker, 'bogus', 'accounts', {})).status, 401);
});

test('mail: a de-consented / archived session is forbidden (403) even with a valid token', async (t) => {
  const { broker, state } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  // token is valid, but consent was revoked (or the agent archived) between grant and use
  state.authorized = false;
  const r = await callOp(broker, token, 'accounts', {});
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'forbidden');
});

test('mail: non-POST is 405, unknown op is 404', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  // GET
  const got = await new Promise((resolve) => {
    const u = new URL(broker.url() + '/v1/accounts');
    http.get({ hostname: u.hostname, port: u.port, path: u.pathname, headers: { 'x-md-broker-token': token } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(got, 405);
  assert.equal((await callOp(broker, token, 'frobnicate', {})).status, 404);
});

// ─── accounts ────────────────────────────────────────────────────────────────

test('mail: accounts lists exactly the consented mailboxes (token-free)', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct(), acct({ accountId: 'ms-joe', provider: 'microsoft', label: 'joe@corp' })] });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'accounts', {});
  assert.equal(r.status, 200);
  assert.equal(r.json.accounts.length, 2);
  assert.deepEqual(r.json.accounts.map((a) => a.accountId).sort(), ['google-joe', 'ms-joe']);
  // no token/secret leaks into the account DTO
  for (const a of r.json.accounts) {
    assert.equal('token' in a, false);
    assert.equal('accessToken' in a, false);
  }
});

// ─── search ──────────────────────────────────────────────────────────────────

test('mail: search requires a non-empty query (400)', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'any', query: '   ' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'bad_query');
});

test('mail: search rejects an unknown provider (400)', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'aol', query: 'invoice' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'bad_provider');
});

test('mail: search with no matching consented account for the provider is 404', async (t) => {
  // Only a Google account is shared, but the agent asks for outlook.
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'outlook', query: 'invoice' });
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'no_account');
});

test('mail: search returns hits for the right provider and passes query+max through', async (t) => {
  const seen = [];
  const { broker } = await brokerWith(t, {
    accounts: [acct(), acct({ accountId: 'ms-joe', provider: 'microsoft', label: 'joe@corp' })],
    search: (accountId, provider, query, max) => {
      seen.push({ accountId, provider, query, max });
      return { ok: true, hits: [{ id: '1', subject: `${provider} hit`, from: 'x@y', snippet: 's' }] };
    }
  });
  const token = broker.grant('sess-1', 'kevin-1');
  // provider=gmail should hit ONLY the google account
  const r = await callOp(broker, token, 'search', { provider: 'gmail', query: 'acme invoice', maxResults: 3 });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 1);
  assert.equal(r.json.results[0].provider, 'google');
  assert.equal(r.json.results[0].hits.length, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].accountId, 'google-joe');
  assert.equal(seen[0].query, 'acme invoice');
  assert.equal(seen[0].max, 3);
});

test('mail: provider "any" searches every consented mailbox; one broken account does not fail the call', async (t) => {
  const { broker } = await brokerWith(t, {
    accounts: [acct(), acct({ accountId: 'ms-joe', provider: 'microsoft', label: 'joe@corp' })],
    search: (accountId, provider) => provider === 'microsoft'
      ? { ok: false, hits: [], error: 'needs relink' }
      : { ok: true, hits: [{ id: '1', subject: 'gmail hit', from: 'x@y', snippet: 's' }] }
  });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'any', query: 'invoice' });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 2);
  const g = r.json.results.find((x) => x.provider === 'google');
  const m = r.json.results.find((x) => x.provider === 'microsoft');
  assert.equal(g.hits.length, 1);
  assert.equal(m.hits.length, 0);
  assert.equal(m.error, 'needs relink');
});

test('mail: search can target a specific accountId', async (t) => {
  const hit = [];
  const { broker } = await brokerWith(t, {
    accounts: [acct(), acct({ accountId: 'ms-joe', provider: 'microsoft', label: 'joe@corp' })],
    search: (accountId) => { hit.push(accountId); return { ok: true, hits: [] }; }
  });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'any', query: 'invoice', accountId: 'ms-joe' });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 1);
  assert.deepEqual(hit, ['ms-joe']);
});

test('mail: audit events are content-free (no query text or subjects/snippets)', async (t) => {
  const { broker, audits } = await brokerWith(t, {
    accounts: [acct()],
    search: () => ({ ok: true, hits: [{ id: '1', subject: 'SECRET SUBJECT', from: 'a@b', snippet: 'SECRET SNIPPET' }] })
  });
  const token = broker.grant('sess-1', 'kevin-1');
  await callOp(broker, token, 'search', { provider: 'gmail', query: 'TOP SECRET QUERY' });
  const blob = JSON.stringify(audits);
  assert.equal(blob.includes('TOP SECRET QUERY'), false, 'query text is not audited');
  assert.equal(blob.includes('SECRET SUBJECT'), false, 'subjects are not audited');
  assert.equal(blob.includes('SECRET SNIPPET'), false, 'snippets are not audited');
  const ev = audits.find((e) => e.op === 'search');
  assert.ok(ev, 'a search audit event exists');
  assert.equal(ev.hitCount, 1, 'only a count is recorded');
});

test('mail: concurrency slot is held until the async search completes (MAX_CONCURRENT enforced)', async (t) => {
  let inflight = 0;
  let maxSeen = 0;
  const { broker } = await brokerWith(t, {
    accounts: [acct()],
    search: async () => {
      inflight++; maxSeen = Math.max(maxSeen, inflight);
      await new Promise((r) => setTimeout(r, 60)); // slow provider call
      inflight--;
      return { ok: true, hits: [] };
    }
  });
  const token = broker.grant('sess-1', 'kevin-1');
  // Fire 4 concurrent searches on the SAME token. MAX_CONCURRENT_PER_AGENT is 2, so
  // at most 2 should ever be in the provider call at once; the rest get 429.
  const results = await Promise.all([1, 2, 3, 4].map(() => callOp(broker, token, 'search', { provider: 'gmail', query: 'x y z' })));
  const ok = results.filter((r) => r.status === 200).length;
  const busy = results.filter((r) => r.status === 429).length;
  assert.ok(maxSeen <= 2, `no more than 2 concurrent provider calls (saw ${maxSeen})`);
  assert.ok(busy >= 1, 'at least one concurrent call is rejected 429 (slot held across await)');
  assert.equal(ok + busy, 4);
});

test('mail: consent revoked DURING the search drops the hits (no mid-revocation disclosure)', async (t) => {
  const { broker, state } = await brokerWith(t, {
    accounts: [acct()],
    // While the provider call is "in flight", the human toggles off sharing.
    search: async () => {
      state.accounts = []; // consent revoked mid-search
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, hits: [{ id: '1', subject: 'leaked?', from: 'x@y', snippet: 's' }] };
    }
  });
  const token = broker.grant('sess-1', 'kevin-1');
  const r = await callOp(broker, token, 'search', { provider: 'gmail', query: 'a b c' });
  assert.equal(r.status, 200);
  assert.equal(r.json.results.length, 1);
  assert.equal(r.json.results[0].hits.length, 0, 'hits are dropped because consent was revoked mid-search');
  assert.equal(r.json.results[0].error, 'access revoked during search');
});

test('mail: a revoked token stops working immediately', async (t) => {
  const { broker } = await brokerWith(t, { accounts: [acct()] });
  const token = broker.grant('sess-1', 'kevin-1');
  assert.equal((await callOp(broker, token, 'accounts', {})).status, 200);
  broker.revoke('sess-1');
  assert.equal((await callOp(broker, token, 'accounts', {})).status, 401);
});
