import { describe, expect, it } from 'vitest';
import { generateKeyring } from './generate-site-event-keys.mjs';
import { signCronlyEvent, siteEventJwks, siteEventSigningReady } from '../src/services/site-events.js';

describe('generate-site-event-keys', () => {
  it('makes a keyring cronly accepts, signs with, and publishes without the private part', async () => {
    const keyring = await generateKeyring();
    const env = { SITE_EVENT_KEYS: JSON.stringify(keyring), APP_ORIGIN: 'https://cronly.org' };
    expect(siteEventSigningReady(env)).toBe(true);
    const jwks = siteEventJwks(env);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kid: 'cronly-events-1', kty: 'EC', crv: 'P-256' });
    expect(jwks.keys[0].d).toBeUndefined();
    const token = await signCronlyEvent(env, { type: 'run.finished', acct: 'acct_1', jti: 'evt_1', data: { job_id: 'j1' } });
    expect(token.split('.')).toHaveLength(3);
  });

  it('makes a different key each time and checks the kid', async () => {
    const [a] = await generateKeyring('cronly-events-2');
    const [b] = await generateKeyring('cronly-events-2');
    expect(a.kid).toBe('cronly-events-2');
    expect(a.jwk.d).not.toBe(b.jwk.d);
    await expect(generateKeyring('bad kid')).rejects.toThrow('kid');
  });
});
