import { expect, it, vi } from 'vitest';
import { executeHttp, guardedFetch } from './http.js';
import { normalize } from '../services/definitions.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { namespace } from '../../test-utils/storage.js';

it('limits dotted and undotted HTTP destinations together across a cold restart', async () => {
  const env = { OUTBOUND_FETCH: vi.fn(async () => new Response(null)) };
  env.ACCOUNTS = namespace(AccountDO, env);
  for (let index = 0; index < 60; index++) {
    await guardedFetch(new Request(`https://example.com${index % 2 ? '.' : ''}/`), env, 'a');
  }
  const storage = env.ACCOUNTS.get('a').storage;
  expect(await storage.get('rate:destination:example.com')).toMatchObject({ count: 60 });
  expect(await storage.get('rate:destination:example.com.')).toBeUndefined();
  env.ACCOUNTS.objects.set('a', new AccountDO({ storage }, env));
  for (const host of ['example.com', 'example.com.']) {
    await expect(guardedFetch(new Request(`https://${host}/`), env, 'a')).rejects.toMatchObject({ status: 429 });
  }
  expect(env.OUTBOUND_FETCH).toHaveBeenCalledTimes(60);
});

it('redacts JSON-escaped HTTP request and response fields before truncating logs', async () => {
  const token = 'test-"quoted"\\path\n\t雪';
  const header = 'test-"header"\\path';
  const secrets = { token, header };
  const action = normalize('actions', { method: 'POST', url: 'https://example.com', headers: { Authorization: '{{secret.header}}' }, body: 'x'.repeat(3900) + '{{secret.token}}' });
  const env = {
    ACCOUNTS: { idFromName: id => id, get: () => ({ fetch: async () => Response.json({}) }) },
    OUTBOUND_FETCH: vi.fn(async () => new Response(JSON.stringify({ token }), { headers: { 'X-Echo': header } }))
  };
  const result = await executeHttp({ action }, { secret: secrets, account: { id: 'a' } }, env, secrets);
  expect(result.status).toBe('success');
  expect(result.response_excerpt).toBe('{"token":"«secret:token»"}');
  expect(result.response_headers).toContain('«secret:header»');
  expect(result.request).toContain('«secret:header»');
  expect(result.request).toContain('«secret:token»');
  const serialized = JSON.stringify(result);
  for (const prefix of ['test-', 'quoted', '\\\\path']) expect(serialized).not.toContain(prefix);
  const request = env.OUTBOUND_FETCH.mock.calls[0][0];
  expect(await request.text()).toBe(action.body.replace('{{secret.token}}', token));
  expect(request.headers.get('Authorization')).toBe(header);
});

it('records the content type and whether the response excerpt was cut', async () => {
  const action = normalize('actions', { url: 'https://example.com' });
  const run = async response => {
    const env = { ACCOUNTS: { idFromName: id => id, get: () => ({ fetch: async () => Response.json({}) }) }, OUTBOUND_FETCH: vi.fn(async () => response) };
    return executeHttp({ action }, { secret: {}, account: { id: 'a' } }, env, {});
  };
  expect(await run(new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }))).toMatchObject({ response_excerpt: '{"ok":true}', content_type: 'application/json', response_truncated: false });
  expect(await run(new Response('x'.repeat(8192), { headers: { 'Content-Type': 'text/plain' } }))).toMatchObject({ content_type: 'text/plain', response_truncated: false });
  const long = await run(new Response('y'.repeat(8193)));
  expect(long).toMatchObject({ response_truncated: true });
  expect(long.response_excerpt).toHaveLength(8192);
  // Past the 128 KiB read cap, including a body of exactly the cap plus one streamed chunk.
  expect(await run(new Response('z'.repeat(200000)))).toMatchObject({ response_truncated: true });
  const exact = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('a'.repeat(131072))); controller.close(); } });
  expect(await run(new Response(exact))).toMatchObject({ response_truncated: true });
  expect(await run(new Response(null, { status: 204 }))).toMatchObject({ response_excerpt: '', content_type: null, response_truncated: false });
});
