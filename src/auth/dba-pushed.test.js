import { afterEach, expect, it, vi } from 'vitest';
import { pushedDbaRevoked, forgetPushedDbaRevocations } from '../services/dba-issuer.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';

afterEach(() => { vi.useRealTimers(); forgetPushedDbaRevocations(); });
it('reads only the requested status even with a large revoked fleet', async () => {
  const env = {}; env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  const store = env.DBA_REVOCATIONS.get('global').storage; const exp = Math.floor(Date.now() / 1000) + 3600;
  for (let index = 0; index < 5000; index++) await store.put(`r:https://issuer.test/list#${index}`, { exp });
  const lists = vi.spyOn(store, 'list').mockRejectedValue(new Error('Fleet scans must not run on an authenticated read'));
  const reads = vi.spyOn(store, 'get');
  expect(await pushedDbaRevoked(env, { uri: 'https://issuer.test/list', idx: 2500 })).toBe(true);
  expect(await pushedDbaRevoked(env, { uri: 'https://issuer.test/other', idx: 2500 })).toBe(false);
  expect(lists).not.toHaveBeenCalled(); expect(reads).toHaveBeenCalledTimes(2);
  await pushedDbaRevoked(env, { uri: 'https://issuer.test/list', idx: 2500 }); expect(reads).toHaveBeenCalledTimes(2);
});
it('expires negative lookups and invalidates immediately after a verified event', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const env = {}; env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  const status = { uri: 'https://issuer.test/list', idx: 4 };
  expect(await pushedDbaRevoked(env, status)).toBe(false);
  await rpc(env.DBA_REVOCATIONS, 'global', 'revoke', { credentials: [{ status, exp: Math.floor(Date.now() / 1000) + 3600 }] });
  expect(await pushedDbaRevoked(env, status)).toBe(false);
  vi.setSystemTime(Date.now() + 30001); expect(await pushedDbaRevoked(env, status)).toBe(true);
  forgetPushedDbaRevocations(); expect(await pushedDbaRevoked(env, status)).toBe(true);
});
it('keeps environments isolated and does not cache a failed pushed-status lookup', async () => {
  const status = { uri: 'https://issuer.test/list', idx: 4 };
  const env = {}; env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  const object = env.DBA_REVOCATIONS.get('global'); const read = vi.spyOn(object, 'fetch').mockRejectedValueOnce(new Error('unavailable'));
  expect(await pushedDbaRevoked(env, status)).toBe(false);
  await object.storage.put(`r:${status.uri}#4`, { exp: Math.floor(Date.now() / 1000) + 3600 });
  expect(await pushedDbaRevoked(env, status)).toBe(true); expect(read).toHaveBeenCalledTimes(2);
  const other = {}; other.DBA_REVOCATIONS = namespace(DbaRevocationsDO, other);
  expect(await pushedDbaRevoked(other, status)).toBe(false);
});

it('does not populate a different binding cache when an earlier lookup finishes late', async () => {
  const first = {}; first.DBA_REVOCATIONS = namespace(DbaRevocationsDO, first);
  const second = {}; second.DBA_REVOCATIONS = namespace(DbaRevocationsDO, second);
  const status = { uri: 'https://issuer.test/list', idx: 4 };
  let finish;
  vi.spyOn(first.DBA_REVOCATIONS.get('global'), 'fetch').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = pushedDbaRevoked(first, status);
  expect(await pushedDbaRevoked(second, status)).toBe(false);
  finish(Response.json({ revoked: true })); expect(await pending).toBe(true);
  expect(await pushedDbaRevoked(second, status)).toBe(false);
});
