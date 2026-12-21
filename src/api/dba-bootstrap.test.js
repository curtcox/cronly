import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { LOCAL_ACCOUNT } from '../durable-objects/tally.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../rpc/rpc.js';
import { price } from '../utils/pricing.js';

let env, issuer, storage;
const call = async (path, body = {}) => {
  const response = await worker.fetch(new Request(`https://cronly.org${path}`, {
    method: 'POST', headers: { Authorization: 'LocalDev alice', 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }), env);
  return { status: response.status, body: await response.json() };
};
beforeEach(async () => {
  issuer = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => issuer.fetch(...args));
  env = { ENVIRONMENT: 'local', APP_ORIGIN: 'https://cronly.org', DBA_ISSUER: issuer.issuer };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env);
  await rpc(env.ACCOUNTS, 'alice', 'init', { account: 'alice' });
  storage = env.ACCOUNTS.get('alice').storage;
  // LocalDev supplies authentication only: production has no local stand-in payer.
  await storage.delete(LOCAL_ACCOUNT);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('charges the verified first payer before activating its link, exactly once', async () => {
  env.TALLY.fund('verified-payer', 10000);
  const start = await call('/api/dba/link/start');
  expect(start).toMatchObject({ status: 200, body: { cost_microdollars: 0, charge_on_completion: true } });
  expect(await storage.get('dba-link')).toBeUndefined();
  expect(env.TALLY.calls).toEqual([]);
  const callback = issuer.authorize(start.body.url, { acct: 'verified-payer' });
  expect(await call('/api/dba/link/finish?dry_run=1', callback)).toMatchObject({ status: 200, body: { quote_microdollars: price('dba_link'), cost_microdollars: 0 } });
  expect(await storage.get('dba-link')).toBeUndefined();
  const finish = await call('/api/dba/link/finish', { ...callback, dba_account: 'untrusted-body-payer' });
  expect(finish).toMatchObject({ status: 200, body: { linked: true, dba_account: 'verified-payer', cost_microdollars: price('dba_link'), balance_microdollars: 10000 - price('dba_link') } });
  const meter = env.ACCOUNTS.get('alice').meter();
  await meter.flush(undefined, { all: true });
  expect(env.TALLY.revenue).toBe(price('dba_link'));
  expect(env.TALLY.hold('verified-payer')).toBe(10000 - price('dba_link'));
  expect((await call('/api/dba/link/finish', callback)).status).toBe(400);
  await meter.flush(undefined, { all: true });
  expect(env.TALLY.revenue).toBe(price('dba_link'));
});

it('leaves an unfunded first payer unlinked and can retry a new flow after funding', async () => {
  const start = await call('/api/dba/link/start');
  const failed = await call('/api/dba/link/finish', issuer.authorize(start.body.url, { acct: 'verified-payer' }));
  expect(failed).toMatchObject({ status: 402, body: { code: 'insufficient_balance' } });
  expect(await storage.get('dba-link')).toBeUndefined();
  expect([...(await storage.list({ prefix: 'receipt:dba-link:' })).values()]).toEqual([]);
  env.TALLY.fund('verified-payer', 10000);
  const retry = await call('/api/dba/link/start');
  expect(retry.body.cost_microdollars).toBe(0);
  expect((await call('/api/dba/link/finish', issuer.authorize(retry.body.url, { acct: 'verified-payer' }))).status).toBe(200);
  await env.ACCOUNTS.get('alice').meter().flush(undefined, { all: true });
  expect(env.TALLY.revenue).toBe(price('dba_link'));
});

it('fails closed when tally is unavailable during first-link completion', async () => {
  env.TALLY.fund('verified-payer', 10000);
  const start = await call('/api/dba/link/start'); env.TALLY.down = true;
  expect(await call('/api/dba/link/finish', issuer.authorize(start.body.url, { acct: 'verified-payer' }))).toMatchObject({ status: 503, body: { code: 'ledger_unavailable' } });
  expect(await storage.get('dba-link')).toBeUndefined();
  expect(env.TALLY.hold('verified-payer')).toBe(10000);
});

it('bounds abandoned first links without charges and refuses forged callbacks', async () => {
  const start = await call('/api/dba/link/start');
  expect(await call('/api/dba/link/finish', { code: 'forged', state: new URL(start.body.url).searchParams.get('state') })).toMatchObject({ status: 400, body: { code: 'dba_link_failed' } });
  for (let n = 0; n < 8; n++) expect((await call('/api/dba/link/start')).status).toBe(200);
  expect((await call('/api/dba/link/start')).status).toBe(429);
  expect(await storage.get('dba-link')).toBeUndefined();
  expect(env.TALLY.calls).toEqual([]);
});

it('defaults to 15-minute approval windows and supports the owner’s 96-hour preference', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  const normal = await call('/api/dba/link/start');
  expect(normal.body.expires_at).toBe(now + 900000);
  const long = await call('/api/dba/link/start', { approval_timeout_seconds: 345600 });
  expect(long.body.expires_at).toBe(now + 345600000);
  env.TALLY.fund('verified-payer', 10000);
  vi.setSystemTime(now + 86400000);
  expect((await call('/api/dba/link/finish', issuer.authorize(long.body.url, { acct: 'verified-payer' }))).status).toBe(200);
});

it.each([0, 345601, 1.5, '345600'])('refuses invalid approval window %s without pending state', async approval_timeout_seconds => {
  expect((await call('/api/dba/link/start', { approval_timeout_seconds })).status).toBe(400);
  expect(await storage.list({ prefix: 'dba-oidc:' })).toEqual(new Map());
});

async function returnToTerminal(start, acct) {
  const params = issuer.authorize(start.body.url, { acct });
  const callback = await worker.fetch(new Request(
    `https://cronly.org/auth/dba/callback?${new URLSearchParams(params)}`
  ), env);
  return { callback, code: params.code, signedState: params.state };
}

it('hands the verified first-link callback to the terminal and charges only at finish', async () => {
  env.TOKEN_SIGNING_KEY = 'test-only-key';
  env.TALLY.fund('verified-payer', 10000);
  const start = await call('/api/dba/link/start', { terminal_port: 53001 });
  const { callback, code } = await returnToTerminal(start, 'verified-payer');
  expect(callback.status).toBe(303);
  expect(callback.headers.get('Referrer-Policy')).toBe('no-referrer');
  const local = new URL(callback.headers.get('Location'));
  expect(local.origin).toBe('http://127.0.0.1:53001');
  expect(local.pathname).toBe('/dba/callback');
  expect(local.searchParams.get('code')).toBe(code);
  expect(local.searchParams.get('state')).toBe(start.body.terminal_state);
  expect(await storage.get('dba-link')).toBeUndefined();
  expect(env.TALLY.calls).toEqual([]);
  const finish = await call('/api/dba/link/finish', Object.fromEntries(local.searchParams));
  expect(finish).toMatchObject({
    status: 200, body: { dba_account: 'verified-payer', cost_microdollars: price('dba_link') }
  });
  expect((await call('/api/dba/link/finish', Object.fromEntries(local.searchParams))).status).toBe(400);
});

it('declines invalid ports and altered or expired terminal state', async () => {
  env.TOKEN_SIGNING_KEY = 'test-only-key';
  const bad = await call('/api/dba/link/start', { terminal_port: '53001' });
  expect(bad).toMatchObject({ status: 400, body: { code: 'invalid_terminal_port' } });
  expect(await storage.list({ prefix: 'dba-oidc:' })).toEqual(new Map());
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = await call('/api/dba/link/start', { terminal_port: 53001 });
  const { signedState } = await returnToTerminal(start, 'verified-payer');
  const altered = await worker.fetch(new Request(`https://cronly.org/auth/dba/callback?state=${signedState}invalid`), env);
  expect(altered.status).toBe(400);
  expect(altered.headers.has('Location')).toBe(false);
  vi.setSystemTime(start.body.expires_at);
  expect((await returnToTerminal(start, 'verified-payer')).callback.status).toBe(400);
});
