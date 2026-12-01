import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../index.js';
import { siteEventJwks, siteEventSigningReady, signCronlyEvent, siteEventJwksResponse } from './site-events.js';
import { verifySiteEvent } from '../vendor/devicebasedauth/site-events.js';
import { generateKeyPair } from '../vendor/devicebasedauth/jose.js';

const vectors = JSON.parse(readFileSync(new URL('../../test-utils/site-event-vectors.json', import.meta.url)));
async function key(kid = 'event-1') { const pair = await generateKeyPair(true); return { kid, jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) }; }
const env = keys => ({ SITE_EVENT_KEYS: JSON.stringify(keys), APP_ORIGIN: 'https://cronly.org' });
afterEach(() => vi.useRealTimers());
for (const item of vectors.cases) it(`shared site event vector: ${item.name}`, async () => {
  let actual;
  try { await verifySiteEvent(item.event, { jwks: vectors.jwks, issuer: vectors.issuer, account: vectors.account, now: vectors.now, ...item.options }); actual = { valid: true }; }
  catch (error) { actual = { valid: false, code: error.code }; }
  expect(actual).toEqual(item.expected);
});
describe('cronly site event identity', () => {
  it('publishes no keys when unconfigured and never generates one during a public read', async () => {
    expect(siteEventSigningReady({})).toBe(false); expect(siteEventJwks({})).toEqual({ keys: [] });
    const response = await worker.fetch(new Request('https://cronly.org/.well-known/jwks.json'), { ENVIRONMENT: 'local' }, {});
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ keys: [] });
    await expect(signCronlyEvent({}, { type: 'balance.low' })).rejects.toThrow('not configured');
  });
  it('publishes only trusted public halves and signs exact site/account claims with a fresh time', async () => {
    const current = await key(); const retired = { ...await key('old'), retired: true }; delete retired.jwk.d;
    const withdrawn = { ...await key('compromised'), withdrawn: true }; delete withdrawn.jwk.d;
    const settings = env([retired, withdrawn, current]); const jwks = siteEventJwks(settings);
    expect(jwks.keys.map(k => k.kid)).toEqual(['old', 'event-1']);
    for (const k of jwks.keys) expect(Object.keys(k).sort()).toEqual(['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
    expect(siteEventSigningReady(settings)).toBe(true);
    const event = await signCronlyEvent(settings, { iss: 'https://evil.test', acct: 'acct_alice', jti: 'evt_fact_1', iat: 1, type: 'balance.low', data: { balance_microdollars: 10000 }, credential: 'must-not-sign' });
    const verified = await verifySiteEvent(event, { jwks, issuer: 'https://cronly.org', account: 'acct_alice' });
    expect(verified.header.kid).toBe('event-1'); expect(verified.payload.iss).toBe('https://cronly.org');
    expect(verified.payload.iat).toBeGreaterThan(1); expect(verified.payload).not.toHaveProperty('credential');
    await expect(signCronlyEvent(settings, { acct: 'acct_alice', jti: 'evt_fact_2', type: 'transfer.completed', data: {} })).rejects.toThrow('Unsupported');
    await expect(signCronlyEvent(settings, { acct: 'acct_alice', jti: 'evt_fact_2', type: 'content.published', data: {} })).rejects.toThrow('Unsupported');
    await expect(signCronlyEvent(settings, { acct: 'acct_alice', jti: 'evt_fact_2', type: 'run.failed', data: { text: 'x'.repeat(4096) } })).rejects.toMatchObject({ code: 'invalid_claims' });
  });
  it('changes active keys without reusing the previous cached signer', async () => {
    const one = await key('one'); const two = await key('two');
    const body = { acct: 'acct_alice', jti: 'evt_same_fact', type: 'run.finished', data: { job: 'nightly' } };
    await signCronlyEvent(env([one]), body);
    const next = env([{ ...one, retired: true }, two]);
    const event = await signCronlyEvent(next, body);
    expect((await verifySiteEvent(event, { jwks: siteEventJwks(next), issuer: 'https://cronly.org', account: body.acct })).header.kid).toBe('two');
  });
  it('returns generic configuration failures without reflecting a secret', async () => {
    const valid = await key();
    for (const settings of [{ SITE_EVENT_KEYS: 'private-invalid-json' }, env([valid, valid]), env(Array.from({ length: 5 }, (_, i) => ({ ...valid, kid: `key-${i}` }))), env([{ ...valid, kid: 'bad\n' }]), env([{ ...valid, jwk: { ...valid.jwk, d: `${valid.jwk.d}\n` } }])]) {
      const response = siteEventJwksResponse(settings); expect(response.status).toBe(503);
      expect(await response.text()).not.toContain(valid.jwk.d);
    }
    const retired = env([{ ...valid, retired: true }]); expect(siteEventSigningReady(retired)).toBe(false);
    await expect(signCronlyEvent(retired, { type: 'run.finished' })).rejects.toThrow('not configured');
  });
});
it('advertises the JWKS in site discovery', async () => {
  const response = await worker.fetch(new Request('https://cronly.org/.well-known/dba-site.json'), { ENVIRONMENT: 'local' }, {});
  expect((await response.json()).events_jwks_url).toBe('https://cronly.org/.well-known/jwks.json');
});
