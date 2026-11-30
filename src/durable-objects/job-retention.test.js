import { afterEach, expect, it, vi } from 'vitest';
import { MemoryStorage, namespace } from '../../test-utils/storage.js';
import { AccountDO } from './account-do.js';
import { retainJobCredential, pruneJobCredentials, JOB_APPROVAL_WINDOW_MS } from './job-retention.js';
import { rpc } from '../utils/rpc.js';

afterEach(() => vi.useRealTimers());
it('bounds unknown approval retention and prunes only after the latest possible credential expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const tx = new MemoryStorage(); const row = { phase: 'starting', identity: { sealed: 'encrypted-key' } };
  await retainJobCredential(tx, 'nightly', row, 30 * 86400); await tx.put('dba-job:nightly', row);
  expect(row.retention_deadline).toBe(Date.now() + 30 * 86400000 + JOB_APPROVAL_WINDOW_MS);
  expect(await tx.getAlarm()).toBe(row.retention_deadline);
  expect(await pruneJobCredentials(tx, row.retention_deadline - 1)).toBe(row.retention_deadline);
  expect(await tx.get('dba-job:nightly')).toEqual(row);
  expect(await pruneJobCredentials(tx, row.retention_deadline)).toBeNull(); expect(tx.rows.size).toBe(0);
});
it('keeps future renewals and does not postpone an earlier run hold alarm', async () => {
  const tx = new MemoryStorage(); const row = {};
  await tx.setAlarm(Date.now() + 1000);
  await retainJobCredential(tx, 'nightly', row, 3600); const old = row.retention_deadline;
  await retainJobCredential(tx, 'nightly', row, 7200); await tx.put('dba-job:nightly', row);
  expect((await tx.list({ prefix: 'dba-job-expiry:' })).size).toBe(1);
  expect(await tx.getAlarm()).toBeLessThan(old);
  expect(await pruneJobCredentials(tx, old)).toBe(row.retention_deadline);
  expect(await tx.get('dba-job:nightly')).toEqual(row);
});
it('integrates expiry into AccountDO alarms without deleting a hold or its permanent receipt', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const env = { ENVIRONMENT: 'local' }; env.ACCOUNTS = namespace(AccountDO, env);
  const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
  await call('init', { account: 'alice' }); await call('deposit', { id: 'fund', amount: 1000 });
  const object = env.ACCOUNTS.objects.get('alice'); const row = {};
  await retainJobCredential(object.storage, 'nightly', row, 3600); await object.storage.put('dba-job:nightly', row);
  await object.storage.put('receipt:job-dba:nightly:start:paid', { charged: 100 });
  const deadline = row.retention_deadline;
  vi.setSystemTime(deadline - 500);
  await call('reserve', { id: 'running', amount: 80, kind: 'run', ttl_ms: 120000 });
  await object.alarm(); expect(await object.storage.getAlarm()).toBe(deadline);
  vi.setSystemTime(deadline);
  await object.alarm(); expect(await object.storage.get('dba-job:nightly')).toBeUndefined();
  expect(await object.storage.get('receipt:job-dba:nightly:start:paid')).toEqual({ charged: 100 });
  expect((await call('account')).holds).toHaveLength(1); expect(await object.storage.getAlarm()).toBeGreaterThan(deadline);
});

it('bounds each alarm batch even when many deleted jobs have retained keys', async () => {
  const tx = new MemoryStorage(); let deadline;
  for (let i = 0; i < 30; i++) {
    const name = `old-${i}`; const row = {};
    await retainJobCredential(tx, name, row, 3600); await tx.put(`dba-job:${name}`, row);
    deadline = Math.max(deadline || 0, row.retention_deadline);
  }
  expect(await pruneJobCredentials(tx, deadline)).toBe(deadline + 1000);
  expect((await tx.list({ prefix: 'dba-job:' })).size).toBe(5);
  expect(await pruneJobCredentials(tx, deadline + 1000)).toBeNull(); expect(tx.rows.size).toBe(0);
});
