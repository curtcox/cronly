import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import worker from '../index.js';
import { authenticate } from './middleware.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { price } from '../utils/pricing.js';
import { USER_SCOPES } from './scopes.js';

// devicebasedauth.org connector tokens on /mcp (cronly B4; DBA STATUS B17 VX6/AN2,
// spec/credential.md §6d): an AI client's bearer token, accepted on /mcp only.
const ORIGIN = 'https://cronly.org';
const READ = price('read', {}, { dba: true });
const METADATA = `${ORIGIN}/.well-known/oauth-protected-resource/mcp`;
let env; let dba;
beforeEach(async () => {
  dba = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  env = { ENVIRONMENT: 'production', APP_ORIGIN: ORIGIN, DBA_ISSUER: dba.issuer };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env);
  await rpc(env.ACCOUNTS, 'alice', 'init', { account: 'alice' });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await rpc(env.ACCOUNTS, 'alice', 'dba-link-set', { dba_account: 'dba_alice', subject: 'dba_alice', issuer: dba.issuer });
  await rpc(env.ACCOUNTS, 'alice', 'deposit', { id: 'deposit-1', amount: 1000000 });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const grants = (...scopes) => [{ actions: scopes.map(scope => `cronly:${scope}`) }];
const connector = (scopes, extra = {}) => dba.connectorToken({ acct: 'dba_alice', grants: grants(...scopes), ...extra });
async function send(authorization, method, path, body) {
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { ...(authorization ? { Authorization: authorization } : {}), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: response.status, headers: response.headers, body: await response.json() };
}
const tool = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const toolResult = result => JSON.parse(result.body.result.content[0].text);

it('accepts a connector token on /mcp with the scopes its grant names, and nothing more', async () => {
  const { token, payload } = await connector(['read', 'session']);
  const auth = await authenticate(new Request(`${ORIGIN}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }), env);
  // cronly:session never makes a connector a web session.
  expect(auth).toEqual({ account: 'alice', key_id: payload.cid, scopes: ['read'], session: false, dba: { account: 'dba_alice', device_id: null, credential_id: payload.cid, kind: 'connector', client_id: payload.client_id, online_scopes: [] } });

  const listed = await send(`Bearer ${token}`, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(listed.status).toBe(200);
  const balance = await send(`Bearer ${token}`, 'POST', '/mcp', tool('balance'));
  expect(balance.body.result.isError).toBe(false);
  expect(toolResult(balance)).toMatchObject({ id: 'alice', cost_microdollars: READ });
  const run = await send(`Bearer ${token}`, 'POST', '/mcp', tool('run_job', { name: 'nightly' }));
  expect(run.body.result.isError).toBe(true);
  expect(toolResult(run)).toMatchObject({ code: 'insufficient_scope' });

  // Its row carries the cap and status entry, never a device.
  const [row] = (await rpc(env.ACCOUNTS, 'alice', 'dba-link-status')).credentials;
  expect(row).toMatchObject({ id: payload.cid, kind: 'connector', client_id: payload.client_id, device_id: null, device_name: 'Claude (connector)', expires_at: payload.exp * 1000 });
});

it('enforces the grant\'s monthly spend cap on MCP tool calls', async () => {
  const { token } = await dba.connectorToken({ acct: 'dba_alice', grants: [{ actions: ['cronly:read'], limits: { spend_usd_per_month: 0.00005 } }] });
  expect(toolResult(await send(`Bearer ${token}`, 'POST', '/mcp', tool('balance')))).toMatchObject({ cost_microdollars: READ });
  expect(toolResult(await send(`Bearer ${token}`, 'POST', '/mcp', tool('balance')))).toMatchObject({ code: 'key_budget_month' });
});

it('refuses a connector token off /mcp, for an unlinked account, once revoked, or for another audience', async () => {
  vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
  const { token, payload } = await connector(['read', 'run', 'change']);
  for (const [method, path] of [['GET', '/api/account'], ['GET', '/api/keys'], ['POST', '/api/payments/checkout'], ['GET', '/api/dba/summary']]) {
    expect(await send(`Bearer ${token}`, method, path), path).toMatchObject({ status: 403, body: { code: 'connector_token_mcp_only' } });
  }
  // A public route that authenticates its caller refuses it too.
  expect(await send(`Bearer ${token}`, 'GET', '/api/quote?op=run&job=nightly')).toMatchObject({ status: 403, body: { code: 'connector_token_mcp_only' } });

  const stranger = await dba.connectorToken({ acct: 'dba_stranger', grants: grants('read') });
  expect(await send(`Bearer ${stranger.token}`, 'POST', '/mcp', tool('balance'))).toMatchObject({ status: 403, body: { code: 'account_not_linked', dba_account: 'dba_stranger' } });

  const elsewhere = await dba.connectorToken({ acct: 'dba_alice', aud: ['hashbin.org'], grants: [{ actions: ['hashbin:balance:read'] }] });
  const wrong = await send(`Bearer ${elsewhere.token}`, 'POST', '/mcp', tool('balance'));
  expect(wrong).toMatchObject({ status: 401, body: { code: 'wrong_audience' } });
  expect(wrong.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${METADATA}", error="invalid_token"`);

  // Revocation reaches cronly when the cached status list refreshes (or at once by webhook).
  expect((await send(`Bearer ${token}`, 'POST', '/mcp', tool('balance'))).status).toBe(200);
  dba.revoke(payload);
  vi.setSystemTime(Date.now() + 61000);
  expect(await send(`Bearer ${token}`, 'POST', '/mcp', tool('balance'))).toMatchObject({ status: 401, body: { code: 'revoked' } });
});

it('publishes RFC 9728 metadata naming devicebasedauth.org and points unauthenticated MCP clients at it', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual({ resource: `${ORIGIN}/mcp`, authorization_servers: [dba.issuer], scopes_supported: USER_SCOPES, bearer_methods_supported: ['header'], resource_name: 'cronly MCP server', resource_documentation: `${ORIGIN}/docs/agents.html` });
  }
  const anonymous = await send(null, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
  expect(anonymous).toMatchObject({ status: 401, body: { code: 'auth_required' } });
  expect(anonymous.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${METADATA}"`);
  // Only /mcp's refusals carry it.
  expect((await send(null, 'GET', '/api/account')).headers.get('WWW-Authenticate')).toBeNull();
});

it('keeps API keys working on /mcp', async () => {
  env.ENVIRONMENT = 'local'; env.TOKEN_SIGNING_KEY = 'test';
  const created = await worker.fetch(new Request(`${ORIGIN}/api/keys`, { method: 'POST', headers: { Authorization: 'LocalDev alice' }, body: JSON.stringify({ scopes: ['read'] }) }), env);
  const { token } = await created.json();
  const balance = await send(`ApiKey ${token}`, 'POST', '/mcp', tool('balance'));
  expect(balance.status).toBe(200);
  expect(toolResult(balance)).toMatchObject({ id: 'alice' });
});
