import { beforeEach, expect, it, vi } from 'vitest';
import { beginJobAccess, finishJobAccess, rotateJobAccess } from './job-coordinator.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { price } from '../utils/pricing.js';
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
