import { afterEach, it, expect, vi } from 'vitest';
import { SafetyDO } from '../durable-objects/safety-do.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { runCostMonitor } from './cost-monitor.js';
import { measuredCost } from './providers/cloudflare-usage.js';
import { COST_POLICY } from '../utils/cost-policy.js';
afterEach(() => vi.useRealTimers());
it('keeps the 30-day cost brake within the $300/year loss budget and trips above $25', async () => {
  expect(COST_POLICY.lossBudgetCentsPerYear).toBe(30000);
  expect(12 * COST_POLICY.projectionBrakeCents).toBeLessThanOrEqual(COST_POLICY.lossBudgetCentsPerYear);

  const env = await recoverySetup();
  // One day of 833,333 µ$ observed cost with zero revenue projects to 24,999,990 µ$ (≤ $25): brake off.
  env.ANALYTICS_FETCH.mockImplementationOnce(async () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workers: [],
              invocations: [],
              periodic: [{ sum: { duration: 0, rowsRead: 0, rowsWritten: 833333 } }],
              storage: []
            }
          ]
        }
      }
    })
  );
  expect(await runCostMonitor(env)).toMatchObject({ brake: false, projected_loss_microdollars: 24999990 });

  // One day of 833,334 µ$ observed cost with zero revenue projects to 25,000,020 µ$ (> $25): brake on.
  env.ANALYTICS_FETCH.mockImplementationOnce(async () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workers: [],
              invocations: [],
              periodic: [{ sum: { duration: 0, rowsRead: 0, rowsWritten: 833334 } }],
              storage: []
            }
          ]
        }
      }
    })
  );
  expect(await runCostMonitor(env)).toMatchObject({ brake: true, projected_loss_microdollars: 25000020 });
});

it('fails closed on missing or stale analytics and missing credentials', async () => {
  const env = { ENVIRONMENT: 'production' }; env.SAFETY = namespace(SafetyDO, env);
  expect((await rpc(env.SAFETY, 'global', 'status')).brake).toBe(true);
  await rpc(env.SAFETY, 'global', 'record', { report: { checked_at: Date.now() - 48 * 3600000, brake: false } });
  expect((await rpc(env.SAFETY, 'global', 'status')).brake).toBe(true);
  expect((await runCostMonitor(env)).brake).toBe(true);
  expect(() => measuredCost({ workers: [] })).toThrow();
});
it('computes actual billable totals and rejects truncated datasets', () => {
  const account = { workers: [{ sum: { requests: 100, cpuTimeUs: 100000 } }], invocations: [{ sum: { requests: 100 } }], periodic: [{ sum: { duration: 1, rowsRead: 1000, rowsWritten: 10 } }], storage: [{ max: { storedBytes: 1000000 } }] };
  expect(measuredCost(account)).toBeGreaterThan(50);
  account.workers = Array(10).fill(account.workers[0]); expect(() => measuredCost(account)).toThrow();
});

it('sums the peak SQLite storage of each namespace rather than the largest namespace only', () => {
  expect(measuredCost({ workers: [], invocations: [], periodic: [], storage: [
    { max: { storedBytes: 1000000 }, dimensions: { namespaceId: 'accounts' } },
    { max: { storedBytes: 2000000 }, dimensions: { namespaceId: 'jobs' } }
  ] })).toBe(20);
});

it('queries namespace-filtered SQLite storage using the live Cloudflare contract', async () => {
  const env = await recoverySetup();
  env.ANALYTICS_FETCH.mockImplementation(async (url, request) => {
    const { query, variables } = JSON.parse(request.body);
    expect(url).toBe('https://api.cloudflare.com/client/v4/graphql');
    expect(variables).toEqual({ account: 'test', scripts: ['cronly'], namespaces: ['accounts', 'jobs', 'safety'], start: '2026-11-15T00:00:00.000Z', end: '2026-11-16T00:00:00.000Z' });
    // The 2026-11-17 live schema rejects namespaceId_in on the legacy storage dataset.
    // SQL storage supports that filter; namespace grouping prevents max from dropping other DOs.
    const storage = query.match(/storage:\s*(\w+)\([\s\S]*?\n/)[0];
    if (!storage.includes('durableObjectsSqlStorageGroups(') || !storage.includes('namespaceId_in: $namespaces') || !storage.includes('dimensions { namespaceId }')) {
      return Response.json({ errors: [{ message: 'Unsupported SQLite storage query' }] });
    }
    return Response.json({ data: { viewer: { accounts: [{ workers: [], invocations: [], periodic: [], storage: [
      { max: { storedBytes: 1000000 }, dimensions: { namespaceId: 'accounts' } },
      { max: { storedBytes: 2000000 }, dimensions: { namespaceId: 'jobs' } }
    ] }] } } });
  });
  expect(await runCostMonitor(env)).toMatchObject({ brake: false, observed_microdollars: 20 });
  expect(env.ANALYTICS_FETCH).toHaveBeenCalledOnce();
});

async function recoverySetup() {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-16T12:00:00Z'));
  const env = {
    ENVIRONMENT: 'production', CLOUDFLARE_ANALYTICS_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'test', COST_SAFETY_DO_NAMESPACES: 'accounts,jobs,safety',
    ANALYTICS_FETCH: vi.fn(async () => Response.json({ data: { viewer: { accounts: [{ workers: [], invocations: [], periodic: [], storage: [] }] } } }))
  };
  env.SAFETY = namespace(SafetyDO, env); env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  for (const account of ['a', 'b', 'c']) {
    const call = (op, args) => rpc(env.ACCOUNTS, account, op, args);
    await call('init', { account }); await call('deposit', { id: 'fund', amount: 10000 });
    await call('mutate', { account, id: 'defs', operations: [
      { kind: 'actions', name: 'ping', value: { url: 'https://example.com' } },
      { kind: 'jobs', name: 'j', value: { action: 'ping', cron: '0 * * * *' } }
    ] });
    await call('sync-jobs');
    const job = env.JOBS.get(`${account}:j`); const settings = await job.storage.get('settings');
    await job.storage.put('settings', { ...settings, paused: 'cost_brake' });
  }
  await rpc(env.SAFETY, 'global', 'record', { report: { checked_at: Date.now(), brake: true } });
  return env;
}

for (const latestBrake of [true, false]) {
  it(`ignores an older in-flight monitor after a newer ${latestBrake ? 'failure' : 'success'}`, async () => {
    const env = await recoverySetup();
    let finishOlder; let started;
    const waiting = new Promise(resolve => { started = resolve; });
    const healthy = () => Response.json({ data: { viewer: { accounts: [{ workers: [], invocations: [], periodic: [], storage: [] }] } } });
    const failed = () => Response.json({ errors: [{ message: 'Unavailable' }] });
    env.ANALYTICS_FETCH.mockImplementationOnce(() => {
      started(); return new Promise(resolve => { finishOlder = resolve; });
    }).mockImplementationOnce(latestBrake ? failed : healthy);
    const older = runCostMonitor(env);
    await waiting;
    // Both checks deliberately have the same timestamp; generations order them.
    const latest = await runCostMonitor(env);
    expect(latest.brake).toBe(latestBrake);
    const safety = env.SAFETY.get('global');
    env.SAFETY.objects.set('global', new SafetyDO({ storage: safety.storage }, env));
    const current = env.SAFETY.get('global'); const fetch = current.fetch.bind(current); const operations = [];
    vi.spyOn(current, 'fetch').mockImplementation(async request => {
      operations.push((await request.clone().json()).op);
      return fetch(request);
    });
    finishOlder(latestBrake ? healthy() : failed());
    expect(await older).toEqual({ ...latest, superseded: true });
    expect(operations).toEqual(latestBrake ? ['accounts', 'record'] : ['record']);
    expect(await safety.storage.get('report')).toEqual(latest);
    expect(await rpc(env.SAFETY, 'global', 'status')).toMatchObject({ brake: latestBrake });
  });
}

for (const failure of ['enqueue', 'acknowledgement']) {
  it(`finishes cost-brake recovery after failed ${failure} and a cold monitor restart`, async () => {
    const env = await recoverySetup();
    const first = vi.spyOn(env.ACCOUNTS.get('a'), 'dispatch');
    const safety = env.SAFETY.get('global');
    const account = env.ACCOUNTS.get('b'); const dispatch = account.dispatch.bind(account);
    const remove = safety.storage.delete.bind(safety.storage);
    const fault = failure === 'enqueue' ? vi.spyOn(account, 'dispatch').mockImplementation(async (tx, args) => {
      if (args.op === 'resume-cost-jobs') throw new Error('account unavailable');
      return dispatch(tx, args);
    }) : vi.spyOn(safety.storage, 'delete').mockImplementation(async key => {
      if (key === 'resume:b') throw new Error('acknowledgement unavailable');
      return remove(key);
    });
    await expect(runCostMonitor(env)).rejects.toMatchObject({ status: 500 });
    expect((await rpc(env.SAFETY, 'global', 'status')).brake).toBe(false);
    expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items.map(item => item.account)).toEqual(['b', 'c']);
    fault.mockRestore();
    env.SAFETY.objects.set('global', new SafetyDO({ storage: safety.storage }, env));
    expect((await runCostMonitor(env)).brake).toBe(false);
    expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items).toEqual([]);
    expect(first.mock.calls.filter(([, args]) => args.op === 'resume-cost-jobs')).toHaveLength(1);
    for (const name of ['a', 'b', 'c']) {
      const object = env.ACCOUNTS.get(name);
      expect(await object.storage.get('wake:cost_brake')).toBeDefined();
      await object.alarm();
      expect(await rpc(env.JOBS, `${name}:j`, 'status')).toMatchObject({ paused: null });
      expect((await rpc(env.ACCOUNTS, name, 'account')).job_runtime.j.paused).toBe(null);
    }
    first.mockClear(); await runCostMonitor(env);
    expect(first.mock.calls.filter(([, args]) => args.op === 'resume-cost-jobs')).toEqual([]);
  });
}

it('commits a healthy report and its recovery scan atomically', async () => {
  const env = await recoverySetup(); const safety = env.SAFETY.get('global');
  const put = safety.storage.put.bind(safety.storage);
  const fault = vi.spyOn(safety.storage, 'put').mockImplementation(async (key, value) => {
    if (key === 'recovery') throw new Error('storage unavailable');
    return put(key, value);
  });
  await expect(runCostMonitor(env)).rejects.toMatchObject({ status: 500 });
  expect((await rpc(env.SAFETY, 'global', 'status')).brake).toBe(true);
  expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items).toEqual([]);
  expect(await safety.storage.get('recovery')).toBeUndefined();
  fault.mockRestore();
  expect((await runCostMonitor(env)).brake).toBe(false);
  expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items).toEqual([]);
});

it('retains a newer recovery when an earlier monitor acknowledges late', async () => {
  const env = await recoverySetup();
  const safety = (op, args) => rpc(env.SAFETY, 'global', op, args);
  const record = brake => safety('record', { report: { checked_at: Date.now(), brake } });
  await record(false);
  const older = (await safety('resume-accounts')).items[0];
  await record(true); await record(false);
  const newer = (await safety('resume-accounts')).items[0];
  expect(newer.version).not.toBe(older.version);
  await safety('resumed-account', older);
  expect((await safety('resume-accounts')).items[0]).toEqual(newer);
  await safety('resumed-account', newer);
  expect((await safety('resume-accounts')).items.map(item => item.account)).toEqual(['b', 'c']);
});

it('recovers from stale or malformed reports and leaves pending work through a new brake', async () => {
  const env = await recoverySetup();
  const safety = (op, args) => rpc(env.SAFETY, 'global', op, args);
  await safety('record', { report: { brake: false } });
  expect(await safety('status')).toMatchObject({ brake: true, stale: true });
  await safety('record', { report: { checked_at: Date.now(), brake: false } });
  const pending = (await safety('resume-accounts')).items;
  expect(pending).toHaveLength(3);
  await safety('record', { report: { checked_at: Date.now(), brake: true } });
  expect((await safety('resume-accounts')).items).toEqual(pending);
  await safety('record', { report: { checked_at: Date.now(), brake: false } });
  await vi.advanceTimersByTimeAsync(37 * 3600000);
  expect(await safety('status')).toMatchObject({ brake: true, stale: true });
  expect((await runCostMonitor(env)).brake).toBe(false);
  expect((await safety('resume-accounts')).items).toEqual([]);
});

async function largeRegistry() {
  const env = await recoverySetup();
  const safety = env.SAFETY.get('global');
  for (const key of [...safety.storage.rows.keys()]) if (key.startsWith('account:')) await safety.storage.delete(key);
  const names = Array.from({ length: 1001 }, (_, index) => `a${String(index).padStart(4, '0')}`);
  for (const account of names) await safety.storage.put(`account:${account}`, { account });
  const calls = { metrics: [], maintenance: [], resumed: [] }; let failure;
  env.ACCOUNTS = { idFromName: id => id, get: account => ({ fetch: async request => {
    const { op, period } = await request.json();
    if (failure?.account === account && failure.op === op) return Response.json({ error: 'Account unavailable', code: 'unavailable' }, { status: 503 });
    if (op === 'metrics') { calls.metrics.push([account, period]); return Response.json({ spent_microdollars: 100, estimated_cost_microdollars: 50 }); }
    if (op === 'maintenance') calls.maintenance.push(account);
    else if (op === 'resume-cost-jobs') calls.resumed.push(account);
    return Response.json({});
  } }) };
  return { env, safety, names, calls, fail: value => { failure = value; } };
}

it('reconciles and resumes every account beyond the original 1,000-account limit', async () => {
  const { env, calls, names } = await largeRegistry();
  const report = await runCostMonitor(env);
  expect(report).toMatchObject({ brake: false, revenue_microdollars: 100100, estimated_microdollars: 50050 });
  expect(calls.metrics).toEqual(names.map(account => [account, '2026-11-15']));
  expect(calls.maintenance).toEqual(names); expect(calls.resumed).toEqual(names);
  expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items).toEqual([]);
});

it('fails closed when reconciliation loses an account on a later registry page', async () => {
  const { env, calls, fail } = await largeRegistry();
  fail({ account: 'a0101', op: 'metrics' });
  expect((await runCostMonitor(env)).brake).toBe(true);
  expect(calls.metrics).toHaveLength(101); expect(calls.resumed).toEqual([]);
  fail(null);
  expect((await runCostMonitor(env)).brake).toBe(false);
  expect(calls.resumed).toHaveLength(1001);
});

for (const failure of ['enqueue', 'acknowledgement']) {
  it(`recovers a later-page ${failure} failure after a cold restart without repeating acknowledged accounts`, async () => {
    const { env, safety, names, calls, fail } = await largeRegistry();
    let fault;
    if (failure === 'enqueue') fail({ account: 'a0101', op: 'resume-cost-jobs' });
    else {
      const remove = safety.storage.delete.bind(safety.storage);
      fault = vi.spyOn(safety.storage, 'delete').mockImplementation(async key => {
        if (key === 'resume:a0101') throw new Error('Acknowledgement lost');
        return remove(key);
      });
    }
    await expect(runCostMonitor(env)).rejects.toMatchObject({ status: failure === 'enqueue' ? 503 : 500 });
    expect(await safety.storage.get('recovery')).toMatchObject({ cursor: 'account:a0199' });
    expect(await safety.storage.get('resume:a0101')).toBeDefined();
    fail(null); fault?.mockRestore();
    env.SAFETY.objects.set('global', new SafetyDO({ storage: safety.storage }, env));
    expect((await runCostMonitor(env)).brake).toBe(false);
    expect([...new Set(calls.resumed)]).toEqual(names);
    const expected = [...names]; if (failure === 'acknowledgement') expected.splice(102, 0, 'a0101');
    expect(calls.resumed).toEqual(expected);
    expect(await safety.storage.get('recovery')).toBeUndefined();
    expect((await rpc(env.SAFETY, 'global', 'resume-accounts')).items).toEqual([]);
  });
}
