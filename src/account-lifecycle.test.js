// Account export and deletion (devicebasedauth.org spec/conventions.md, B11 J8).
import { beforeEach, expect, it } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { namespace } from '../test-utils/storage.js';
import { rpc } from './utils/rpc.js';
import { signToken, digest } from './auth/crypto.js';
let env;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
async function api(path, { method = 'GET', body, auth = 'LocalDev alice', headers = {} } = {}) {
  const response = await worker.fetch(new Request(`http://localhost:8788${path}`, { method, headers: { ...(auth ? { Authorization: auth } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  return { response, data: await response.json() };
}
async function key() {
  const id = crypto.randomUUID(); const token = await signToken('crk_', { account: 'alice', id }, env.TOKEN_SIGNING_KEY);
  await account('create-key', { id, hash: await digest(token), request_hash: id, name: 'lifecycle test', scopes: ['read'], daily_spend_microdollars: null, expires_at: Date.now() + 3600000 });
  return `ApiKey ${token}`;
}
const spendAll = async () => {
  const { balance_microdollars: amount } = await account('account');
  await account('reserve', { id: 'spend-down', kind: 'change', amount }); await account('settle', { id: 'spend-down', actual: amount });
};
beforeEach(async () => {
  env = { ENVIRONMENT: 'local', APP_ORIGIN: 'http://localhost:8788', TOKEN_SIGNING_KEY: 'lifecycle-test', SECRET_ENCRYPTION_KEY: 'a'.repeat(64) }; env.ACCOUNTS = namespace(AccountDO, env);
  await account('init', { account: 'alice' }); await account('deposit', { id: 'fund', amount: 100000 });
  expect((await api('/api/variables/greeting', { method: 'PUT', body: { value: 'hello' } })).response.status).toBe(200);
});

it('exports the account\'s own definitions, keys, ledger and audit, never secret values or key hashes', async () => {
  const auth = await key();
  const { response, data } = await api('/api/account/export');
  expect(response.status).toBe(200);
  expect(data).toMatchObject({ format: 'cronly-account-export/1', account: { id: 'alice' }, cost_microdollars: 0, dba_link: { linked: false } });
  expect(data.config.variables.greeting).toBeTruthy();
  expect(data.keys).toHaveLength(1);
  expect(data.keys[0]).not.toHaveProperty('hash');
  expect(data.ledger.items.length).toBeGreaterThan(0);
  expect(data.audit.items.length).toBeGreaterThan(0);
  // Account sessions only: an API key cannot export.
  expect((await api('/api/account/export', { auth })).response.status).toBe(403);
});

it('deletes only an idle, empty account after confirmation, then refuses its sign-ins and keys', async () => {
  const auth = await key();
  expect((await api('/api/account', { method: 'DELETE', body: {} })).data.code).toBe('confirmation_required');
  const funded = await api('/api/account', { method: 'DELETE', body: { confirm: 'delete' } });
  expect(funded.response.status).toBe(409);
  expect(funded.data.code).toBe('balance_remaining');
  expect((await api('/api/account?dry_run=1', { method: 'DELETE', body: { confirm: 'delete' } })).data.cost_microdollars).toBe(0);
  expect((await account('config')).variables.greeting).toBeTruthy();
  // Agent browsers never delete accounts.
  expect((await api('/api/account', { method: 'DELETE', body: { confirm: 'delete' }, headers: { 'Signature-Agent': '"https://agent.example"' } })).data.code).toBe('agent_not_allowed');

  await spendAll();
  const closed = await api('/api/account', { method: 'DELETE', body: { confirm: 'delete' } });
  expect(closed.response.status, JSON.stringify(closed.data)).toBe(200);
  expect(closed.data).toMatchObject({ closed: true, definitions_deleted: 1, keys_revoked: 1, cost_microdollars: 0 });
  expect(closed.data).not.toHaveProperty('previous_dba_account');
  expect((await account('config')).variables).toEqual({});
  expect((await api('/api/account')).data.code).toBe('account_closed');
  expect((await api('/api/account', { auth })).response.status).toBe(401);
  // Financial records stay.
  expect((await account('list', { prefix: 'ledger:' })).items.length).toBeGreaterThan(0);
});

it('waits for running work to settle', async () => {
  await spendAll(); await account('deposit', { id: 'again', amount: 50 });
  await account('reserve', { id: 'running', kind: 'run', amount: 50 });
  expect((await api('/api/account', { method: 'DELETE', body: { confirm: 'delete' } })).data.code).toBe('runs_in_progress');
});
