import { beforeEach, expect, it } from 'vitest';
import { AccountDO } from './account-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { price, passesFloor, floorCost, PRICES } from '../utils/pricing.js';
import { COST_POLICY } from '../utils/cost-policy.js';
import { openJobIdentity } from '../services/job-identity.js';

let env;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const access = () => ({ aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }] });
const begin = (id = 'start', extra = {}) => account('job-dba-begin', { name: 'nightly', id, access: access(), ...extra });
const storage = () => env.ACCOUNTS.objects.get('alice').storage;
beforeEach(async () => {
  env = { ENVIRONMENT: 'local', SECRETS_MASTER_KEY: 'job-state-test-master' }; env.ACCOUNTS = namespace(AccountDO, env);
  await account('init', { account: 'alice' }); await account('deposit', { id: 'fund', amount: 10000 });
  await account('dba-link-set', { dba_account: 'acct_alice', issuer: 'https://devicebasedauth.org' });
  await account('mutate', { account: 'alice', id: 'config', operations: [{ kind: 'actions', name: 'act', value: { url: 'https://hashbin.org/api/content' } }, { kind: 'jobs', name: 'nightly', value: { action: 'act', cron: null } }] });
});
it('pays before creating a private key and keeps key/receipt in one atomic transaction', async () => {
  const before = (await account('account')).balance_microdollars;
  const started = await begin();
  expect(started.cost_microdollars).toBe(price('dba_job'));
  expect((await account('account')).balance_microdollars).toBe(before - price('dba_job'));
  expect(started.view.status).toBe('starting'); expect(started.request).toMatch(/^ey/);
  const record = await storage().get('dba-job:nightly'); expect(record.identity.sealed.ciphertext).toBeTypeOf('string');
  expect((await begin('start', { dry_run: true })).cost_microdollars).toBe(0);
  expect(await storage().get('dba-job:nightly')).toEqual(record);
  const view = await account('job-dba-status', { name: 'nightly' });
  expect(JSON.stringify(view)).not.toMatch(/ciphertext|private_jwk|poll_token|credential/);
  expect((await account('config')).secrets).toEqual({});
  await begin(); await begin();
  expect((await account('account')).balance_microdollars).toBe(before - price('dba_job'));
  await expect(begin()).rejects.toMatchObject({ code: 'job_attempt_limit' });
  await expect(begin('start', { access: { ...access(), lifetime_seconds: 3600 } })).rejects.toMatchObject({ code: 'idempotency_conflict' });
});
it('quotes without writing keys, and unfunded requests create no identity', async () => {
  expect((await begin('quote', { dry_run: true })).quote_microdollars).toBe(price('dba_job'));
  expect(await storage().get('dba-job:nightly')).toBeUndefined();
  const before = (await account('account')).balance_microdollars;
  await account('reserve', { id: 'all-funds', amount: before, kind: 'run' });
  await expect(begin('unfunded')).rejects.toMatchObject({ status: 402 });
  expect(await storage().get('dba-job:nightly')).toBeUndefined(); expect(before).toBeGreaterThan(0);
});
it('encrypts poll tokens, binds activation to the saved key, and blocks a revocation race', async () => {
  await begin();
  const enrollment = { id: 'enr_12345678', approval_url: 'https://devicebasedauth.org/approve.html#enr_ticket', poll_url: 'https://devicebasedauth.org/api/v1/enrollments/enr_12345678?poll_token=private-token', expires_at: Date.now() + 900000, interval: 5 };
  await account('job-dba-started', { name: 'nightly', id: 'start', enrollment });
  const pending = await account('job-dba-status', { name: 'nightly' });
  expect(pending.status).toBe('pending'); expect(JSON.stringify(pending)).not.toContain('private-token');
  const polled = await account('job-dba-poll', { name: 'nightly', id: 'finish' });
  expect(polled.enrollment.poll_url).toContain('private-token'); expect(polled.expected.requested_account).toBe('acct_alice');
  const payload = { acct: 'acct_alice', cnf: { jkt: pending.jkt }, cid: 'crd_12345678', sub: 'dev_12345678', aud: ['hashbin.org'], iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, status: { status_list: { uri: 'https://devicebasedauth.org/status/0', idx: 1 } } };
  await account('job-dba-polled', { name: 'nightly', id: 'finish', status: 'approved', credential: 'a-real-credential-is-verified-by-the-coordinator', verified_payload: payload });
  expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('approved');
  await account('job-dba-revoked', { name: 'nightly', cid: payload.cid });
  await expect(account('job-dba-activate', { name: 'nightly', id: 'finish', cid: payload.cid })).rejects.toMatchObject({ code: 'job_operation_changed' });
  expect((await account('job-dba-status', { name: 'nightly' })).status).toBe('needs_reapproval');
  expect(JSON.stringify(await storage().get('dba-job:nightly'))).not.toContain('a-real-credential');
});
it('preserves keys and their pinned owner across master rotation and link changes', async () => {
  await begin();
  const original = await storage().get('dba-job:nightly');
  env.SECRETS_KEYRING = JSON.stringify({ active: 'new', keys: { v1: 'job-state-test-master', new: 'new-master' } });
  await account('job-dba-rotate', { name: 'nightly', id: 'rotate' });
  const rotated = await storage().get('dba-job:nightly'); expect(rotated.identity.jkt).toBe(original.identity.jkt);
  expect(rotated.identity.sealed.key_version).toBe('new');
  expect((await openJobIdentity(env, 'alice', 'nightly', rotated.identity)).requested_account).toBe('acct_alice');
  await account('dba-link-set', { dba_account: 'acct_other', issuer: 'https://devicebasedauth.org' });
  await account('job-dba-rotate', { name: 'nightly', id: 'changed' });
  expect((await openJobIdentity(env, 'alice', 'nightly', (await storage().get('dba-job:nightly')).identity)).requested_account).toBe('acct_alice');
});
it('prices broker setup at its floor, including up to six incoming verifications', () => {
  expect(price('dba_job')).toBe(PRICES.dbaJob); expect((price('dba_job') - 1) * COST_POLICY.revenueKept).toBeLessThan(floorCost('dba_job', {}, {}, price('dba_job') - 1));
  for (let dba = 0; dba <= 6; dba++) expect(passesFloor('dba_job', {}, { dba })).toBe(true);
});

it('rolls back the charge when key sealing fails, without retaining an identity', async () => {
  const before = (await account('account')).balance_microdollars;
  delete env.SECRETS_MASTER_KEY;
  await expect(begin('bad-config')).rejects.toMatchObject({ status: 503 });
  expect((await account('account')).balance_microdollars).toBe(before);
  expect(await storage().get('dba-job:nightly')).toBeUndefined();
});

it('honors the job spending cap before key creation as well as ordinary wallet holds', async () => {
  await account('mutate', { account: 'alice', id: 'budget', operations: [{ kind: 'jobs', name: 'nightly', value: { action: 'act', cron: null, budget: { day: 0 } } }] });
  const before = (await account('account')).balance_microdollars;
  await expect(begin('capped')).rejects.toMatchObject({ status: 402, code: 'budget_day' });
  expect((await account('account')).balance_microdollars).toBe(before);
  expect(await storage().get('dba-job:nightly')).toBeUndefined();
});

it('retains a key after an ambiguous ticket expiry and refuses silently replacing it', async () => {
  await begin(); const original = await storage().get('dba-job:nightly');
  await expect(begin('replacement')).rejects.toMatchObject({ code: 'job_access_retained' });
  expect((await storage().get('dba-job:nightly')).identity).toEqual(original.identity);
  await account('job-dba-started', { name: 'nightly', id: 'start', enrollment: { expires_at: Date.now() + 1000, poll_url: 'https://devicebasedauth.org/poll', approval_url: 'https://devicebasedauth.org/approve.html#enr_ticket' } });
  await account('job-dba-poll', { name: 'nightly', id: 'finish' });
  await account('job-dba-polled', { name: 'nightly', id: 'finish', status: 'expired' });
  await expect(begin('after-expiry')).rejects.toMatchObject({ code: 'job_access_retained' });
  expect((await storage().get('dba-job:nightly')).identity).toEqual(original.identity);
  expect((await account('job-dba-status', { name: 'nightly' })).retained_until).toBeGreaterThan(Date.now());
});

it('rotates retained keys after deletion/unlink, skips current versions and fails cleanly without a key', async () => {
  await expect(account('job-dba-rotate', { name: 'nightly', id: 'missing' })).rejects.toMatchObject({ code: 'job_access_missing', status: 409 });
  await begin(); const tx = storage();
  const before = (await account('account')).balance_microdollars;
  expect(await account('job-dba-rotate', { name: 'nightly', id: 'current' })).toMatchObject({ rotated: false, cost_microdollars: 0 });
  expect((await account('account')).balance_microdollars).toBe(before);
  await account('mutate', { account: 'alice', id: 'delete', operations: [{ kind: 'jobs', name: 'nightly', delete: true }] });
  await account('dba-unlink');
  env.SECRETS_KEYRING = JSON.stringify({ active: 'new', keys: { v1: 'job-state-test-master', new: 'new-master' } });
  const balance = (await account('account')).balance_microdollars;
  const rows = await tx.list({});
  expect(await account('job-dba-rotate', { name: 'nightly', id: 'preview', dry_run: true })).toMatchObject({ needs_rotation: true, quote_microdollars: price('dba_job'), cost_microdollars: 0 });
  expect(await tx.list({})).toEqual(rows);
  expect(await account('job-dba-rotate', { name: 'nightly', id: 'rewrap' })).toMatchObject({ rotated: true, cost_microdollars: price('dba_job') });
  await account('job-dba-rotate', { name: 'nightly', id: 'rewrap' });
  expect((await account('account')).balance_microdollars).toBe(balance - price('dba_job'));
  delete env.SECRETS_MASTER_KEY;
  env.SECRETS_KEYRING = JSON.stringify({ active: 'new', keys: { new: 'new-master' } });
  expect((await openJobIdentity(env, 'alice', 'nightly', (await tx.get('dba-job:nightly')).identity)).requested_account).toBe('acct_alice');
});
it('pages retained identities without returning private state or losing filtered pages', async () => {
  const tx = storage();
  for (let i = 0; i < 33; i++) {
    const entry = i < 32
      ? { phase: 'retired' }
      : {
          phase: 'needs_attention',
          identity: { jkt: 'thumbprint', sealed: { key_version: 'old', ciphertext: 'private' } },
          sealed: { key_version: 'old', ciphertext: 'credential' },
          retention_deadline: 123
        };
    await tx.put(`dba-job:job-${String(i).padStart(2, '0')}`, entry);
  }
  const page = await account('job-dba-key-plan'); expect(page.items).toEqual([]); expect(page.next_cursor).toBeTypeOf('string');
  const next = await account('job-dba-key-plan', { cursor: page.next_cursor });
  expect(next.items).toEqual([{ name: 'job-32', jkt: 'thumbprint', key_version: 'old', state_key_version: 'old', status: 'needs_attention', retained_until: 123 }]);
  expect(next.next_cursor).toBeNull();
  for (const cursor of ['!', btoa('def:secrets:token'), 'a'.repeat(101)]) await expect(account('job-dba-key-plan', { cursor })).rejects.toMatchObject({ code: 'invalid_cursor' });
});
