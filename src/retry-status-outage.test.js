import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { JobDO } from './durable-objects/job-do.js';
import { DbaLinkDO } from './durable-objects/dba-link-do.js';
import { namespace } from '../test-utils/storage.js';
import { fakeDbaIssuer, dbaObjects } from '../test-utils/dba-issuer.js';
import { rpc } from './rpc/rpc.js';
import { price, passesFloor, PRICES, floorCost } from './utils/pricing.js';
import { COST_POLICY, worstCaseCost } from './utils/cost-policy.js';
import { consume } from './executor/consumer.js';
import { dbaStatusRevoked, DBA_FETCH_TIMEOUT_MS } from './services/dba-issuer.js';

const ORIGIN = 'https://cronly.org';
const job = { action: 'act', cron: null, enabled: true };
let env, dba;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
async function send(method, path, body, device) {
  const headers = device ? await device.headers(method, ORIGIN + path) : { Authorization: 'LocalDev alice' };
  const response = await worker.fetch(new Request(ORIGIN + path, { method, headers: { ...headers, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  return { status: response.status, body: await response.json() };
}
const creator = async (cap = 1) => dba.device({ acct: 'dba_alice', grants: [{ actions: ['cronly:change', 'cronly:run'], limits: { spend_usd_per_month: cap } }] });
const launch = (name, id, trigger = 'schedule') => rpc(env.JOBS, `alice:${name}`, 'start', { id, trigger, scheduled_at: new Date().toISOString(), input: {} });
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-29T12:00:00Z'));
  dba = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  env = { ENVIRONMENT: 'local', APP_ORIGIN: ORIGIN, DBA_ISSUER: dba.issuer, RUN_QUEUE: { send: vi.fn(async () => {}) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); Object.assign(env, dbaObjects(env));
  await account('init', { account: 'alice' }); await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await account('dba-link-set', { dba_account: 'dba_alice', subject: 'dba_alice', issuer: dba.issuer });
  await account('deposit', { id: 'fund', amount: 1000000 });
  await account('mutate', { account: 'alice', id: 'action', operations: [{ kind: 'actions', name: 'act', value: { url: 'https://example.com/' } }] });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('unattended DBA creator checks are bounded and prepaid (B11 J5 retry-cost audit)', () => {
  it('prices unattended DBA runs and hooks at the lowest integer covering two bounded status waits', () => {
    const o = { dba: true, unattended: true };
    for (const op of ['run', 'hook']) for (const action of [{ type: 'http' }, { type: 'javascript', cpu_ms: 50, subrequests: 3 }]) expect(passesFloor(op, action, o)).toBe(true);
    expect((price('run', {}, o) - 1) * COST_POLICY.revenueKept).toBeLessThan(floorCost('run', {}, o, price('run', {}, o) - 1));
    expect(price('run', {}, o)).toBe(price('run', {}, { dba: true }) + PRICES.dbaUnattendedCheck);
    expect(worstCaseCost('run', {}, o) - worstCaseCost('run', {}, { dba: true })).toBeGreaterThanOrEqual(2 * (DBA_FETCH_TIMEOUT_MS / 1000) * COST_POLICY.doSecond);
    // Foreground (Worker-verified) requests keep their price.
    expect(price('run', {}, { dba: true })).toBe(PRICES.run + PRICES.dbaRequest);
  });

  it('bounds every DBA status fetch with a timeout', async () => {
    const seen = [];
    vi.stubGlobal('fetch', async (url, init) => { seen.push(init?.signal); throw new Error('provider unavailable'); });
    await expect(dbaStatusRevoked(env, { uri: `${dba.issuer}/status/timeout-check`, idx: 3 })).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    for (const signal of seen) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('settles a retry during a DBA outage as one paid failure instead of unpaid redelivery', async () => {
    const device = await creator();
    expect((await send('PUT', '/api/jobs/one', { ...job, retries: 1 }, device)).status).toBe(200);
    env.OUTBOUND_FETCH = vi.fn(async () => new Response('failed', { status: 500 }));
    await launch('one', 'parent');
    expect(env.RUN_QUEUE.send).toHaveBeenCalledTimes(1);
    const before = (await account('account')).balance_microdollars;
    // DBA goes down after the first run was dispatched (past the status cache, within the hold).
    vi.setSystemTime(Date.now() + 90000);
    vi.stubGlobal('fetch', async () => { throw new Error('provider unavailable'); });
    const message = { body: env.RUN_QUEUE.send.mock.calls[0][0], ack: vi.fn(), retry: vi.fn() };
    await consume(message, env, {});
    expect(message.ack).toHaveBeenCalled();
    expect(env.OUTBOUND_FETCH).toHaveBeenCalledOnce();
    expect(env.RUN_QUEUE.send).toHaveBeenCalledTimes(1); // the retry never reached customer HTTP
    expect(await rpc(env.JOBS, 'alice:one', 'run', { id: 'parent:retry' })).toMatchObject({ status: 'failure' });
    const runs = (await account('list', { prefix: 'receipt:' })).items.filter(row => row.kind === 'run');
    expect(runs).toHaveLength(2);
    // The first run's hold and the retry's paid failure: two unattended DBA run prices, nothing unpaid.
    expect((await account('account')).balance_microdollars).toBe(before - 2 * price('run', {}, { dba: true, unattended: true }));
  });
});
