import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { JobDO } from './durable-objects/job-do.js';
import { DbaLinkDO } from './durable-objects/dba-link-do.js';
import { namespace } from '../test-utils/storage.js';
import { fakeDbaIssuer, dbaObjects } from '../test-utils/dba-issuer.js';
import { rpc } from './rpc/rpc.js';
import { price } from './utils/pricing.js';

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

describe('recurring delegated work (B11 J5)', () => {
  it.each(['schedule', 'webhook'])('attributes %s costs across jobs to the same creator cap', async trigger => {
    const amount = price(trigger === 'webhook' ? 'hook' : 'run', {}, { dba: true, unattended: true });
    const device = await creator((2 * price('change') + amount + 10) / 1e6);
    for (const name of ['one', 'two']) expect((await send('PUT', `/api/jobs/${name}`, job, device)).status).toBe(200);
    const config = await account('config'); expect(config.jobs.one.creator_key_id).toBe(device.payload.cid);
    const first = await launch('one', 'first', trigger);
    expect(first.reserved_microdollars).toBe(amount);
    await account('settle', { id: 'first', actual: amount });
    await expect(launch('two', 'second')).rejects.toMatchObject({ code: 'key_budget_month' });
    expect(env.RUN_QUEUE.send).toHaveBeenCalledTimes(1);
    expect((await account('dba-summary', { credentials: [device.payload.cid] })).spent_month_by_credential[device.payload.cid]).toBe(2 * price('change') + amount);
    expect((await rpc(env.JOBS, 'alice:two', 'status')).paused).toBe('key_budget_month');
  });
  it('ignores forged provenance, and only an account session can adopt a job permanently', async () => {
    const device = await creator();
    expect((await send('PUT', '/api/jobs/one', { ...job, creator_key_id: 'forged' }, device)).status).toBe(200);
    expect((await send('PUT', '/api/jobs/one', { ...job, creator_key_id: null }, device)).status).toBe(200);
    expect((await account('config')).jobs.one.creator_key_id).toBe(device.payload.cid);
    const session = await dba.device({ acct: 'dba_alice', grants: [{ actions: ['cronly:session'] }] });
    expect((await send('POST', '/api/jobs/one/adopt', {}, session)).status).toBe(403);
    expect((await send('POST', '/api/jobs/one/adopt', {})).status).toBe(200);
    expect((await account('config')).jobs.one.creator_key_id).toBeNull();
  });
  it('quotes the saved creator fee and charges a provider outage without customer execution', async () => {
    const device = await creator();
    expect((await send('PUT', '/api/jobs/one', job, device)).status).toBe(200);
    const maximum = price('run', {}, { dba: true, unattended: true });
    const storage = env.ACCOUNTS.get('alice').storage;
    expect(await storage.get('def:jobs:one')).not.toHaveProperty('max_run_microdollars');
    await rpc(env.JOBS, 'alice:one', 'wake', { force: true });
    expect((await rpc(env.JOBS, 'alice:one', 'status')).job).not.toHaveProperty('max_run_microdollars');
    expect((await send('GET', '/api/jobs/one')).body.value.max_run_microdollars).toBe(maximum);
    expect((await send('GET', '/api/quote?op=run&job=one')).body.quote_microdollars).toBe(maximum);
    vi.setSystemTime(Date.now() + 600000);
    vi.stubGlobal('fetch', async () => { throw new Error('provider unavailable'); });
    const before = (await account('account')).balance_microdollars;
    await launch('one', 'outage');
    expect(env.RUN_QUEUE.send).not.toHaveBeenCalled();
    expect((await account('account')).balance_microdollars).toBe(before - maximum);
    expect((await rpc(env.JOBS, 'alice:one', 'run', { id: 'outage' })).status).toBe('failure');
  });
  it('stops a revoked creator before enqueueing and releases the refused hold', async () => {
    const device = await creator();
    expect((await send('PUT', '/api/jobs/one', job, device)).status).toBe(200);
    const event = await dba.signEvent({ type: 'credentials.revoked', credentials: [{ cid: device.payload.cid, jti: device.payload.jti, exp: device.payload.exp, revoked_at: Date.now() / 1000, status: device.payload.status.status_list }] });
    expect((await worker.fetch(new Request(ORIGIN + '/api/dba/events', { method: 'POST', body: event }), env)).status).toBe(204);
    await expect(launch('one', 'revoked')).rejects.toMatchObject({ code: 'invalid_auth' });
    expect(env.RUN_QUEUE.send).not.toHaveBeenCalled();
    expect((await account('account')).held_microdollars).toBe(0);
    expect((await rpc(env.JOBS, 'alice:one', 'status')).paused).toBe('invalid_auth');
  });
  it('stops an expired creator without spending or enqueueing', async () => {
    const device = await creator(); expect((await send('PUT', '/api/jobs/one', job, device)).status).toBe(200);
    const before = (await account('account')).balance_microdollars;
    vi.setSystemTime(Date.now() + 3601000);
    await expect(launch('one', 'expired')).rejects.toMatchObject({ code: 'invalid_auth' });
    expect((await account('account')).balance_microdollars).toBe(before);
    expect(env.RUN_QUEUE.send).not.toHaveBeenCalled();
  });
});
