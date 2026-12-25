import { afterEach, expect, it, vi } from 'vitest';
import { AccountDO } from './account-do.js';
import { JobDO } from './job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { PRICES } from '../utils/pricing.js';

afterEach(() => vi.useRealTimers());

async function setup() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-16T12:00:00Z'));
  const messages = [];
  const env = { ENVIRONMENT: 'local', RUN_QUEUE: { send: async body => {
    messages.push(body);
    await vi.advanceTimersByTimeAsync(20);
  } } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  const account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args);
  await account('init', { account: 'a' }); await account('deposit', { id: 'fund', amount: 10000 });
  await account('mutate', { account: 'a', id: 'defs', operations: [
    { kind: 'actions', name: 'ping', value: { url: 'https://example.com' } },
    { kind: 'jobs', name: 'j', value: { action: 'ping', cron: '* * * * *' } }
  ] });
  await account('sync-jobs');
  const job = env.JOBS.get('a:j'); const settings = await job.storage.get('settings');
  settings.next_fire = Date.now(); await job.storage.put('settings', settings); await job.publish(settings);
  await job.storage.deleteAlarm();
  return { env, account, job, messages, due: settings.next_fire };
}

it('rearms scheduled dispatch once after advancement while preserving the atomic outbox wakeup', async () => {
  const { job, account, messages, due } = await setup();
  const arm = vi.spyOn(job, 'arm'); const alarm = vi.spyOn(job.storage, 'setAlarm'); const publish = vi.spyOn(job, 'publish');
  await job.alarm();
  expect(messages).toHaveLength(1); expect(arm).toHaveBeenCalledTimes(1);
  expect(alarm.mock.calls.map(([time]) => time)).toEqual([due + 1000, due + 60000]);
  expect((await job.readRun(messages[0].id)).expires_at).toBe(due + 120000);
  // S4: the queued run's settlement publishes the advancement, saving a runtime write and request.
  expect(publish).not.toHaveBeenCalled();
  expect((await account('account')).job_runtime.j.next_fire).toBe(due);
  await job.result({ id: messages[0].id, result: { status: 'success' } });
  expect((await account('account')).job_runtime.j).toMatchObject({ next_fire: due + 60000, last_outcome: 'success' });
});

it('publishes the advancement itself when the dispatched run settles before advancement commits', async () => {
  const { env, account, job, messages, due } = await setup();
  const put = job.storage.put.bind(job.storage);
  const fault = vi.spyOn(job.storage, 'put').mockImplementation(async (key, value) => {
    if (key === 'settings' && value.next_fire > due) throw new Error('advancement unavailable');
    return put(key, value);
  });
  await expect(job.alarm()).rejects.toThrow(); fault.mockRestore();
  // The run completes first, publishing the old schedule; the alarm retry finds a duplicate.
  await job.result({ id: messages[0].id, result: { status: 'success' } });
  expect((await account('account')).job_runtime.j.next_fire).toBe(due);
  vi.setSystemTime(due + 1000);
  const cold = new JobDO({ storage: job.storage, blockConcurrencyWhile: fn => fn() }, env);
  env.JOBS.objects.set('a:j', cold); await cold.alarm();
  expect((await account('account')).job_runtime.j.next_fire).toBe(due + 60000);
  expect(messages).toHaveLength(1);
});

for (const failure of ['enqueue', 'advancement', 'rearm']) {
  it(`recovers scheduled dispatch after failed ${failure} and restart without another reservation`, async () => {
    const { env, account, job, messages, due } = await setup();
    let fault;
    if (failure === 'enqueue') fault = vi.spyOn(env.RUN_QUEUE, 'send').mockRejectedValueOnce(new Error('queue unavailable'));
    else if (failure === 'rearm') fault = vi.spyOn(job, 'arm').mockRejectedValueOnce(new Error('alarm unavailable'));
    else {
      const put = job.storage.put.bind(job.storage);
      fault = vi.spyOn(job.storage, 'put').mockImplementation(async (key, value) => {
        if (key === 'settings' && value.next_fire > due) throw new Error('advancement unavailable');
        return put(key, value);
      });
    }
    await expect(job.alarm()).rejects.toThrow(); fault.mockRestore();
    expect(await job.storage.getAlarm()).toBe(due + 1000);
    expect((await account('account')).held_microdollars).toBe(PRICES.run);
    vi.setSystemTime(due + 1000);
    const cold = new JobDO({ storage: job.storage, blockConcurrencyWhile: fn => fn() }, env);
    env.JOBS.objects.set('a:j', cold); await cold.alarm();
    expect(messages).toHaveLength(1);
    expect((await cold.storage.get('settings')).next_fire).toBe(due + 60000);
    // The run is still pending, so its settlement publishes the advancement.
    expect((await account('account')).job_runtime.j.next_fire).toBe(due);
    expect(await cold.storage.getAlarm()).toBe(due + 60000);
    expect((await account('account')).held_microdollars).toBe(PRICES.run);
    await cold.result({ id: messages[0].id, result: { status: 'success' } });
    expect(await account('account')).toMatchObject({ held_microdollars: 0, spent_today_microdollars: 2 * PRICES.change + PRICES.run });
    expect((await account('account')).job_runtime.j.next_fire).toBe(due + 60000);
  });
}

it('runs every occurrence of an every-minute job however late each alarm fires', async () => {
  const { job, messages, due } = await setup();
  const late = [50, 30, 40, 0, 20, 45000, 5];
  for (const [index, ms] of late.entries()) {
    vi.setSystemTime(due + index * 60000 + ms); await job.alarm();
    expect(messages, `alarm ${index}, ${ms} ms late`).toHaveLength(index + 1);
    await job.result({ id: messages[index].id, result: { status: 'success' } });
  }
  expect(messages.map(({ id }) => id)).toEqual(late.map((_, index) => `a:j:${due + index * 60000}`));
});

it('runs the next occurrence after a failed scheduled run and its retry', async () => {
  const { account, job, messages, due } = await setup();
  await account('mutate', { account: 'a', id: 'retries', operations: [
    { kind: 'jobs', name: 'j', value: { action: 'ping', cron: '* * * * *', retries: 1 } }
  ] });
  const settings = await job.storage.get('settings'); settings.job.retries = 1; await job.storage.put('settings', settings);
  vi.setSystemTime(due + 50); await job.alarm();
  vi.setSystemTime(due + 20000); await job.result({ id: messages[0].id, result: { status: 'failure' } });
  expect(messages[1].id).toBe(`${messages[0].id}:retry`);
  expect((await job.storage.get('settings')).next_fire).toBe(due + 60000);
  await job.result({ id: messages[1].id, result: { status: 'success' } });
  vi.setSystemTime(due + 60010); await job.alarm();
  expect(messages[2]?.id).toBe(`a:j:${due + 60000}`);
});

for (const [label, seconds, next] of [['refused', 30, 120], ['last-second', 0.5, 60], ['later', 60, 60]]) {
  it(`commits a manual run with the schedule moved past only a certainly refused occurrence (${label})`, async () => {
    const { account, job, messages, due } = await setup();
    const at = due + 60000 - seconds * 1000;
    const settings = await job.storage.get('settings'); settings.next_fire = due + 60000;
    // The occurrence is `seconds` after the start; at 0.5 the start is 59.5 s before it.
    const start = label === 'last-second' ? due + 500 : at;
    await job.storage.put('settings', settings); vi.setSystemTime(start);
    const put = vi.spyOn(job.storage, 'put'); const publish = vi.spyOn(job, 'publish');
    await rpc({ idFromName: id => id, get: () => job }, 'a:j', 'start', { id: 'manual', trigger: 'manual', input: {} });
    expect(messages).toHaveLength(1);
    expect((await job.storage.get('settings')).next_fire).toBe(due + next * 1000);
    expect(put.mock.calls.filter(([key]) => key === 'settings')).toHaveLength(label === 'refused' ? 1 : 0);
    expect(await job.storage.getAlarm()).toBe(Math.min(due + next * 1000, start + 120000));
    expect(publish).not.toHaveBeenCalled();
    await job.result({ id: 'manual', result: { status: 'success' } });
    expect((await account('account')).job_runtime.j).toMatchObject({ next_fire: due + next * 1000, last_outcome: 'success' });
    if (label !== 'refused') return;
    // The next occurrence runs normally.
    vi.setSystemTime(due + next * 1000); await job.alarm();
    expect(messages).toHaveLength(2);
  });
}

for (const failure of ['publication', 'advancement']) {
  it(`retries a missed-run skip after failed ${failure} without losing its runtime update`, async () => {
    const { env, account, job, messages, due } = await setup();
    const settings = await job.storage.get('settings'); settings.job.missed = 'skip';
    await job.storage.put('settings', settings);
    vi.setSystemTime(due + 300000);
    let fault;
    if (failure === 'publication') fault = vi.spyOn(job, 'publish').mockRejectedValueOnce(new Error('runtime unavailable'));
    else {
      const put = job.storage.put.bind(job.storage);
      fault = vi.spyOn(job.storage, 'put').mockImplementation(async (key, value) => {
        if (key === 'settings' && value.next_fire > due) throw new Error('advancement unavailable');
        return put(key, value);
      });
    }
    await expect(job.alarm()).rejects.toThrow(); fault.mockRestore();
    // The old due time remains the durable instruction to retry publication,
    // even when there is no paid pending run to publish a completion later.
    expect((await job.storage.get('settings')).next_fire).toBe(due);
    const cold = new JobDO({ storage: job.storage, blockConcurrencyWhile: fn => fn() }, env);
    env.JOBS.objects.set('a:j', cold); await cold.alarm();
    expect((await account('account')).job_runtime.j.next_fire).toBe(due + 360000);
    expect((await cold.storage.get('settings')).next_fire).toBe(due + 360000);
    expect(await cold.storage.getAlarm()).toBe(due + 360000);
    expect(messages).toHaveLength(0);
    expect((await account('account')).held_microdollars).toBe(0);
  });
}

it('does not rewrite or republish a refusal pause after scheduled dispatch returns', async () => {
  const { account, job, messages, due } = await setup();
  await account('mutate', { account: 'a', id: 'budget', operations: [
    { kind: 'jobs', name: 'j', value: { action: 'ping', cron: '* * * * *', budget: { day: 0 } } }
  ] });
  // Keep this already-due alarm while the account enforces the edited budget.
  const put = vi.spyOn(job.storage, 'put'); const publish = vi.spyOn(job, 'publish');
  await job.alarm();
  expect(put.mock.calls.filter(([key]) => key === 'settings')).toHaveLength(1);
  expect(publish).toHaveBeenCalledTimes(1);
  expect((await account('account')).job_runtime.j.paused).toBe('budget_day');
  expect(await job.storage.get('settings')).toMatchObject({ paused: 'budget_day', next_fire: due });
  expect(messages).toHaveLength(0);
});
