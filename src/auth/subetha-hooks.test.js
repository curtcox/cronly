import { it, expect } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { rpc } from '../rpc/rpc.js';
import { namespace } from '../../test-utils/storage.js';
import { subethaSignatureValid, subethaTriggerSecret } from './subetha-hooks.js';
import { PRICES } from '../utils/pricing.js';
async function signature(secret, body, t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)));
  return `t=${t},v1=${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
}
async function setup() {
  const queued = []; const env = { ENVIRONMENT: 'local', TOKEN_SIGNING_KEY: 'test', APP_ORIGIN: 'https://cronly.org', RUN_QUEUE: { send: async body => queued.push(body) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  const api = (path, method = 'POST', body, headers = { Authorization: 'LocalDev a' }) => worker.fetch(new Request(`https://cronly.org${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }), env);
  await api('/api/dev/deposit', 'POST', { amount_microdollars: 10000 });
  await api('/api/actions/ping', 'PUT', { url: 'https://example.com/{{input.subetha_message_id}}' });
  await api('/api/jobs/j', 'PUT', { action: 'ping', cron: null });
  const make = async (verify = { subetha: true }, path = '/api/jobs/j/triggers', id = 'create') => {
    const r = await api(path, 'POST', { verify }, { Authorization: 'LocalDev a', 'Idempotency-Key': id }); return { status: r.status, ...await r.json() };
  };
  return { api, make, env, queued };
}
it('uses fresh exact-body Subetha signatures and bounded independent per-trigger secrets', async () => {
  const settings = { TOKEN_SIGNING_KEY: 'test' };
  const secret = await subethaTriggerSecret(settings, 'a', 'j', 't');
  expect(secret).toMatch(/^ses_cronly_/); expect(await subethaTriggerSecret(settings, 'a', 'j', 'other')).not.toBe(secret);
  const body = '{"id":"01MESSAGE","data":"site-event+jwt"}';
  const signed = await signature(secret, body, 1000);
  expect(await subethaSignatureValid(secret, body, signed, 1300)).toBe(true);
  expect(await subethaSignatureValid(secret, body, signed, 700)).toBe(true);
  for (const now of [1301, 699]) expect(await subethaSignatureValid(secret, body, signed, now)).toBe(false);
  for (const header of [null, signed + '\n', signed + ',v1=x', signed.replace('t=1000', 't=1001')]) expect(await subethaSignatureValid(secret, body, header, 1000)).toBe(false);
  expect(await subethaSignatureValid(secret, body + ' ', signed, 1000)).toBe(false);
  expect(await subethaSignatureValid('wrong', body, signed, 1000)).toBe(false);
});
it('queues a paid delivery once using only the signed body id and preserves the original envelope', async () => {
  const { api, make, queued, env } = await setup(); const trigger = await make();
  expect(trigger).toMatchObject({ status: 200, cost_microdollars: PRICES.change, subetha_secret: expect.stringMatching(/^ses_cronly_/) });
  expect(await make()).toEqual(trigger);
  const body = JSON.stringify({ id: '01MESSAGE', message: 'j'.repeat(4096), topic: '@alice/events', extra: '<untrusted>' });
  const send = async (payload = body, sig, headers = {}) => api(`/hook/${trigger.token}`, 'POST', payload, { 'X-Subetha-Signature': sig ?? await signature(trigger.subetha_secret, payload), ...headers });
  expect((await send()).status).toBe(200);
  expect((await send(body, undefined, { 'X-Subetha-Message-Id': 'forged-id', 'Idempotency-Key': 'different' })).status).toBe(200);
  const storage = env.JOBS.get('a:j').storage; env.JOBS.objects.set('a:j', new JobDO({ storage, blockConcurrencyWhile: fn => fn() }, env));
  expect((await send()).status).toBe(200); expect(queued).toHaveLength(1);
  expect((await rpc(env.ACCOUNTS, 'a', 'claim-run', { id: queued[0].id })).input).toEqual({ subetha_message_id: '01MESSAGE', subetha_message: body });
  const listed = await (await api('/api/jobs/j/triggers', 'GET')).json(); expect(listed.items[0].verify).toBe('subetha');
  expect(JSON.stringify(listed)).not.toContain(trigger.subetha_secret);
  expect((await send(body, 'bad')).status).toBe(401);
  expect((await send(body, await signature(trigger.subetha_secret, body, Math.floor(Date.now() / 1000) - 301))).status).toBe(401);
  expect((await api(`/hook/${trigger.token}`, 'GET', undefined, {})).status).toBe(405);
  expect((await send(JSON.stringify({ data: 'missing-id' }))).status).toBe(400);
  expect((await send(JSON.stringify({ id: 'x'.repeat(129) }))).status).toBe(400);
  expect((await send('x'.repeat(8193))).status).toBe(413);
  expect(queued).toHaveLength(1);
  await api(`/api/jobs/j/triggers/${trigger.id}`, 'DELETE');
  expect((await send()).status).toBe(401); expect(queued).toHaveLength(1);
});
it('quotes without revealing a secret, binds verification to the receipt and keeps plain hooks compatible', async () => {
  const { api, make, queued } = await setup();
  const dry = await make({ subetha: true }, '/api/jobs/j/triggers?dry_run=1');
  expect(dry).toMatchObject({ status: 200, cost_microdollars: 0, price_microdollars: PRICES.change }); expect(dry).not.toHaveProperty('subetha_secret');
  const trigger = await make();
  expect((await make({ github: true })).status).toBe(409);
  for (const verify of [{ subetha: true, github: true }, { subetha: false }, { other: true }]) expect((await make(verify, undefined, 'bad')).status).toBe(400);
  expect((await api(`/hook/${trigger.token}`, 'POST', { id: '01MESSAGE' }, {})).status).toBe(401);
  const p = await (await api('/api/jobs/j/triggers', 'POST', {}, { Authorization: 'LocalDev a', 'Idempotency-Key': 'plain-hook' })).json();
  expect((await api(`/hook/${p.token}`, 'POST', { subetha_message_id: 'hello' }, {})).status).toBe(200); expect(queued).toHaveLength(1);
});
