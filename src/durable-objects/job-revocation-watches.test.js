import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DbaRevocationsDO } from './dba-revocations-do.js';
import { MemoryStorage } from '../../test-utils/storage.js';
let storage, object, notify;
const status = { uri: 'https://devicebasedauth.org/status/0', idx: 1 };
const watch = () => ({ cid: 'crd_12345678', name: 'nightly', account: 'alice', status, exp: Math.floor(Date.now() / 1000) + 3600 });
const call = async (op, data) => { const r = await object.fetch(new Request('https://internal', { method: 'POST', body: JSON.stringify({ op, ...data }) })); return { status: r.status, body: await r.json() }; };
beforeEach(() => {
  storage = new MemoryStorage(); notify = vi.fn(async () => Response.json({}));
  object = new DbaRevocationsDO({ storage }, { ACCOUNTS: { idFromName: name => name, get: () => ({ fetch: notify }) } });
});
afterEach(() => vi.useRealTimers());
it('registers before activation, pushes revocations, and never clears them on renewal', async () => {
  const value = watch(); expect((await call('watch', value)).body.revoked).toBe(false);
  expect((await call('revoke', { credentials: [value] })).status).toBe(200);
  const sent = await notify.mock.calls[0][0].json();
  expect(sent).toEqual({ op: 'job-dba-revoked', name: value.name, cid: value.cid });
  expect((await call('watch', { ...value, exp: value.exp + 1000, status: { ...status, idx: 2 } })).body.revoked).toBe(true);
  expect((await call('revoked')).body.revoked).toContain(`${status.uri}#1`);
});
it('reports an event received before the initial watch, with no synchronous callback', async () => {
  const value = watch(); await call('revoke', { credentials: [value] });
  expect((await call('watch', value)).body.revoked).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});
it('returns 503 on callback failure and recovers from the same signed event without extra writes', async () => {
  const value = watch(); await call('watch', value);
  notify.mockImplementationOnce(async () => Response.json({ code: 'unavailable', error: 'temporary' }, { status: 503 }));
  expect((await call('revoke', { credentials: [value] })).status).toBe(503);
  const snapshot = await storage.list({});
  expect((await call('revoke', { credentials: [value] })).status).toBe(200);
  expect(notify).toHaveBeenCalledTimes(2); expect(await storage.list({})).toEqual(snapshot);
});
it('prevents another job from taking a watch and prunes expired state', async () => {
  const value = watch(); await call('watch', value);
  expect((await call('watch', { ...value, account: 'bob' })).status).toBe(409);
  expect((await call('watch', { ...value, name: 'other' })).status).toBe(409);
  await call('revoke', { credentials: [value] });
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime((value.exp + 1) * 1000);
  await object.alarm(); expect(await storage.list({})).toEqual(new Map());
});

it('bounds maximal private watches including their storage key', async () => {
  const value = { ...watch(), cid: `crd_${'c'.repeat(64)}`, account: 'a'.repeat(128), name: 'j'.repeat(64), status: { uri: 'u'.repeat(512), idx: 2147483647 } };
  expect((await call('watch', value)).status).toBe(200);
  const [key, saved] = [...await storage.list({ prefix: 'w:' })][0];
  expect(new TextEncoder().encode(key + JSON.stringify(saved)).length).toBeLessThanOrEqual(1024);
  expect((await call('watch', { ...value, status: { ...value.status, uri: 'u'.repeat(513) } })).status).toBe(400);
});
