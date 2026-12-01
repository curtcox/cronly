import { beforeEach, expect, it } from 'vitest';
import { AccountDO } from './account-do.js';
import { JobDO } from './job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../utils/rpc.js';
import { price } from '../utils/pricing.js';

let env, messages;
const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const storage = () => env.ACCOUNTS.get('alice').storage;
const edit = (id, key_id, value = {}) => call('mutate', { account: 'alice', id, key_id, operations: [{ kind: 'jobs', name: 'legacy', value: { action: 'ping', cron: '0 * * * *', ...value } }] });
async function legacy() {
  const row = await storage().get('def:jobs:legacy'); delete row.creator_key_id;
  await storage().put('def:jobs:legacy', row);
  await rpc(env.JOBS, 'alice:legacy', 'configure', { account: 'alice', name: 'legacy', job: row });
  return row;
}
beforeEach(async () => {
  messages = []; env = { ENVIRONMENT: 'local', RUN_QUEUE: { send: async value => messages.push(value) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  await call('init', { account: 'alice' }); await call('deposit', { id: 'fund', amount: 10000 });
  await call('mutate', { account: 'alice', id: 'defs', operations: [{ kind: 'actions', name: 'ping', value: { url: 'https://example.com' } }, { kind: 'jobs', name: 'legacy', value: { action: 'ping', cron: '0 * * * *', creator_key_id: 'forged' } }] });
  await call('sync-jobs');
});
it('records explicit account authority for new owner jobs and ignores a claimed body creator', async () => {
  expect((await storage().get('def:jobs:legacy')).creator_key_id).toBeNull();
  await edit('owner-edit', undefined, { creator_key_id: 'forged' });
  expect((await storage().get('def:jobs:legacy')).creator_key_id).toBeNull();
  expect((await call('prepare-run', { name: 'legacy', id: 'schedule', input: {}, trigger: 'schedule', dry_run: true })).quote_microdollars).toBe(price('run'));
});
it('does not infer legacy authority from an owner edit and refuses all unattended spending before a hold', async () => {
  await legacy(); await edit('ordinary-edit'); await call('sync-jobs');
  expect(await storage().get('def:jobs:legacy')).not.toHaveProperty('creator_key_id');
  const before = (await call('account')).balance_microdollars;
  for (const args of [{ trigger: 'schedule' }, { trigger: 'webhook' }, { trigger: 'manual', retry: true }]) {
    await expect(call('prepare-run', { name: 'legacy', id: 'unattended', input: {}, ...args })).rejects.toMatchObject({ code: 'job_creator_unknown', status: 409 });
  }
  expect(await call('prepare-run', { name: 'legacy', id: 'one-manual', input: {}, trigger: 'manual', dry_run: true })).toMatchObject({ quote_microdollars: price('run') });
  const job = env.JOBS.get('alice:legacy'); expect(await job.storage.get('settings')).toMatchObject({ paused: 'job_creator_unknown' });
  expect(await job.storage.getAlarm()).toBeNull();
  expect((await call('account')).balance_microdollars).toBe(before); expect(messages).toEqual([]);
  await storage().put('dba-job:legacy', { identity: { jkt: 'test' }, phase: 'active', meta: { exp: Math.floor(Date.now() / 1000) + 3600 } });
  await expect(call('job-dba-renew', { name: 'legacy', id: 'automatic-renew', queue_only: true })).rejects.toMatchObject({ code: 'job_creator_unknown' });
  expect((await call('account')).balance_microdollars).toBe(before);
});
it('requires explicit prepaid adoption, persists its authority and resumes scheduling after a restart', async () => {
  await legacy(); const before = (await call('account')).balance_microdollars;
  const rows = await storage().list({});
  expect(await call('adopt-job', { account: 'alice', name: 'legacy', id: 'adopt', dry_run: true })).toMatchObject({ quote_microdollars: price('change'), cost_microdollars: 0 });
  expect(await storage().list({})).toEqual(rows);
  await call('adopt-job', { account: 'alice', name: 'legacy', id: 'adopt' });
  await call('adopt-job', { account: 'alice', name: 'legacy', id: 'adopt' });
  expect((await storage().get('def:jobs:legacy')).creator_key_id).toBeNull();
  expect((await call('account')).balance_microdollars).toBe(before - price('change'));
  await call('sync-jobs'); const prior = env.JOBS.get('alice:legacy');
  const cold = new JobDO({ storage: prior.storage, blockConcurrencyWhile: fn => fn() }, env); env.JOBS.objects.set('alice:legacy', cold);
  expect(await cold.storage.get('settings')).toMatchObject({ paused: null, job: { creator_key_id: null } });
  expect(await cold.storage.getAlarm()).toBeGreaterThan(Date.now());
  expect(await call('prepare-run', { name: 'legacy', id: 'new-schedule', input: {}, trigger: 'schedule', dry_run: true })).toMatchObject({ quote_microdollars: price('run') });
});
it('allows a fresh scoped save to establish authority and preserves it through subsequent owner edits', async () => {
  await legacy();
  await call('create-key', { id: 'creator', hash: 'test', request_hash: 'test', name: 'creator', scopes: ['change'], daily_spend_microdollars: 1000, expires_at: Date.now() + 3600000 });
  await edit('scoped-save', 'creator', { creator_key_id: null });
  await edit('owner-followup');
  expect((await storage().get('def:jobs:legacy')).creator_key_id).toBe('creator');
  expect(await call('prepare-run', { name: 'legacy', id: 'allowed', input: {}, trigger: 'schedule', dry_run: true })).toMatchObject({ quote_microdollars: price('run') });
  await call('revoke-key', { id: 'creator' });
  await expect(call('prepare-run', { name: 'legacy', id: 'revoked', input: {}, trigger: 'schedule' })).rejects.toMatchObject({ code: 'invalid_auth' });
});
