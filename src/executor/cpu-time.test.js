import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { accountMetric } from '../durable-objects/account-money.js';
import { namespace } from '../../test-utils/storage.js';
import { installSandbox, withFakeTimers } from '../../test-utils/sandbox.js';
import { rpc } from '../rpc/rpc.js';
import { price, PRICES } from '../utils/pricing.js';
import { worstCaseCost, COST_POLICY } from '../utils/cost-policy.js';
import { consume } from './consumer.js';
import { measuredCpuTime, reportCpuTimes, runUrl } from './cpu-time.js';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-25T12:00:00Z')); });
afterEach(() => vi.useRealTimers());

const succeed = async () => Response.json({ status: 'success', value_text: '1' });
const action = { type: 'javascript', source: 'export default () => 1', cpu_ms: 1000, subrequests: 0 };

async function setup() {
  const messages = [];
  const env = { ENVIRONMENT: 'local', TOKEN_SIGNING_KEY: 'test', RUN_QUEUE: { send: async body => messages.push(body) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  const account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args);
  await account('init', { account: 'a' }); await account('deposit', { id: 'fund', amount: 100000 });
  await account('mutate', { account: 'a', id: 'defs', operations: [
    { kind: 'actions', name: 'js', value: action }, { kind: 'jobs', name: 'j', value: { action: 'js', cron: null } }
  ] });
  await account('sync-jobs');
  const run = async (id, respond, options) => {
    const ctx = installSandbox(env, respond, options);
    await rpc(env.JOBS, 'a:j', 'start', { id, input: {}, trigger: 'manual', retry: true });
    const { held_microdollars: held } = await account('account');
    await withFakeTimers(vi, consume({ body: messages.at(-1), ack() {} }, env, ctx));
    return { held, run: await rpc(env.JOBS, 'a:j', 'run', { id }) };
  };
  return { env, account, run };
}

it('holds the limit and the overrun, then charges only the CPU time measured', async () => {
  const { env, account, run } = await setup();
  const base = PRICES.run + PRICES.jsActivation;
  const first = await run('first', succeed, { cpuTime: 0 });
  expect(first.held).toBe(base + 1000 * PRICES.jsCpuMs + PRICES.jsCpuOverrun);
  expect(first.run).toMatchObject({ status: 'success', cpu_ms: 0, cpu_limit_ms: 1000, cost_microdollars: base + PRICES.jsCpuMinimum });
  // The activation is already paid for the day, and the unused CPU time still comes off.
  const second = await run('second', succeed, { cpuTime: 400.2 });
  expect(second.run).toMatchObject({ cpu_ms: 401, cost_microdollars: PRICES.run + 21 });
  expect(await account('account')).toMatchObject({ held_microdollars: 0 });
  const metric = await accountMetric(env.ACCOUNTS.get('a').storage, '2026-12-25');
  const cost = [0, 401].map(measured_cpu_ms => worstCaseCost('run', { ...action, measured_cpu_ms }));
  const changes = metric.estimated_cost_microdollars - Math.ceil(cost[0]) - Math.ceil(cost[1] - COST_POLICY.dynamicWorkerDay);
  expect(changes).toBe(Math.ceil(worstCaseCost('change')));
});

it('charges a stopped run for the time it used past its limit, and never more than was held', async () => {
  const { run } = await setup();
  const stop = async () => { throw new Error('Worker exceeded CPU time limit.'); };
  await run('activate', succeed);
  const stopped = await run('stopped', stop, { cpuTime: 2900 });
  expect(stopped.run).toMatchObject({ status: 'failure', error: 'Action failed or exceeded its limits', cpu_ms: 2900, cost_microdollars: PRICES.run + 145 });
  const beyond = await run('beyond', stop, { cpuTime: 9000 });
  expect(beyond.run.cost_microdollars).toBe(beyond.held - PRICES.jsActivation);
});

it('charges the CPU minimum for code that does not parse, but not for a syntax error the code throws', async () => {
  const { run } = await setup();
  await run('activate', succeed);
  const refuse = async () => { throw new SyntaxError('Unexpected end of input'); };
  const unparsed = await run('unparsed', refuse, { cpuTime: null });
  expect(unparsed.run).toMatchObject({ status: 'failure', cpu_ms: 0, cost_microdollars: PRICES.run + PRICES.jsCpuMinimum });
  const thrown = await run('thrown', refuse, { cpuTime: 2000 });
  expect(thrown.run).toMatchObject({ cpu_ms: 2000, cost_microdollars: PRICES.run + 100 });
  // An answer that is not JSON came from code that ran.
  const garbled = await run('garbled', async () => new Response('{'), { cpuTime: null });
  expect(garbled.run).toMatchObject({ cpu_ms: 300, cpu_estimated: true });
});

it('charges the time that passed, at most the amount held, when Cloudflare reports no CPU time', async () => {
  const { run } = await setup();
  await run('activate', succeed);
  const taking = ms => async () => {
    vi.setSystemTime(Date.now() + ms);
    return succeed();
  };
  const missing = await run('missing', taking(150), { cpuTime: null });
  expect(missing.run).toMatchObject({ status: 'success', cpu_ms: 450, cpu_estimated: true, cost_microdollars: PRICES.run + 23 });
  const long = await run('long', taking(30000), { cpuTime: null });
  expect(long.held).toBe(price('run', action));
  expect(long.run.cost_microdollars).toBe(long.held - PRICES.jsActivation);
  const reported = await run('reported', taking(150), { cpuTime: 9 });
  expect(reported.run.cpu_ms).toBe(9);
  expect(reported.run).not.toHaveProperty('cpu_estimated');
});

it('keeps the longest time reported for a run, by id, and forgets it after two minutes', async () => {
  const { env, account } = await setup();
  const trace = (id, cpuTime) => ({ cpuTime, event: { request: { url: 'REDACTED', getUnredacted: () => ({ url: runUrl(id) }) } } });
  await reportCpuTimes([trace('a/b:retry', 30), trace('other', 5), { cpuTime: 7, event: null }, trace('unmeasured', undefined), trace('a/b:retry', 12)], env, 'a');
  expect(await withFakeTimers(vi, measuredCpuTime(env, 'a', 'a/b:retry', Date.now()))).toEqual({ cpu_ms: 30 });
  expect(await withFakeTimers(vi, measuredCpuTime(env, 'a', 'unmeasured', Date.now()))).toEqual({ cpu_ms: 300, cpu_estimated: true });
  vi.setSystemTime(Date.now() + 121000);
  await account('record-cpu', { id: 'later', cpu_ms: 1 });
  expect(await account('run-cpu', { id: 'other' })).toEqual({});
  expect(await account('run-cpu', { id: 'later' })).toEqual({ cpu_ms: 1 });
});

it('keeps asking when a lookup fails, so an outage cannot hide a finished run', async () => {
  const get = vi.fn()
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ cpu_ms: 3 }));
  const env = { ACCOUNTS: { idFromName: id => id, get: () => ({ fetch: get }) } };
  expect(await withFakeTimers(vi, measuredCpuTime(env, 'a', 'r', Date.now()))).toEqual({ cpu_ms: 3 });
  get.mockReset().mockRejectedValue(new Error('unavailable'));
  expect(await withFakeTimers(vi, measuredCpuTime(env, 'a', 'r', Date.now()))).toEqual({ cpu_ms: 300, cpu_estimated: true });
  expect(get).toHaveBeenCalledTimes(4);
});
