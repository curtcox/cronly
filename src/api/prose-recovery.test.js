import { afterEach, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../utils/rpc.js';
import { withProseAccess } from '../../test-utils/prose-access.js';
import { PRICES } from '../utils/pricing.js';
import { proseQuote } from '../services/llm.js';

afterEach(() => vi.useRealTimers());

async function setup(mode, failed = false) {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-16T12:00:00Z'));
  const output = {
    'to-cron': { cron: '0 9 * * 1-5', confidence: 0.95, alternatives: [] },
    ask: { answer: 'No jobs are configured.', citations: [] },
    change: { explanation: 'Set greeting', operations: [{ kind: 'variables', name: 'greeting', delete: false, value_json: '{"value":"hello"}' }] }
  }[mode];
  const env = { ENVIRONMENT: 'local', SECRETS_MASTER_KEY: 'prose-test-master-key-of-32-bytes!', LLM_FETCH: vi.fn(async () => Response.json({
    content: [{ type: 'text', text: failed ? 'invalid json' : JSON.stringify(output) }], stop_reason: 'end_turn'
  })) };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  const account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args);
  await account('init', { account: 'a' }); await account('deposit', { id: 'fund', amount: 5000000 });
  await withProseAccess(env, 'a');
  const id = 'prose:session:recover';
  const api = async () => {
    const response = await worker.fetch(new Request(`https://cronly.org/api/prose/${mode}`, {
      method: 'POST', headers: { Authorization: 'LocalDev a', 'Idempotency-Key': 'recover' }, body: JSON.stringify({ text: 'Help with my schedule' })
    }), env);
    return { status: response.status, ...await response.json() };
  };
  const cold = () => { const storage = env.ACCOUNTS.get('a').storage; env.ACCOUNTS.objects.set('a', new AccountDO({ storage }, env)); };
  return { env, account, api, cold, id };
}

for (const mode of ['to-cron', 'ask', 'change']) for (const failed of [false, true]) {
  it(`recovers a committed ${mode} ${failed ? 'failure' : 'success'} after a lost finalization response`, async () => {
    const { env, account, api, cold, id } = await setup(mode, failed);
    const object = env.ACCOUNTS.get('a'); const fetch = object.fetch.bind(object); let finishes = 0;
    const finish = vi.spyOn(object, 'fetch').mockImplementation(async request => {
      const { op } = await request.clone().json(); const response = await fetch(request);
      if (op === 'finish-prose' && response.ok) { finishes++; throw new Error('finalization response lost'); }
      return response;
    });
    expect((await api()).status).toBe(500);
    expect(finishes).toBe(1);
    const saved = await account('get', { key: `prose:${id}` });
    expect(Boolean(saved.response.failed)).toBe(failed);
    if (!failed) expect(saved.response).toMatchObject(mode === 'change' ? { operations: expect.any(Array) } : mode === 'ask' ? { answer: expect.any(String) } : { cron: '0 9 * * 1-5' });
    const balance = await account('account');
    finish.mockRestore(); cold();
    const recovered = await api();
    expect(recovered).toMatchObject({ status: failed ? 502 : 200, cost_microdollars: PRICES.proseBase });
    expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
    expect(await account('account')).toMatchObject({ balance_microdollars: balance.balance_microdollars, held_microdollars: 0 });
    expect((await account('list', { prefix: 'receipt:' })).items.filter(row => row.id === id)).toHaveLength(1);
    if (mode === 'change') expect((await account('config')).variables).toEqual({});
    // A contradictory late completion cannot rewrite the original response.
    expect(await account('finish-prose', { id, actual: proseQuote(mode), response: { failed: !failed } })).toEqual(saved.response);
  });
}

it('reports the settled charge when the hold expired before prose finalization', async () => {
  const { env, account, api, cold, id } = await setup('to-cron');
  const provider = env.LLM_FETCH.getMockImplementation();
  env.LLM_FETCH.mockImplementation(async (...args) => {
    vi.advanceTimersByTime(240001);
    await env.ACCOUNTS.get('a').alarm();
    return provider(...args);
  });
  const result = await api();
  expect(result).toMatchObject({ status: 200, cost_microdollars: proseQuote('to-cron') });
  const receipt = await account('get', { key: `receipt:${id}` });
  expect(result.cost_microdollars).toBe(receipt.charged);
  cold(); expect((await api()).cost_microdollars).toBe(receipt.charged);
  expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
});

it('rolls back settlement and response together if the final response cannot persist', async () => {
  const { env, account, api, id } = await setup('to-cron');
  const storage = env.ACCOUNTS.get('a').storage; const put = storage.put.bind(storage);
  const fault = vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
    if (key === `prose:${id}` && value.response) throw new Error('response unavailable');
    return put(key, value);
  });
  expect((await api()).status).toBe(500); fault.mockRestore();
  expect(await account('account')).toMatchObject({ balance_microdollars: 5000000 - 2 * PRICES.dbaJob, held_microdollars: proseQuote('to-cron') });
  expect(await storage.get(`receipt:${id}`)).toBeUndefined();
  expect((await api()).status).toBe(409);
  expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
});

for (const mode of ['ask', 'change']) {
  it(`leaves no prose hold when the ${mode} account snapshot cannot be read`, async () => {
    const { env, account, api, cold, id } = await setup(mode);
    const storage = env.ACCOUNTS.get('a').storage; const list = storage.list.bind(storage);
    const fault = vi.spyOn(storage, 'list').mockImplementation(async options => {
      if (options.prefix.startsWith('def:')) throw new Error('configuration unavailable');
      return list(options);
    });
    expect((await api()).status).toBe(500); fault.mockRestore();
    expect(await account('account')).toMatchObject({ balance_microdollars: 5000000 - 2 * PRICES.dbaJob, held_microdollars: 0 });
    expect(await storage.get(`prose:${id}`)).toBeUndefined();
    expect(env.LLM_FETCH).not.toHaveBeenCalled();
    cold(); expect((await api()).status).toBe(200);
    expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
  });
}

it('translates cron without reading unrelated account definitions', async () => {
  const { env, api } = await setup('to-cron');
  const storage = env.ACCOUNTS.get('a').storage; const list = storage.list.bind(storage);
  vi.spyOn(storage, 'list').mockImplementation(async options => {
    if (options.prefix.startsWith('def:')) throw new Error('configuration unavailable');
    return list(options);
  });
  expect(await api()).toMatchObject({ status: 200, cron: '0 9 * * 1-5' });
  expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
});

it('keeps a change proposal tied to the account snapshot taken with its reservation', async () => {
  const { env, account, api } = await setup('change');
  await account('mutate', { account: 'a', id: 'before', operations: [{ kind: 'variables', name: 'greeting', value: { value: 'original' } }] });
  const provider = env.LLM_FETCH.getMockImplementation();
  env.LLM_FETCH.mockImplementation(async (...args) => {
    const payload = JSON.parse(args[1].body);
    expect(JSON.parse(payload.messages[0].content).variables.greeting).toBe('original');
    expect((await account('account')).held_microdollars).toBe(proseQuote('change'));
    await account('mutate', { account: 'a', id: 'during', operations: [{ kind: 'variables', name: 'greeting', value: { value: 'edited' } }] });
    return provider(...args);
  });
  const proposal = await api(); expect(proposal.status).toBe(200);
  await expect(account('apply-proposal', { account: 'a', id: proposal.id })).rejects.toMatchObject({ status: 409, code: 'stale_proposal' });
  expect((await account('config')).variables.greeting).toBe('edited');
});

it('replays a validation failure with its original HTTP status and one charge', async () => {
  const { env, account, api, cold } = await setup('change');
  env.LLM_FETCH.mockImplementation(async () => Response.json({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ explanation: 'Invalid proposal', operations: [{ kind: 'jobs', name: 'bad', delete: false, value_json: JSON.stringify({ action: 'missing', cron: null }) }] }) }]
  }));
  expect(await api()).toMatchObject({ status: 400, code: 'unknown_action', cost_microdollars: PRICES.proseBase });
  const balance = await account('account'); cold();
  expect(await api()).toMatchObject({ status: 400, code: 'unknown_action', cost_microdollars: PRICES.proseBase });
  expect(await account('account')).toMatchObject({ balance_microdollars: balance.balance_microdollars, held_microdollars: 0 });
  expect(env.LLM_FETCH).toHaveBeenCalledTimes(1);
});
