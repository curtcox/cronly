import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginJobAccess, finishJobAccess, rotateJobAccess, retireJobAccess, renewJobAccess } from './job-coordinator.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { verifyProof } from '../vendor/devicebasedauth/credential.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { price } from '../utils/pricing.js';
afterEach(() => vi.useRealTimers());
let env, issuer, approval, signedRequest, issued, pollCount;
const access = () => ({ aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }], lifetime_seconds: 3600 });
const account = (op, data = {}) => rpc(env.ACCOUNTS, 'alice', op, data);
const start = (extra = {}) => beginJobAccess(env, 'alice', 'nightly', { id: 'setup', access: access(), ...extra });
const finish = (extra = {}) => finishJobAccess(env, 'alice', 'nightly', { id: 'finish', ...extra });
const noPrivate = value => expect(JSON.stringify(value)).not.toMatch(/poll_token|private-poll|ciphertext|verified_payload|credential|enrollment|private_jwk/);
beforeEach(async () => {
  issuer = await fakeDbaIssuer(); approval = 'pending'; pollCount = 0;
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'broker-test-master' };
  env.ACCOUNTS = namespace(AccountDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => {
    expect(env.ACCOUNTS.objects.get('alice').storage.pending).toBeInstanceOf(Promise);
    // Taking a fresh transaction here would deadlock if issuer I/O ran inside AccountDO.
    await env.ACCOUNTS.objects.get('alice').storage.transaction(async () => {});
    if (url === `${issuer.issuer}/api/v1/enrollments`) {
      signedRequest = JSON.parse(init.body).request;
      return Response.json({ enrollment_id: 'enr_12345678', approval_url: `${issuer.issuer}/approve.html#enr_public-ticket`, poll_url: `${issuer.issuer}/api/v1/enrollments/enr_12345678?poll_token=private-poll-token`, interval: 5, expires_in: 900 });
    }
    if (String(url).includes('?poll_token=')) {
      pollCount++;
      return Response.json({ status: approval, ...(approval === 'approved' ? { credential: issued.credential } : {}) });
    }
    return issuer.fetch(url, init);
  });
  await account('init', { account: 'alice' }); await account('deposit', { id: 'fund', amount: 10000 });
  await account('dba-link-set', { dba_account: 'dba_alice', issuer: issuer.issuer });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await account('mutate', { account: 'alice', id: 'config', operations: [{ kind: 'actions', name: 'act', value: { url: 'https://hashbin.org/api/content' } }, { kind: 'jobs', name: 'nightly', value: { action: 'act', cron: null } }] });
});
async function approve() {
  const { header, payload } = decodeJws(signedRequest);
  expect(payload.requested_account).toBe('dba_alice'); expect(payload.revocation_observers).toEqual(['cronly.org']);
  issued = await issuer.issueForKey({ publicJwk: header.jwk, acct: payload.requested_account, grants: payload.grants, aud: payload.aud, lifetime: payload.lifetime_seconds });
  approval = 'approved';
}
it('starts and completes a paid real-signature enrollment without returning secrets', async () => {
  const before = (await account('account')).balance_microdollars;
  const pending = await start(); expect(pending.status).toBe('pending'); noPrivate(pending);
  expect(pending.approval_url).toContain('#enr_');
  expect((await account('account')).balance_microdollars).toBe(before - price('dba_job'));
  expect((await start()).status).toBe('pending'); expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(1);
  await approve();
  const active = await finish({ verified_payload: { acct: 'attacker' }, credential: 'forged' });
  expect(active.status).toBe('active'); noPrivate(active); expect(pollCount).toBe(1);
  expect((await account('account')).balance_microdollars).toBe(before - 2 * price('dba_job'));
  expect((await finish()).status).toBe('active'); expect(pollCount).toBe(1);
  const watches = await env.DBA_REVOCATIONS.objects.get('global').storage.list({ prefix: 'w:' });
  expect(watches.size).toBe(1);
});
it('quotes immutably and refuses unlinked, superseded or unfunded setup before issuer work', async () => {
  const original = await env.ACCOUNTS.objects.get('alice').storage.list({});
  expect((await start({ dry_run: true })).quote_microdollars).toBe(price('dba_job'));
  expect(await env.ACCOUNTS.objects.get('alice').storage.list({})).toEqual(original); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
  await rpc(env.DBA_LINKS, 'dba_alice', 'release', { account: 'alice' });
  await expect(start()).rejects.toMatchObject({ code: 'account_not_linked' });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await account('reserve', { id: 'all', amount: (await account('account')).balance_microdollars, kind: 'run' });
  await expect(start()).rejects.toMatchObject({ status: 402 }); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});
it('keeps Cronly self-call prevention and refuses a changed issuer before polling', async () => {
  await expect(start({ access: { aud: ['cronly.org'], grants: [{ actions: ['cronly:run'], limits: { spend_usd_per_month: 1 } }] } })).rejects.toMatchObject({ code: 'blocked_destination' });
  expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
  await start(); env.DBA_ISSUER = 'https://different.example';
  await expect(finish()).rejects.toMatchObject({ code: 'account_not_linked' }); expect(pollCount).toBe(0);
});
it('does one paid pending poll per operation and allows a later explicit completion', async () => {
  await start(); const pending = await finish(); expect(pending.status).toBe('pending'); noPrivate(pending);
  await finish(); expect(pollCount).toBe(1);
  await approve(); expect((await finish({ id: 'finish-later' })).status).toBe('active'); expect(pollCount).toBe(2);
});
it('does not activate an approval revoked before its first watch', async () => {
  await start(); await approve();
  await rpc(env.DBA_REVOCATIONS, 'global', 'revoke', { credentials: [{ cid: issued.payload.cid, status: issued.payload.status.status_list, exp: issued.payload.exp }] });
  const stopped = await finish(); expect(stopped.status).toBe('needs_reapproval'); noPrivate(stopped);
});
it('resumes watch registration after failure without repolling or charging twice', async () => {
  await start(); await approve();
  const real = env.DBA_REVOCATIONS.get.bind(env.DBA_REVOCATIONS);
  env.DBA_REVOCATIONS.get = () => ({ fetch: async () => Response.json({ error: 'temporary', code: 'unavailable' }, { status: 503 }) });
  await expect(finish()).rejects.toMatchObject({ code: 'unavailable' }); expect(pollCount).toBe(1);
  const balance = (await account('account')).balance_microdollars;
  env.DBA_REVOCATIONS.get = real;
  expect((await finish()).status).toBe('active'); expect(pollCount).toBe(1);
  expect((await account('account')).balance_microdollars).toBe(balance);
});
it('rotates encrypted state through a paid coordinator call without changing identity', async () => {
  const pending = await start();
  env.SECRETS_KEYRING = JSON.stringify({ active: 'next', keys: { v1: 'broker-test-master', next: 'replacement-master' } });
  const rotated = await rotateJobAccess(env, 'alice', 'nightly', { id: 'rotation' });
  expect(rotated.jkt).toBe(pending.jkt); expect(rotated.key_version).toBe('next'); noPrivate(rotated);
  await approve(); expect((await finish()).status).toBe('active');
});

it('lets a webhook callback win the registration-to-activation race', async () => {
  await start(); await approve();
  const real = env.DBA_REVOCATIONS.get.bind(env.DBA_REVOCATIONS);
  env.DBA_REVOCATIONS.get = id => ({ fetch: async request => {
    const operation = (await request.clone().json()).op;
    const response = await real(id).fetch(request);
    if (operation === 'watch') await account('job-dba-revoked', { name: 'nightly', cid: issued.payload.cid });
    return response;
  } });
  await expect(finish()).rejects.toMatchObject({ code: 'job_operation_changed' });
  expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('needs_reapproval');
});
it('rejects an issuer-signed credential for a different key without activating it', async () => {
  await start();
  issued = await issuer.device({ acct: 'dba_alice', aud: access().aud, grants: access().grants }); approval = 'approved';
  await expect(finish()).rejects.toMatchObject({ code: 'invalid_job_credential' });
  expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('pending');
});

it('stops immediately and retires the known credential with fresh nonce-bound proofs', async () => {
  await start(); await approve(); await finish();
  const balance = (await account('account')).balance_microdollars;
  const upstream = env.JOB_DBA_FETCH; const proofs = []; let calls = 0;
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => {
    if (url !== `${issuer.issuer}/api/v1/self/revoke`) return upstream(url, init);
    calls++; proofs.push(init.headers.DPoP);
    expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('retiring');
    await verifyProof(init.headers.DPoP, { method: 'POST', url, credential: issued.credential, jkt: issued.payload.cnf.jkt, ...(calls > 1 ? { nonce: 'retirement-nonce' } : {}) });
    if (calls === 1) return Response.json({ error: 'Challenge', code: 'use_dpop_nonce' }, { status: 401, headers: { 'DPoP-Nonce': 'retirement-nonce' } });
    return Response.json({ revoked: [issued.payload.cid], count: 1 });
  });
  const retiring = await retireJobAccess(env, 'alice', 'nightly'); expect(retiring.status).toBe('retiring'); noPrivate(retiring);
  const retired = await retireJobAccess(env, 'alice', 'nightly'); expect(retired.status).toBe('retired'); noPrivate(retired);
  expect(proofs[0]).not.toBe(proofs[1]); expect(calls).toBe(2);
  expect((await account('account')).balance_microdollars).toBe(balance);
  const row = await env.ACCOUNTS.objects.get('alice').storage.get('dba-job:nightly');
  expect(row.identity).toBeUndefined(); expect(row.sealed).toBeUndefined();
  await retireJobAccess(env, 'alice', 'nightly'); expect(calls).toBe(2);
  await expect(finish()).rejects.toMatchObject({ code: 'job_not_pending' });
  expect((await start({ id: 'fresh-setup' })).status).toBe('pending');
});
it('cleanup works after job deletion and unlink, with at most five prepaid failed attempts', async () => {
  await start(); await approve(); await finish();
  await account('mutate', { account: 'alice', id: 'delete', operations: [{ kind: 'jobs', name: 'nightly', delete: true }] });
  await account('dba-unlink');
  const balance = (await account('account')).balance_microdollars;
  env.JOB_DBA_FETCH = vi.fn(async () => { throw new Error('outage'); });
  for (let i = 0; i < 7; i++) noPrivate(await retireJobAccess(env, 'alice', 'nightly'));
  expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(5);
  expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('needs_attention');
  expect((await account('account')).balance_microdollars).toBe(balance);
  expect((await env.ACCOUNTS.objects.get('alice').storage.get('dba-job:nightly')).identity).toBeDefined();
});
it('retains a pending key through a raced approval, then revokes without activating it', async () => {
  await start();
  const pending = await retireJobAccess(env, 'alice', 'nightly'); expect(pending.status).toBe('retiring');
  await expect(finish()).rejects.toMatchObject({ code: 'job_not_pending' });
  await approve();
  const polled = await retireJobAccess(env, 'alice', 'nightly'); expect(polled.status).toBe('retiring');
  const upstream = env.JOB_DBA_FETCH;
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => url === `${issuer.issuer}/api/v1/self/revoke` ? Response.json({ revoked: [issued.payload.cid], count: 1 }) : upstream(url, init));
  expect((await retireJobAccess(env, 'alice', 'nightly')).status).toBe('retired');
  expect(env.DBA_REVOCATIONS.objects.size).toBe(0);
});
it('keeps ambiguous expired-ticket keys and performs no more network work', async () => {
  await start(); approval = 'expired';
  const stopped = await retireJobAccess(env, 'alice', 'nightly'); expect(stopped.status).toBe('needs_attention');
  const calls = env.JOB_DBA_FETCH.mock.calls.length;
  await retireJobAccess(env, 'alice', 'nightly'); expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(calls);
  expect((await env.ACCOUNTS.objects.get('alice').storage.get('dba-job:nightly')).identity).toBeDefined();
});
it('uses a signed webhook revocation as confirmation without a failing self-revoke', async () => {
  await start(); await approve(); await finish();
  await rpc(env.DBA_REVOCATIONS, 'global', 'revoke', { credentials: [{ cid: issued.payload.cid, status: issued.payload.status.status_list, exp: issued.payload.exp }] });
  env.JOB_DBA_FETCH.mockClear();
  expect((await retireJobAccess(env, 'alice', 'nightly')).status).toBe('retired');
  expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});
it('retirement previews neither stop access nor consume a cleanup attempt', async () => {
  await start(); await approve(); await finish();
  const tx = env.ACCOUNTS.objects.get('alice').storage; const original = await tx.list({});
  const preview = await retireJobAccess(env, 'alice', 'nightly', { dry_run: true });
  expect(preview.status).toBe('active'); expect(preview.quote_microdollars).toBe(0);
  expect(await tx.list({})).toEqual(original);
});

async function prepareRenewal() {
  await start(); await approve(); await finish();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + 2400 * 1000);
  const now = Math.floor(Date.now() / 1000);
  const payload = { ...issued.payload, jti: `${issued.payload.cid}.2`, iat: now, nbf: now, exp: now + 3600 };
  return { payload, credential: await issuer.signDevice(payload) };
}
const renew = (extra = {}) => renewJobAccess(env, 'alice', 'nightly', { id: 'renewal', ...extra });
it('prepays once, renews with a nonce, extends retention and preserves the real approved identity', async () => {
  const next = await prepareRenewal();
  const tx = env.ACCOUNTS.objects.get('alice').storage; const old = await tx.get('dba-job:nightly');
  const balance = (await account('account')).balance_microdollars;
  const upstream = env.JOB_DBA_FETCH; const proofs = []; let calls = 0;
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => {
    if (!String(url).endsWith('/renew')) return upstream(url, init);
    calls++; proofs.push(init.headers.DPoP);
    expect((await account('account')).balance_microdollars).toBe(balance - price('dba_job'));
    await verifyProof(init.headers.DPoP, { method: 'POST', url, credential: issued.credential, jkt: issued.payload.cnf.jkt, ...(calls > 1 ? { nonce: 'renewal-nonce' } : {}) });
    if (calls === 1) return Response.json({ code: 'use_dpop_nonce' }, { status: 401, headers: { 'DPoP-Nonce': 'renewal-nonce' } });
    return Response.json({ credential: next.credential });
  });
  noPrivate(await renew()); const result = await renew(); noPrivate(result);
  expect(result.status).toBe('active'); expect(result.expires_at).toBe(next.payload.exp * 1000);
  expect(proofs[0]).not.toBe(proofs[1]);
  const saved = await tx.get('dba-job:nightly');
  expect(saved.identity.jkt).toBe(old.identity.jkt); expect(saved.meta.cid).toBe(old.meta.cid);
  expect(saved.retention_deadline).toBeGreaterThan(old.retention_deadline);
  const watched = await env.DBA_REVOCATIONS.objects.get('global').storage.get(`w:${old.meta.cid}`);
  expect(watched.exp).toBe(next.payload.exp);
  await renew(); expect(calls).toBe(2); expect((await account('account')).balance_microdollars).toBe(balance - price('dba_job'));
});
it('resumes a renewed credential watch without another issuer request or charge', async () => {
  const next = await prepareRenewal(); const upstream = env.JOB_DBA_FETCH;
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => String(url).endsWith('/renew') ? Response.json({ credential: next.credential }) : upstream(url, init));
  const real = env.DBA_REVOCATIONS.get.bind(env.DBA_REVOCATIONS);
  env.DBA_REVOCATIONS.get = () => ({ fetch: async () => Response.json({ code: 'unavailable' }, { status: 503 }) });
  await expect(renew()).rejects.toMatchObject({ code: 'unavailable' });
  const requests = env.JOB_DBA_FETCH.mock.calls.length; const balance = (await account('account')).balance_microdollars;
  env.DBA_REVOCATIONS.get = real;
  expect((await renew()).status).toBe('active');
  expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(requests); expect((await account('account')).balance_microdollars).toBe(balance);
});
it('stops renewal after a lost-response superseded refusal while retaining the key for cleanup', async () => {
  await prepareRenewal(); env.JOB_DBA_FETCH = vi.fn(async () => Response.json({ code: 'superseded' }, { status: 409 }));
  const stopped = await renew(); expect(stopped.status).toBe('needs_reapproval'); noPrivate(stopped);
  const tx = env.ACCOUNTS.objects.get('alice').storage;
  expect((await tx.get('dba-job:nightly')).identity).toBeDefined();
  const balance = (await account('account')).balance_microdollars;
  await expect(renew({ id: 'another-fee' })).rejects.toMatchObject({ code: 'job_access_unavailable' });
  expect((await account('account')).balance_microdollars).toBe(balance); expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(1);
  env.JOB_DBA_FETCH.mockImplementation(async () => Response.json({ revoked: [issued.payload.cid], count: 1 }));
  expect((await retireJobAccess(env, 'alice', 'nightly')).status).toBe('retired');
});
it('bounds outages at three paid renewal attempts without starting another charge', async () => {
  await prepareRenewal(); env.JOB_DBA_FETCH = vi.fn(async () => { throw new Error('outage'); });
  const balance = (await account('account')).balance_microdollars;
  await renew(); await renew(); expect((await renew()).status).toBe('needs_reapproval');
  await expect(renew()).rejects.toMatchObject({ code: 'job_access_unavailable' });
  expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(3); expect((await account('account')).balance_microdollars).toBe(balance - price('dba_job'));
});
it('does not mutate previews, and refuses unfunded or disabled maintenance before issuer work', async () => {
  await prepareRenewal(); const tx = env.ACCOUNTS.objects.get('alice').storage; const original = await tx.list({});
  expect((await renew({ dry_run: true })).quote_microdollars).toBe(price('dba_job'));
  expect(await tx.list({})).toEqual(original);
  env.JOB_DBA_FETCH.mockClear();
  await account('reserve', { id: 'all-renewal-credit', amount: (await account('account')).balance_microdollars, kind: 'run' });
  await expect(renew()).rejects.toMatchObject({ status: 402 }); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
  const job = await tx.get('def:jobs:nightly'); await tx.put('def:jobs:nightly', { ...job, enabled: false });
  await expect(renew()).rejects.toMatchObject({ code: 'job_access_unavailable' }); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});
it('cannot bypass the saved creator spending cap during automatic renewal', async () => {
  await prepareRenewal(); const tx = env.ACCOUNTS.objects.get('alice').storage;
  const job = await tx.get('def:jobs:nightly'); await tx.put('def:jobs:nightly', { ...job, creator_key_id: 'creator' });
  await tx.put('key:creator', { expires_at: Date.now() + 3600000, daily_spend_microdollars: 0 });
  env.JOB_DBA_FETCH.mockClear(); await expect(renew()).rejects.toMatchObject({ status: 402 });
  expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
});

it('rechecks a DBA creator revocation before issuer renewal, after the bounded fee is paid', async () => {
  await prepareRenewal(); const tx = env.ACCOUNTS.objects.get('alice').storage;
  const creator = await issuer.device({ acct: 'dba_alice', grants: [{ actions: ['cronly:jobs:write'], limits: { spend_usd_per_month: 1 } }] });
  await account('dba-authenticate', { dba_account: 'dba_alice', credential_id: creator.payload.cid, expires_at: creator.payload.exp * 1000, monthly_spend_microdollars: 1000000, status: creator.payload.status.status_list });
  const job = await tx.get('def:jobs:nightly'); await tx.put('def:jobs:nightly', { ...job, creator_key_id: creator.payload.cid });
  await rpc(env.DBA_REVOCATIONS, 'global', 'revoke', { credentials: [{ cid: creator.payload.cid, status: creator.payload.status.status_list, exp: creator.payload.exp }] });
  env.JOB_DBA_FETCH.mockClear();
  expect((await renew()).status).toBe('needs_reapproval'); expect(env.JOB_DBA_FETCH).not.toHaveBeenCalled();
  expect((await tx.get(`dba-key:${creator.payload.cid}`)).revoked).toBe(true);
});
