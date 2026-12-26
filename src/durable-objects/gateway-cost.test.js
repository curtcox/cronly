import { afterEach, expect, it, vi } from 'vitest';
import { OutboundGateway } from '../platform.js';
import { AccountDO } from './account-do.js';
import { JobDO } from './job-do.js';
import { SafetyDO } from './safety-do.js';
import { namespace } from '../../test-utils/storage.js';
import { installSandbox, withFakeTimers } from '../../test-utils/sandbox.js';
import { fireDueAlarm, meter } from '../../test-utils/usage.js';
import { rpc } from '../rpc/rpc.js';
import { consume } from '../executor/consumer.js';
import { COST_POLICY } from '../utils/cost-policy.js';
import { PRICES } from '../utils/pricing.js';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

/** What a whole JavaScript run is billed when its code makes `count` requests, each to another host. */
async function measure({ count, hold, trigger, together = false, before = 0 }) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
  const usage = { writes: 0, requests: 0, reads: 0, workerRequests: 0 }; const messages = [];
  const env = { ENVIRONMENT: 'local', TOKEN_SIGNING_KEY: 'test', RUN_QUEUE: { send: async body => messages.push(body) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env); env.SAFETY = namespace(SafetyDO, env);
  for (const ns of [env.ACCOUNTS, env.JOBS, env.SAFETY]) meter(ns, usage);
  await rpc(env.SAFETY, 'global', 'record', { report: { checked_at: Date.now(), brake: false } });
  const account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args);
  await account('init', { account: 'a' }); await account('deposit', { id: 'fund', amount: 100000 });
  const source = `export default () => 1;${hold === 'standalone' ? `/*${'x'.repeat(9000)}*/` : ''}`;
  await account('mutate', { account: 'a', id: 'defs', operations: [
    { kind: 'actions', name: 'js', value: { type: 'javascript', source, cpu_ms: 100, subrequests: 50 } },
    { kind: 'jobs', name: 'j', value: { action: 'js', cron: '* * * * *' } }
  ] });
  await account('sync-jobs');
  const objects = [env.JOBS.get('a:j'), env.ACCOUNTS.get('a')]; const [job, owner] = objects;
  // Requests another run made just before, which leave some of a write's requests unused.
  for (let index = 0; index < before; index++) await account('destination-request', { host: `before-${index}.example.com` });
  expect((await owner.meter().ensure('a', 50000)).ok).toBe(true);
  const gateway = new OutboundGateway(); Object.assign(gateway, { env, ctx: { props: { account: 'a' } } });
  vi.stubGlobal('fetch', async () => {
    // Slow answers: alarms that come due during the run fire in it.
    if (!together) vi.setSystemTime(Date.now() + 1000);
    for (const object of objects) await fireDueAlarm(object, usage);
    return new Response('ok');
  });
  const ctx = installSandbox(env, async request => {
    const { capability } = await request.json();
    const call = async index => {
      const headers = { 'x-cronly-capability': capability };
      const response = await gateway.fetch(new Request(`https://host-${index}.example.com/`, { headers }));
      expect(response.status).toBe(200);
    };
    if (together) await Promise.all(Array.from({ length: count }, (_, index) => call(index)));
    else for (let index = 0; index < count; index++) await call(index);
    return Response.json({ status: 'success', value_text: '1' });
  });
  await owner.storage.deleteAlarm();
  Object.assign(usage, { writes: 0, requests: 0, reads: 0 });
  if (trigger === 'schedule') {
    vi.setSystemTime(job.storage.alarm); await fireDueAlarm(job, usage);
  } else await rpc(env.JOBS, 'a:j', 'start', { id: 'r', input: {}, trigger });
  expect(messages).toHaveLength(1);
  const [message] = messages;
  await withFakeTimers(vi, consume({ body: message, ack() {} }, env, ctx));
  vi.setSystemTime(Date.now() + 120000); await fireDueAlarm(owner, usage);
  const measured = { ...usage };
  expect(await rpc(env.JOBS, 'a:j', 'run', { id: message.id })).toMatchObject({ status: 'success', subrequests: count });
  return measured;
}
// The policy's estimate for the gateway's own Worker: verifying the capability and copying the request.
const GATEWAY_CPU_MS = 5;

for (const hold of ['compact', 'standalone']) for (const trigger of ['schedule', 'manual']) {
  for (const together of [false, true]) for (const before of [0, 3]) {
    it(`bounds gateway requests of a ${hold}/${trigger} run, ${together ? 'together' : 'in turn'}, after ${before} others`, async () => {
      const run = options => measure({ hold, trigger, together, before, ...options });
      const idle = await run({ count: 0 });
      for (const count of [1, 3, 4, 6, 7, 12, 13, 50]) {
        const used = await run({ count });
        const extra = { writes: used.writes - idle.writes, requests: used.requests - idle.requests, reads: used.reads - idle.reads };
        // One write counts the request on its hold; one more admits six requests to their hosts.
        expect(extra.requests, `${count}`).toBe(count);
        expect(extra.writes, `${count}`).toBeLessThanOrEqual(count + Math.ceil(count / 6));
        // The base run pays for the part of the last admitting write that its requests leave unused.
        const allowed = COST_POLICY.runRowWrites + count * 7 / 6;
        expect(used.writes, `${count}`).toBeLessThanOrEqual(allowed);
        if (count % 6) continue;
        const cost = extra.writes * COST_POLICY.rowWritten + extra.requests * COST_POLICY.doRequest + extra.reads * COST_POLICY.rowRead +
          count * (COST_POLICY.workerRequest + GATEWAY_CPU_MS * COST_POLICY.workerCpuMs);
        expect(cost / count, `${count}`).toBeLessThanOrEqual(COST_POLICY.jsSubrequest);
      }
    });
  }
}

it('prices an allowed subrequest at the lowest integer above its floor', () => {
  const floor = COST_POLICY.minimumMargin * COST_POLICY.jsSubrequest;
  // Each µ$ charged also carries its share of a settlement with tally.
  const kept = price => price * (COST_POLICY.revenueKept - COST_POLICY.minimumMargin * COST_POLICY.tallySettlement / COST_POLICY.tallySettleAmount);
  expect(kept(PRICES.jsSubrequest)).toBeGreaterThanOrEqual(floor);
  expect(kept(PRICES.jsSubrequest - 1)).toBeLessThan(floor);
});
