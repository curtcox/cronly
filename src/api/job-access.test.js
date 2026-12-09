import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { digest, signToken } from '../auth/crypto.js';
import { forwardAuth } from '../auth/middleware.js';
import { rpc } from '../utils/rpc.js';
import { price } from '../utils/pricing.js';

let env, issuer, issued, signed, approval;
const access = { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }], lifetime_seconds: 3600 };
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const storage = () => env.ACCOUNTS.objects.get('alice').storage;
const noPrivate = value => expect(JSON.stringify(value)).not.toMatch(/poll_token|ciphertext|verified_payload|private_jwk|private-poll|DBA /);
async function api(path = '', method = 'GET', body, { auth = 'LocalDev alice', id, forwarded } = {}) {
  let request = new Request(`http://localhost/api/${path.startsWith('job-keys') ? path : `jobs/nightly/dba${path}`}`, { method,
    headers: { ...(auth ? { Authorization: auth } : {}), ...(id ? { 'Idempotency-Key': id } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (forwarded) request = forwardAuth(request, forwarded);
  const response = await worker.fetch(request, env); const data = await response.json(); noPrivate(data);
  expect(response.headers.get('X-Cost-Microdollars')).toBe(String(data.cost_microdollars));
  expect(response.headers.get('X-Balance-Microdollars')).toBe(Number.isSafeInteger(data.balance_microdollars) ? String(data.balance_microdollars) : null);
  return { http_status: response.status, ...data };
}
async function key(scopes, cap = null) {
  const id = crypto.randomUUID(); const token = await signToken('crk_', { account: 'alice', id }, env.TOKEN_SIGNING_KEY);
  await account('create-key', { id, hash: await digest(token), request_hash: id, name: 'broker test', scopes, daily_spend_microdollars: cap, expires_at: Date.now() + 3600000 });
  return { id, auth: `ApiKey ${token}` };
}
beforeEach(async () => {
  issuer = await fakeDbaIssuer(); approval = 'pending';
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'broker-api-test-master', TOKEN_SIGNING_KEY: 'api-key-test-signer' };
  env.ACCOUNTS = namespace(AccountDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => {
    if (url === `${issuer.issuer}/api/v1/enrollments`) {
      signed = JSON.parse(init.body).request;
      return Response.json({ enrollment_id: 'enr_12345678', approval_url: `${issuer.issuer}/approve.html#enr_public-ticket`, poll_url: `${issuer.issuer}/api/v1/enrollments/enr_12345678?poll_token=private-poll`, interval: 5, expires_in: 900 });
    }
    if (String(url).includes('?poll_token=')) return Response.json({ status: approval, ...(issued ? { credential: issued.credential } : {}) });
    return issuer.fetch(url, init);
  });
  await account('init', { account: 'alice' }); await account('deposit', { id: 'fund', amount: 10000 });
  await account('dba-link-set', { dba_account: 'dba_alice', issuer: issuer.issuer });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await account('mutate', { account: 'alice', id: 'config', operations: [{ kind: 'actions', name: 'act', value: { url: 'https://hashbin.org/api/content' } }, { kind: 'jobs', name: 'nightly', value: { action: 'act', cron: null } }] });
});
afterEach(() => vi.restoreAllMocks());
it('requires route scopes and a paid-operation identity before creating private state', async () => {
  expect((await api('', 'GET', undefined, { auth: null })).http_status).toBe(401);
  const reader = await key(['read']);
  expect(await api('', 'POST', { access }, { ...reader, id: 'denied' })).toMatchObject({ http_status: 403, cost_microdollars: 0 });
  expect(await api('', 'POST', { access })).toMatchObject({ http_status: 400, code: 'invalid_idempotency_key', cost_microdollars: 0 });
  expect(await storage().get('dba-job:nightly')).toBeUndefined(); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});
it('quotes without creating keys and enforces the actual caller cap despite forged body authority', async () => {
  const changer = await key(['change'], 0);
  expect(await api('?dry_run=1', 'POST', { access }, changer)).toMatchObject({ http_status: 200, quote_microdollars: price('dba_job'), cost_microdollars: 0 });
  expect(await api('', 'POST', { access, key_id: null, dry_run: true, verified_payload: { acct: 'attacker' } }, { ...changer, id: 'capped' })).toMatchObject({ http_status: 402, code: 'key_budget_day', cost_microdollars: 0 });
  expect(await storage().get('dba-job:nightly')).toBeUndefined(); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});
it('returns only metadata, uses verified issuer approval and replays paid setup/completion', async () => {
  const before = (await account('account')).balance_microdollars;
  expect(await api('', 'POST', { access }, { id: 'start' })).toMatchObject({ http_status: 200, approval_url: `${issuer.issuer}/approve.html#enr_public-ticket`, cost_microdollars: price('dba_job') });
  await api('', 'POST', { access }, { id: 'start' }); expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(1);
  const { header, payload } = decodeJws(signed);
  issued = await issuer.issueForKey({ publicJwk: header.jwk, acct: payload.requested_account, grants: payload.grants, aud: payload.aud, lifetime: payload.lifetime_seconds }); approval = 'approved';
  const active = await api('/finish', 'POST', { credential: 'forged', verified_payload: { acct: 'attacker' } }, { id: 'finish' });
  expect(active).toMatchObject({ status: 'active', cid: issued.payload.cid, cost_microdollars: price('dba_job') });
  expect(JSON.stringify(active)).not.toContain(issued.credential);
  await api('/finish', 'POST', {}, { id: 'finish' });
  expect((await account('account')).balance_microdollars).toBe(before - 2 * price('dba_job'));
  const reader = await key(['read']);
  expect(await api('', 'GET', undefined, reader)).toMatchObject({ status: 'active', cost_microdollars: price('read') });
});
it('reports the paid cost and fresh balance after bounded issuer failure', async () => {
  env.JOB_DBA_FETCH = vi.fn(async () => { throw new Error('private outage'); });
  const before = (await account('account')).balance_microdollars;
  expect(await api('', 'POST', { access }, { id: 'lost-start' })).toMatchObject({ http_status: 503, cost_microdollars: price('dba_job'), balance_microdollars: before - price('dba_job') });
  expect((await api()).status).toBe('starting');
  await api('', 'POST', { access }, { id: 'lost-start' });
  expect((await account('account')).balance_microdollars).toBe(before - price('dba_job'));
});
it('cannot activate a forged public credential while the actual issuer still says pending', async () => {
  await api('', 'POST', { access }, { id: 'start' });
  expect(await api('/finish', 'POST', { status: 'approved', credential: 'forged', verified_payload: { acct: 'attacker' } }, { id: 'finish' })).toMatchObject({ status: 'pending', cost_microdollars: price('dba_job') });
  expect((await storage().get('dba-job:nightly')).meta).toBeUndefined();
});
it('keeps resource-restricted grants on their job and stops locally before cleanup', async () => {
  const scoped = { account: 'alice', scopes: [], session: false, dba: { decide: (_scope, resource) => ({ allow: resource === 'job:other' }) } };
  expect(await api('', 'POST', { access }, { id: 'outside', forwarded: scoped })).toMatchObject({ http_status: 403, cost_microdollars: 0 });
  await api('', 'POST', { access }, { id: 'start' });
  const before = (await account('account')).balance_microdollars;
  expect(await api('?dry_run=1', 'DELETE')).toMatchObject({ status: 'pending', quote_microdollars: 0 });
  env.JOB_DBA_FETCH = vi.fn(async () => {
    expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('retiring');
    throw new Error('private outage');
  });
  expect(await api('', 'DELETE')).toMatchObject({ status: 'retiring', cost_microdollars: 0 });
  expect((await account('account')).balance_microdollars).toBe(before);
});
it('requires secrets:write for retained-key inventory and rotation, including deleted jobs', async () => {
  await api('', 'POST', { access }, { id: 'start' });
  const changer = await key(['change']); const operator = await key(['secrets:write']);
  expect((await api('job-keys', 'GET', undefined, changer)).http_status).toBe(403);
  expect((await api('/rotate', 'POST', {}, { ...changer, id: 'forbidden' })).http_status).toBe(403);
  await account('mutate', { account: 'alice', id: 'delete', operations: [{ kind: 'jobs', name: 'nightly', delete: true }] });
  await account('dba-unlink');
  env.SECRETS_KEYRING = JSON.stringify({ active: 'new', keys: { v1: 'broker-api-test-master', new: 'new-api-test-master' } });
  expect(await api('job-keys', 'GET', undefined, operator)).toMatchObject({ cost_microdollars: price('read'), items: [{ name: 'nightly', key_version: 'v1' }] });
  expect(await api('/rotate?dry_run=1', 'POST', undefined, operator)).toMatchObject({ needs_rotation: true, cost_microdollars: 0 });
  expect(await api('/rotate', 'POST', undefined, { ...operator, id: 'rotation' })).toMatchObject({ rotated: true, key_version: 'new', cost_microdollars: price('dba_job') });
});
