import { expect, it, vi } from 'vitest';
import worker from '../index.js';
import { DomainProofDO } from '../durable-objects/domain-proof-do.js';

const ORIGIN = 'https://publisher.example.org';
const PUBLIC = '/.well-known/devicebasedauth.json';
const MANAGE = '/api/dba/domain-proof';
const KEY = 'test_domain_proof_secret_only_for_unit_tests';
const challenge = letter => `dbadp_test_payload.${letter.repeat(43)}`;

function fixture() {
  const items = new Map();
  const storage = {
    transaction: fn => fn(storage),
    get: async key => items.get(key),
    put: async (key, value) => { items.set(key, value); },
    delete: async key => items.delete(key),
    setAlarm: vi.fn(),
    deleteAlarm: vi.fn()
  };
  const object = new DomainProofDO({ storage });
  const env = {
    ENVIRONMENT: 'local', APP_ORIGIN: ORIGIN, DBA_DOMAIN_PROOF_KEY: KEY,
    DOMAIN_PROOFS: { idFromName: name => name, get: () => ({ fetch: (url, init) => object.fetch(new Request(url, init)) }) }
  };
  const call = (method, path, { body, key = KEY, origin = ORIGIN, tag } = {}) => worker.fetch(new Request(origin + path, {
    method, headers: { ...(key ? { 'X-DBA-Domain-Proof-Key': key } : {}), ...(tag ? { 'If-Match': tag } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), env);
  return { call, storage, object, items };
}

const document = letter => ({
  format: 'dba-domain-proof/1', account: 'acct_test', hostname: new URL(ORIGIN).host,
  challenge: challenge(letter), expires_at: Math.floor(Date.now() / 1000) + 60
});

it('publishes an exact-origin proof, retries, and cleans up only the matching publication', async () => {
  const { call } = fixture();
  const first = document('a');
  const next = document('b');
  expect((await call('PUT', MANAGE, { body: first, key: null })).status).toBe(401);
  expect((await call('GET', MANAGE, { key: 'x'.repeat(KEY.length) })).status).toBe(401);
  expect((await call('GET', MANAGE, { key: KEY.slice(1) })).status).toBe(401);
  expect((await call('GET', MANAGE, { key: `${KEY}x` })).status).toBe(401);
  expect((await call('PUT', MANAGE, { body: first, origin: 'https://other.example.org' })).status).toBe(404);
  expect((await call('PUT', MANAGE, { body: { ...first, hostname: 'other.example.org' } })).status).toBe(400);
  expect((await call('GET', PUBLIC, { key: null })).status).toBe(404);

  const published = await call('PUT', MANAGE, { body: first });
  expect(published.status).toBe(200);
  const originalTag = published.headers.get('ETag');
  expect((await call('PUT', MANAGE, { body: first })).headers.get('ETag')).toBe(originalTag);
  const inspect = await call('GET', MANAGE);
  expect(await inspect.json()).toEqual(first);
  const read = await call('GET', PUBLIC, { key: null });
  expect(read.headers.get('Cache-Control')).toBe('no-store');
  expect(await read.json()).toEqual(first);
  expect((await call('GET', PUBLIC, { origin: 'https://other.example.org', key: null })).status).toBe(404);

  const replacement = await call('PUT', MANAGE, { body: next });
  expect(replacement.status).toBe(200);
  expect((await call('DELETE', MANAGE)).status).toBe(428);
  expect((await call('DELETE', MANAGE, { tag: originalTag })).status).toBe(412);
  const tag = replacement.headers.get('ETag');
  expect((await call('DELETE', MANAGE, { tag })).status).toBe(204);
  expect((await call('DELETE', MANAGE, { tag })).status).toBe(204);
  expect((await call('GET', PUBLIC, { key: null })).status).toBe(404);
});

it('stops serving expired proofs and removes them on the alarm', async () => {
  const { call, storage, object, items } = fixture();
  const proof = document('a');
  expect((await call('PUT', MANAGE, { body: proof })).status).toBe(200);
  expect(storage.setAlarm).toHaveBeenCalledWith(proof.expires_at * 1000);
  const now = vi.spyOn(Date, 'now').mockReturnValue(proof.expires_at * 1000);
  try {
    expect((await call('GET', PUBLIC, { key: null })).status).toBe(404);
    await object.alarm();
    expect(items.has('proof')).toBe(false);
  } finally {
    now.mockRestore();
  }
});
