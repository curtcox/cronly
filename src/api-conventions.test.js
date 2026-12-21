import { beforeEach, expect, it } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { namespace } from '../test-utils/storage.js';
import { rpc } from './rpc/rpc.js';
import { signToken, digest } from './utils/crypto.js';
import { price } from './utils/pricing.js';
import { topupUrl } from './services/tally-client.js';
let env;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
async function api(path, { method = 'GET', body, auth = 'LocalDev alice', id } = {}) {
  const response = await worker.fetch(new Request(`http://localhost:8788${path}`, { method, headers: { ...(auth ? { Authorization: auth } : {}), ...(id ? { 'Idempotency-Key': id } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  const data = await response.json();
  expect(response.headers.get('X-Cost-Microdollars')).toBe(String(data.cost_microdollars ?? 0));
  expect(response.headers.get('X-Balance-Microdollars')).toBe(Number.isSafeInteger(data.balance_microdollars) ? String(data.balance_microdollars) : null);
  return { response, data };
}
async function key(scopes) {
  const id = crypto.randomUUID(); const token = await signToken('crk_', { account: 'alice', id }, env.TOKEN_SIGNING_KEY);
  await account('create-key', { id, hash: await digest(token), request_hash: id, name: 'convention test', scopes, daily_spend_microdollars: null, expires_at: Date.now() + 3600000 });
  return `ApiKey ${token}`;
}
beforeEach(async () => {
  env = { ENVIRONMENT: 'local', APP_ORIGIN: 'http://localhost:8788', TOKEN_SIGNING_KEY: 'convention-test' }; env.ACCOUNTS = namespace(AccountDO, env);
  await account('init', { account: 'alice' }); await account('deposit', { id: 'fund', amount: 10000 });
});
it('mirrors paid/free JSON and refusal money without leaking a balance to unauthenticated callers', async () => {
  expect((await api('/api/account')).data.cost_microdollars).toBe(0);
  const auth = await key(['read']); const before = (await account('account')).balance_microdollars;
  expect((await api('/api/account', { auth })).data).toMatchObject({ cost_microdollars: price('read'), balance_microdollars: before - price('read') });
  const denied = await api('/api/account', { auth: null }); expect(denied.response.status).toBe(401); expect(denied.data.balance_microdollars).toBeUndefined();
});
it('adds price/operation/sufficiency to free previews without altering the wallet or a held amount', async () => {
  const before = await account('account');
  await account('reserve', { id: 'existing-hold', kind: 'run', amount: before.balance_microdollars - 50 });
  const preview = await api('/api/variables/new?dry_run=1', { method: 'PUT', body: { value: 'draft' } });
  expect(preview.data).toMatchObject({ quote_microdollars: price('change'), price_microdollars: price('change'), operation: 'definitions', sufficient: false, cost_microdollars: 0 });
  expect(await account('account')).toMatchObject({ balance_microdollars: before.balance_microdollars, held_microdollars: before.balance_microdollars - 50 });
  expect((await account('config')).variables).toEqual({});
  const quote = await api('/api/quote?op=read', { auth: null }); expect(quote.data).toMatchObject({ operation: 'read', price_microdollars: price('read') });
});
it('distinguishes required price from the funding shortfall and links to tally to add money', async () => {
  await account('reserve', { id: 'existing-hold', kind: 'run', amount: 9975 });
  const refused = await api('/api/variables/new', { method: 'PUT', body: { value: 'draft' } });
  expect(refused.response.status).toBe(402);
  const tally = 'https://tally.devicebasedauth.org/?service=cronly';
  expect(refused.data).toMatchObject({ required_microdollars: price('change'), needed_microdollars: price('change') - 25, topup_url: tally, deposit_url: tally, cost_microdollars: 0 });
  for (const TALLY_ORIGIN of ['invalid', 'https://private:password@example.test']) expect(topupUrl({ TALLY_ORIGIN })).toMatch(/^https:\/\/tally\.devicebasedauth\.org\//);
  expect(topupUrl({ TALLY_ORIGIN: 'http://localhost:8790' })).toBe('http://localhost:8790/?service=cronly');
});
it('keeps headers consistent with a replayed receipt after later mutations', async () => {
  const options = { method: 'PUT', body: { value: 'first' }, id: 'same-write' };
  const first = await api('/api/variables/one', options);
  await api('/api/variables/two', { method: 'PUT', body: { value: 'later' }, id: 'later-write' });
  const replay = await api('/api/variables/one', options);
  expect(replay.data).toEqual(first.data); expect(replay.response.headers.get('X-Balance-Microdollars')).toBe(first.response.headers.get('X-Balance-Microdollars'));
});
it.each(['account:read', 'read'])('MCP balance accepts %s without scanning jobs and reports nested billing headers', async scope => {
  const auth = await key([scope]); const before = (await account('account')).balance_microdollars;
  const store = env.ACCOUNTS.objects.get('alice').storage; const list = store.list.bind(store);
  store.list = async options => { if (options.prefix?.startsWith('def:')) throw new Error('Summary must not scan definitions'); return list(options); };
  const response = await worker.fetch(new Request('http://localhost:8788/mcp', { method: 'POST', headers: { Authorization: auth }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'balance', arguments: {} } }) }), env);
  expect(response.status).toBe(200); const message = await response.json(); expect(message.result.isError).toBe(false);
  const value = JSON.parse(message.result.content[0].text);
  expect(value).toMatchObject({ id: 'alice', cost_microdollars: price('read'), balance_microdollars: before - price('read') });
  expect(value).not.toHaveProperty('job_runtime'); expect(value).not.toHaveProperty('jobs');
  expect(response.headers.get('X-Cost-Microdollars')).toBe(String(price('read')));
  expect(response.headers.get('X-Balance-Microdollars')).toBe(String(value.balance_microdollars));
  if (scope === 'account:read') expect((await api('/api/config', { auth })).response.status).toBe(403);
});

it('checks MCP authentication before returning its unmetered transport response', async () => {
  const url = `${env.APP_ORIGIN}/mcp`;
  const denied = await worker.fetch(new Request(url), env);
  expect(denied.status).toBe(401);
  expect(denied.headers.get('WWW-Authenticate')).toContain(`${env.APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
  const auth = await key(['read']);
  const { balance_microdollars } = await account('account');
  const response = await worker.fetch(new Request(url, { headers: { Authorization: auth } }), env);
  expect(response.status).toBe(405);
  expect(response.headers.get('Allow')).toBe('POST');
  expect(response.headers.get('X-Cost-Microdollars')).toBe('0');
  expect(await response.text()).toBe('');
  expect((await account('account')).balance_microdollars).toBe(balance_microdollars);
});

it('quotes paid reads without returning content, balance or charging, including runs and account-only scopes', async () => {
  const auth = await key(['account:read']); const before = await account('account');
  const preview = await api('/api/dba/summary?dry_run=1', { auth });
  expect(preview.data).toMatchObject({ dry_run: true, operation: 'dba-summary', price_microdollars: price('read'), sufficient: true, cost_microdollars: 0 });
  expect(preview.data).not.toHaveProperty('balance_microdollars'); expect(preview.data).not.toHaveProperty('spent_month_microdollars');
  expect(await account('account')).toMatchObject({ balance_microdollars: before.balance_microdollars, held_microdollars: before.held_microdollars });
  const reader = await key(['read']);
  const runs = await api('/api/runs?dry_run=1', { auth: reader }); expect(runs.data.price_microdollars).toBe(price('read')); expect(runs.data).not.toHaveProperty('items');
  const session = await api('/api/config?dry_run=1'); expect(session.data.price_microdollars).toBe(0); expect(session.data).not.toHaveProperty('config');
});
it('answers the J8 dry run over MCP with the ?dry_run=1 quote and runs nothing (DBA B17 VX8)', async () => {
  const auth = await key(['prose']); const before = await account('account');
  const call = async (name, args) => {
    const req = new Request('http://localhost:8788/mcp', {
      method: 'POST',
      headers: { Authorization: auth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args, _meta: { 'org.devicebasedauth/dry_run': true } }
      })
    });
    return (await (await worker.fetch(req, env)).json()).result;
  };
  const quoted = await call('prose_to_cron', { text: 'Weekdays at nine' });
  expect(quoted.isError).toBe(false);
  expect(quoted.structuredContent).toEqual({ dry_run: true, operation: expect.any(String), price_microdollars: expect.any(Number), balance_microdollars: expect.any(Number), sufficient: expect.any(Boolean) });
  expect(quoted.structuredContent.price_microdollars).toBeGreaterThan(0);
  expect((await account('account')).balance_microdollars).toBe(before.balance_microdollars);
  const refused = await call('explain_cron', { cron: '0 9 * * 1-5' });
  expect(refused.isError).toBe(true); expect(JSON.parse(refused.content[0].text).code).toBe('dry_run_unsupported');
});
