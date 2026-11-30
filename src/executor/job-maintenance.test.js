import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { beginJobAccess, finishJobAccess, retireJobAccess } from './job-coordinator.js';
import { consumeJobMaintenance } from './job-maintenance.js';
import { COST_POLICY, worstCaseCost } from '../utils/cost-policy.js';
import { price } from '../utils/pricing.js';
let env, issuer, issued, object, messages, due, renewCalls, revokeCalls;
const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const access = () => ({ aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }], lifetime_seconds: 3600 });
const view = () => call('job-dba-status', { name: 'nightly' });
const message = body => ({ body, ack: vi.fn(), retry: vi.fn() });
async function enroll(id = 'start') {
  await beginJobAccess(env, 'alice', 'nightly', { id, access: access() });
  await finishJobAccess(env, 'alice', 'nightly', { id: `${id}-finish` });
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-01-31T23:30:00Z'));
  issuer = await fakeDbaIssuer(); messages = []; renewCalls = 0; revokeCalls = 0;
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'maintenance-master', RUN_QUEUE: { send: vi.fn(async body => { messages.push(body); }) }, JOBS: { idFromName: name => name, get: () => ({ fetch: async () => Response.json({}) }) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  env.JOB_DBA_FETCH = vi.fn(async (url, init) => {
    if (String(url).endsWith('/api/v1/enrollments')) {
      const { header, payload } = decodeJws(JSON.parse(init.body).request);
      issued = await issuer.issueForKey({ publicJwk: header.jwk, acct: payload.requested_account, aud: payload.aud, grants: payload.grants, lifetime: payload.lifetime_seconds });
      return Response.json({ enrollment_id: 'enr_12345678', approval_url: `${issuer.issuer}/approve.html#enr_ticket`, poll_url: `${issuer.issuer}/api/v1/enrollments/enr_12345678?poll_token=private-token`, interval: 5, expires_in: 900 });
    }
    if (String(url).includes('?poll_token=')) return Response.json({ status: 'approved', credential: issued.credential });
    if (String(url).endsWith('/renew')) {
      renewCalls++;
      const now = Math.floor(Date.now() / 1000);
      issued.payload = { ...issued.payload, jti: `${issued.payload.cid}.${Number(issued.payload.jti.split('.').at(-1)) + 1}`, iat: now, nbf: now, exp: now + 3600 };
      issued.credential = await issuer.signDevice(issued.payload);
      return Response.json({ credential: issued.credential });
    }
    if (String(url).endsWith('/self/revoke')) { revokeCalls++; return Response.json({ revoked: [issued.payload.cid], count: 1 }); }
    return issuer.fetch(url, init);
  });
  await call('init', { account: 'alice' }); await call('deposit', { id: 'fund', amount: 10000 });
  await call('dba-link-set', { dba_account: 'dba_alice', issuer: issuer.issuer }); await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await call('mutate', { account: 'alice', id: 'config', operations: [{ kind: 'actions', name: 'upload', value: { url: 'https://hashbin.org/api/content', headers: { Authorization: '{{dba.hashbin.org}}' } } }, { kind: 'jobs', name: 'nightly', value: { action: 'upload', cron: null } }] });
  await enroll(); object = env.ACCOUNTS.objects.get('alice'); await object.alarm(); due = (await view()).renew_at;
});
afterEach(() => vi.useRealTimers());
it('schedules two-thirds renewal, prepays before enqueue, and ignores completed redelivery', async () => {
  expect(due).toBe((issued.payload.iat + 2400) * 1000);
  vi.setSystemTime(due - 1); await object.alarm(); expect(messages).toHaveLength(0);
  const balance = (await call('account')).balance_microdollars;
  vi.setSystemTime(due); await object.alarm(); expect(messages).toHaveLength(1); expect(renewCalls).toBe(0);
  expect((await call('account')).balance_microdollars).toBe(balance - price('dba_job'));
  expect(JSON.stringify(messages[0])).not.toMatch(/credential|private_jwk|poll_token|proof/);
  const work = message(messages[0]); await consumeJobMaintenance(work, env);
  expect(work.ack).toHaveBeenCalledOnce(); expect(renewCalls).toBe(1); expect((await view()).renew_at).toBeGreaterThan(due);
  const after = (await call('account')).balance_microdollars;
  await consumeJobMaintenance(message(messages[0]), env);
  expect(renewCalls).toBe(1); expect((await call('account')).balance_microdollars).toBe(after);
});
it('pauses unfunded maintenance without enqueue or repeated empty-wallet charges', async () => {
  const balance = (await call('account')).balance_microdollars;
  await call('reserve', { id: 'spend-all', amount: balance, kind: 'run' }); await call('settle', { id: 'spend-all', actual: balance });
  vi.setSystemTime(due); await object.alarm(); await object.alarm();
  expect(messages).toHaveLength(0); expect(renewCalls).toBe(0); expect((await view()).maintenance_paused).toBe(true);
});
it('removes disabled jobs from renewal scheduling and resumes on explicit reenable', async () => {
  await call('toggle-job', { account: 'alice', name: 'nightly', id: 'disable', enabled: false });
  vi.setSystemTime(due); const balance = (await call('account')).balance_microdollars; await object.alarm();
  expect(messages).toHaveLength(0); expect((await call('account')).balance_microdollars).toBe(balance);
  await call('toggle-job', { account: 'alice', name: 'nightly', id: 'enable', enabled: true }); await object.alarm(); expect(messages).toHaveLength(1);
});
it('queues prepaid retirement when the job is deleted', async () => {
  await call('mutate', { account: 'alice', id: 'delete', operations: [{ kind: 'jobs', name: 'nightly', delete: true }] });
  expect((await view()).status).toBe('retiring'); const balance = (await call('account')).balance_microdollars;
  await object.alarm(); expect(messages).toHaveLength(1); expect(messages[0].task).toBe('retire');
  await consumeJobMaintenance(message(messages[0]), env);
  expect((await view()).status).toBe('retired'); expect(revokeCalls).toBe(1); expect(renewCalls).toBe(0);
  expect((await call('account')).balance_microdollars).toBe(balance);
});
it('queues retirement after unlink and does not need the cleared account link', async () => {
  await call('dba-unlink'); expect((await view()).status).toBe('retiring');
  await object.alarm(); await consumeJobMaintenance(message(messages[0]), env);
  expect((await view()).status).toBe('retired'); expect(revokeCalls).toBe(1); expect(renewCalls).toBe(0);
});
it('bounds an ambiguous Queue.send failure and retains the key for owner recovery', async () => {
  env.RUN_QUEUE.send.mockImplementation(async () => { throw new Error('lost queue reply'); });
  vi.setSystemTime(due); await object.alarm(); await object.alarm();
  expect(env.RUN_QUEUE.send).toHaveBeenCalledOnce(); expect((await view()).maintenance_paused).toBe(true); expect(renewCalls).toBe(0);
  expect((await object.storage.get('dba-job:nightly')).identity).toBeDefined();
});
it('watchdogs interrupted delivery and refuses a late queued task until owner recovery', async () => {
  vi.setSystemTime(due); await object.alarm(); expect(messages).toHaveLength(1);
  vi.setSystemTime(due + 11 * 60000); await object.alarm();
  expect((await view()).maintenance_paused).toBe(true);
  await consumeJobMaintenance(message(messages[0]), env); expect(renewCalls).toBe(0);
});
it('cannot use an old queued task against a replacement job identity', async () => {
  vi.setSystemTime(due); await object.alarm(); const old = messages[0];
  await retireJobAccess(env, 'alice', 'nightly'); await enroll('replacement');
  const balance = (await call('account')).balance_microdollars;
  await consumeJobMaintenance(message(old), env); expect(renewCalls).toBe(0); expect((await call('account')).balance_microdollars).toBe(balance);
});

it('watchdogs retirement interrupted between outbox claim and queue delivery', async () => {
  await call('mutate', { account: 'alice', id: 'delete-before-crash', operations: [{ kind: 'jobs', name: 'nightly', delete: true }] });
  // Simulate process death after the outbox transaction commits, before Queue.send.
  await object.storage.delete('dba-job-outbox:nightly');
  vi.setSystemTime(Date.now() + 11 * 60000); await object.alarm();
  expect((await view()).status).toBe('needs_attention'); expect(revokeCalls).toBe(0);
  expect((await object.storage.get('dba-job:nightly')).identity).toBeDefined();
});

it('fits the prepaid cost bound through month rollover, failed issuer attempts and four deliveries', async () => {
  let writes = 0, reads = 0, requests = 1; // one AccountDO alarm invocation
  for (const ns of [env.ACCOUNTS, env.DBA_LINKS, env.DBA_REVOCATIONS]) {
    for (const instance of ns.objects.values()) {
      const tx = instance.storage;
      for (const method of ['put', 'delete', 'setAlarm', 'deleteAlarm']) {
        const original = tx[method].bind(tx); tx[method] = async (...args) => { writes++; return original(...args); };
      }
      const get = tx.get.bind(tx); tx.get = async (...args) => { reads++; return get(...args); };
      const list = tx.list.bind(tx); tx.list = async (...args) => { const rows = await list(...args); reads += Math.max(1, rows.size); return rows; };
    }
    const get = ns.get.bind(ns); ns.get = id => ({ fetch: async request => { requests++; return get(id).fetch(request); } });
  }
  env.JOB_DBA_FETCH = vi.fn(async () => new Response('unavailable', { status: 503 }));
  vi.setSystemTime(due); await object.alarm();
  for (let delivery = 0; delivery < 4; delivery++) await consumeJobMaintenance(message(messages[0]), env);
  expect(env.JOB_DBA_FETCH).toHaveBeenCalledTimes(3);
  expect(writes).toBeLessThanOrEqual(40);
  const c = COST_POLICY;
  const accounted = writes * c.rowWritten + reads * c.rowRead + requests * c.doRequest + 12 * c.workerRequest + 15 * c.queueOperation + 100 * c.workerCpuMs + 25 * c.storageKBMonth + 0.5 * c.doSecond;
  expect(accounted).toBeLessThanOrEqual(worstCaseCost('dba_job'));
});
it('fits maximal broker/watch/index/outbox/watchdog storage in 25 KB-months', () => {
  const bytes = 20 * 1024 + 80 + 1024 + 256 + 256 + 1024 + 512;
  // Conservatively retain every small index for the whole 30-day credential lifetime,
  // its possible approval window and the global watch alarm's extra hour, in February.
  const months = (30 + 71 / 1440 + 1 / 24) / 28;
  expect(Math.ceil(bytes / 1024 * months)).toBeLessThanOrEqual(25);
});
