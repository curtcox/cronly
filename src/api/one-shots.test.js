import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { passesFloor, price } from '../utils/pricing.js';
import { canonicalJson } from '../utils/records.js';
import { digest } from '../utils/crypto.js';

let env, messages, account, object, at;
const api = async (method, path = '', body, token = 'once-1', owner = 'a') => {
  const res = await worker.fetch(new Request(`https://cronly.org/api/jobs/j/once${path}`, { method, headers: { Authorization: `LocalDev ${owner}`, ...(token ? { 'Idempotency-Key': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }), env);
  return { status: res.status, ...await res.json() };
};
const create = async (body = { at, input: { case: 'private' } }, token) => {
  const quote = await api('POST', '?dry_run=1', body, token);
  if (quote.status !== 200) return quote;
  return api('POST', '', { ...body, definition_hash: quote.definition_hash, execution_limit_microdollars: quote.execution_quote_microdollars }, token);
};
const cold = () => { object = new JobDO({ storage: object.storage, blockConcurrencyWhile: fn => fn() }, env); env.JOBS.objects.set('a:j', object); };
beforeEach(async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
  messages = []; env = { ENVIRONMENT: 'local', RUN_QUEUE: { send: async value => messages.push(value) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args);
  await account('init', { account: 'a' }); await account('deposit', { id: 'fund', amount: 100000 });
  await account('mutate', { account: 'a', id: 'defs', operations: [
    { kind: 'actions', name: 'ping', value: { url: 'https://example.com', body: '{{input.case}}', method: 'POST' } },
    { kind: 'jobs', name: 'j', value: { action: 'ping', cron: null, enabled: true, retries: 2 } },
  ] });
  await account('sync-jobs'); object = env.JOBS.get('a:j');
  at = new Date(Date.now() + 3600000).toISOString();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('quotes without storing, then durably schedules once without leaking input', async () => {
  const before = await object.storage.list({});
  expect(await api('POST', '?dry_run=1', { at, input: { case: 'private' } }, null)).toMatchObject({ status: 200, quote_microdollars: price('one_shot'), execution_quote_microdollars: price('run'), cost_microdollars: 0 });
  expect(await object.storage.list({})).toEqual(before);
  const created = await create(); expect(created).toMatchObject({ status: 200, cost_microdollars: price('one_shot'), once: { at: Date.parse(at), state: 'scheduled' } });
  expect(created.once).not.toHaveProperty('input'); expect(await object.storage.getAlarm()).toBe(Date.parse(at));
  expect((await create()).once).toEqual(created.once);
  expect((await create({ at, input: { case: 'changed' } })).status).toBe(409);
  expect((await api('GET')).items).toEqual([created.once]);
  expect(await api('GET', `/${created.once.id}`, undefined, undefined, 'other')).toMatchObject({ status: 404 });
  cold(); vi.setSystemTime(Date.parse(at) - 1); await object.alarm(); expect(messages).toEqual([]);
  vi.setSystemTime(Date.parse(at)); await object.alarm(); await object.alarm();
  expect(messages).toHaveLength(1);
  expect(await api('GET', `/${created.once.id}`)).toMatchObject({ once: { state: 'dispatched', run_id: messages[0].id } });
  const execution = await account('claim-run', { id: messages[0].id });
  expect(execution.input).toEqual({ case: 'private' });
  expect(await account('claim-run', { id: messages[0].id })).toEqual({ duplicate: true });
  await rpc(env.JOBS, 'a:j', 'result', { id: messages[0].id, result: { status: 'failure' } });
  expect(messages).toHaveLength(1); // A one-shot never inherits the job's automatic retries.
  expect(passesFloor('one_shot', {}, { dba: 6 })).toBe(true);
});

it('cancels before dispatch, survives restart and never resurrects on a create replay', async () => {
  const { once } = await create();
  expect(await api('DELETE', `/${once.id}?dry_run=1`)).toMatchObject({ quote_microdollars: price('one_shot'), cost_microdollars: 0 });
  expect(await api('DELETE', `/${once.id}`)).toMatchObject({ once: { state: 'cancelled' } });
  expect(await api('DELETE', `/${once.id}`)).toMatchObject({ cost_microdollars: 0 });
  expect(await create()).toMatchObject({ once: { state: 'cancelled' } });
  cold(); vi.setSystemTime(Date.parse(at)); await object.alarm(); expect(messages).toEqual([]);
});

it('reports cancellation as too late after the durable dispatch claim', async () => {
  const { once } = await create();
  vi.setSystemTime(Date.parse(at)); await object.alarm();
  expect(await api('DELETE', `/${once.id}`)).toMatchObject({ status: 409, code: 'already_dispatched' });
});

it('recovers lost queue replies using the same paid run and rejects cancellation during recovery', async () => {
  const { once } = await create(); vi.setSystemTime(Date.parse(at));
  const fault = vi.spyOn(env.RUN_QUEUE, 'send').mockImplementationOnce(async value => { messages.push(value); throw new Error('reply lost'); });
  await object.alarm(); fault.mockRestore(); cold();
  expect(await api('DELETE', `/${once.id}`)).toMatchObject({ status: 409 });
  vi.setSystemTime(Date.now() + 60000); await object.alarm();
  expect(new Set(messages.map(m => m.id)).size).toBe(1);
  const holds = (await account('account')).held_microdollars;
  expect(holds).toBe(price('run'));
  expect((await api('GET', `/${once.id}`)).once.state).toBe('dispatched');
});

for (const change of ['action', 'disabled', 'deleted', 'job settings']) it(`refuses a scheduled run after ${change} changes`, async () => {
  const { once } = await create();
  const job = (await account('config')).jobs.j;
  await account('mutate', { account: 'a', id: 'edit', operations: change === 'action'
    ? [{ kind: 'actions', name: 'ping', value: { url: 'https://example.com/changed' } }]
    : [{ kind: 'jobs', name: 'j', ...(change === 'deleted' ? { delete: true } : { value: { ...job, ...(change === 'disabled' ? { enabled: false } : { budget: { day: 100 } }) } }) }] });
  await account('sync-jobs');
  vi.setSystemTime(Date.parse(at)); await object.alarm();
  expect(messages).toEqual([]);
  expect((await api('GET', `/${once.id}`)).once.state).toBe('refused');
  expect((await account('account')).held_microdollars).toBe(0);
});

it('rejects malformed dates, excess input, missing idempotency and past/horizon timestamps', async () => {
  for (const bad of ['2026-12-02T12:00:00', '2026-02-30T12:00:00Z', '2026-12-02T11:00:00Z', '2027-12-02T12:00:00Z']) expect((await create({ at: bad })).status).toBe(400);
  expect((await api('POST', '', { at }, null)).status).toBe(400);
  expect((await create({ at, input: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`field${i}`, 'é'.repeat(2000)])) })).status).toBe(413);
  expect((await create({ at, input: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`field${i}`, 'é'.repeat(1000)])) })).status).toBe(400);
  expect(messages).toEqual([]); expect((await object.storage.list({ prefix: 'once:' })).size).toBe(0);
});

it('recovers a lost post-charge schedule write without charging again', async () => {
  const before = (await account('account')).balance_microdollars;
  const put = object.storage.put.bind(object.storage);
  const fault = vi.spyOn(object.storage, 'put').mockImplementationOnce(async (k, value) => {
    if (typeof k === 'string' && k.startsWith('once:')) throw new Error('write failed');
    return put(k, value);
  });
  expect((await create()).status).toBe(500); fault.mockRestore(); cold();
  expect((await create()).status).toBe(200);
  expect((await account('account')).balance_microdollars).toBe(before - price('one_shot'));
});

for (const reason of ['expired', 'budget']) it(`does not execute after the scheduling credential is ${reason}`, async () => {
  await account('create-key', { id: 'creator', hash: 'test', request_hash: 'test', name: 'creator', scopes: ['run'], daily_spend_microdollars: reason === 'budget' ? 100 : 10000, expires_at: Date.now() + (reason === 'expired' ? 60000 : 7200000) });
  const args = { id: 'scoped-one-shot-1', at: Date.parse(at), input: { case: 'private' }, key_id: 'creator' };
  const quote = await rpc(env.JOBS, 'a:j', 'once-create', { ...args, dry_run: true });
  await rpc(env.JOBS, 'a:j', 'once-create', { ...args, approved_definition: quote.definition_hash, execution_limit: quote.execution_quote_microdollars });
  vi.setSystemTime(Date.parse(at)); await object.alarm();
  expect(messages).toEqual([]); expect((await account('account')).held_microdollars).toBe(0);
  expect(await rpc(env.JOBS, 'a:j', 'once-read', { id: 'scoped-one-shot-1' })).toMatchObject({ once: { state: 'refused' } });
});

it('prunes terminal input/metadata after retention without allowing a past create to execute again', async () => {
  const { once } = await create(); await api('DELETE', `/${once.id}`);
  vi.setSystemTime(Date.now() + 31 * 86400000); await object.alarm();
  expect((await api('GET')).items).toEqual([]); expect((await create()).status).toBe(400);
  expect(messages).toEqual([]);
});

it('requires the reviewed definition and execution limit before charging', async () => {
  const body = { at, input: { case: 'private' } };
  const quote = await api('POST', '?dry_run=1', body);
  expect(await api('POST', '', body)).toMatchObject({ status: 409, code: 'quote_changed' });
  expect(await api('POST', '', { ...body, definition_hash: quote.definition_hash, execution_limit_microdollars: 0 })).toMatchObject({ status: 409, code: 'quote_changed' });
  await account('mutate', { account: 'a', id: 'changed', operations: [{ kind: 'actions', name: 'ping', value: { url: 'https://example.com/other' } }] });
  const before = (await account('account')).balance_microdollars;
  expect(await api('POST', '', { ...body, definition_hash: quote.definition_hash, execution_limit_microdollars: quote.execution_quote_microdollars })).toMatchObject({ status: 409, code: 'quote_changed' });
  expect((await account('account')).balance_microdollars).toBe(before);
  expect((await object.storage.list({ prefix: 'once:' })).size).toBe(0);
});

const readValue = async path => (await (await worker.fetch(new Request(`https://cronly.org/api/${path}`, { headers: { Authorization: 'LocalDev a' } }), env)).json()).value;
// Jobs saved before 2026-12-20 still store the maximum price that reads now derive.
const storeLegacyPrice = async () => {
  const { storage } = env.ACCOUNTS.objects.get('a');
  const job = { ...await storage.get('def:jobs:j'), max_run_microdollars: 85 };
  await storage.put('def:jobs:j', job);
  return digest(canonicalJson({ job, action: await storage.get('def:actions:ping') }));
};

for (const legacy of [false, true]) it(`lets a client compute the definition hash from what it read${legacy ? ' of a job with a stored price' : ''}`, async () => {
  if (legacy) await storeLegacyPrice();
  const { max_run_microdollars, ...job } = await readValue('jobs/j');
  expect(max_run_microdollars).toBeGreaterThan(0);
  const expected = await digest(canonicalJson({ job, action: await readValue('actions/ping') }));
  expect(await api('POST', '?dry_run=1', { at, input: { case: 'private' } })).toMatchObject({ status: 200, definition_hash: expected });
});

for (const changed of [false, true]) it(`${changed ? 'refuses' : 'still runs'} a one-shot that pinned a stored price${changed ? ' after its action changed' : ''}`, async () => {
  const { once } = await create();
  const definition_hash = await storeLegacyPrice(), row = await object.storage.get(`once:${once.id}`);
  expect(definition_hash).not.toBe(row.definition_hash);
  await object.storage.put(`once:${once.id}`, { ...row, definition_hash });
  if (changed) await account('mutate', { account: 'a', id: 'changed', operations: [{ kind: 'actions', name: 'ping', value: { url: 'https://example.com/other' } }] });
  vi.setSystemTime(Date.parse(at)); await object.alarm();
  expect(messages).toHaveLength(changed ? 0 : 1);
  expect(await api('GET', `/${once.id}`)).toMatchObject({ once: { state: changed ? 'refused' : 'dispatched' } });
});

it('bounds uncertain dispatch recovery and stops polling after needs_attention', async () => {
  const { once } = await create();
  vi.spyOn(object, 'start').mockRejectedValue(new Error('private infrastructure detail'));
  vi.setSystemTime(Date.parse(at));
  for (let i = 0; i < 5; i++) { await object.alarm(); vi.setSystemTime(Date.now() + 60000); }
  expect(object.start).toHaveBeenCalledTimes(5);
  const metadata = await api('GET', `/${once.id}`);
  expect(metadata).toMatchObject({ once: { state: 'needs_attention' } });
  expect(JSON.stringify(metadata)).not.toContain('private infrastructure');
  await object.alarm(); expect(object.start).toHaveBeenCalledTimes(5);
});
