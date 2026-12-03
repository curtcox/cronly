import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { JobDO } from './durable-objects/job-do.js';
import { namespace } from '../test-utils/storage.js';
import { fakeDbaIssuer } from '../test-utils/dba-issuer.js';
import { rpc } from './utils/rpc.js';
import { signToken, digest } from './auth/crypto.js';
import { signLeakedKeys } from './vendor/devicebasedauth/leaked-keys.js';
import { issuerSigner } from './vendor/devicebasedauth/issuer.js';
import { generateKeyPair } from './vendor/devicebasedauth/jose.js';

// DBA STATUS B12 GH8: cronly keys GitHub's secret scanning found, forwarded by devicebasedauth.org.

const ORIGIN = 'https://cronly.org';
let env; let dba; let signer; let n = 0;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);

beforeEach(async () => {
  dba = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  env = { ENVIRONMENT: 'production', APP_ORIGIN: ORIGIN, DBA_ISSUER: dba.issuer, TOKEN_SIGNING_KEY: 'leak-test' };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  await account('init', { account: 'alice' });
  await account('deposit', { id: 'fund', amount: 1_000_000 });
  signer = dba.signer;
});
afterEach(() => vi.unstubAllGlobals());

async function notice(tokens, overrides = {}) {
  const payload = { iss: dba.issuer, aud: 'cronly.org', jti: `leak_${++n}`, iat: Math.floor(Date.now() / 1000), keys: tokens.map(token => ({ token, type: 'cronly_api_key', url: 'https://github.com/o/r/blob/main/.env', source: 'content' })), ...overrides };
  return signLeakedKeys(payload, signer);
}
const deliver = jws => worker.fetch(new Request(`${ORIGIN}/api/dba/leaked-keys`, { method: 'POST', headers: { 'Content-Type': 'application/jwt' }, body: jws }), env);
async function apiKey() {
  const id = crypto.randomUUID(); const token = await signToken('crk_', { account: 'alice', id }, env.TOKEN_SIGNING_KEY);
  await account('create-key', { id, hash: await digest(token), request_hash: id, name: 'deploy', scopes: ['read'], daily_spend_microdollars: null, expires_at: Date.now() + 3600000 });
  return { id, token };
}

describe('leaked keys from devicebasedauth.org (GH8)', () => {
  it('revokes a matching API key and trigger for free and labels look-alikes', async () => {
    const key = await apiKey();
    await env.JOBS.get('alice:nightly').storage.put('trigger:t1', { id: 't1', rate: 10, revoked: false });
    const trigger = await signToken('tk_', { account: 'alice', job: 'nightly', id: 't1' }, env.TOKEN_SIGNING_KEY);
    const missing = await signToken('tk_', { account: 'alice', job: 'nightly', id: 'gone' }, env.TOKEN_SIGNING_KEY);
    const before = (await account('account')).balance_microdollars;
    const response = await deliver(await notice([key.token, trigger, missing, 'crk_forged.x', 'hbk_other']));
    expect(response.status).toBe(200);
    expect((await response.json()).results.map(r => r.label)).toEqual(['true_positive', 'true_positive', 'false_positive', 'false_positive', 'false_positive']);
    expect(await account('get', { key: `key:${key.id}` })).toMatchObject({ revoked: true, revoked_reason: 'leaked', leaked_url: 'https://github.com/o/r/blob/main/.env' });
    expect(await env.JOBS.get('alice:nightly').storage.get('trigger:t1')).toMatchObject({ revoked: true, revoked_reason: 'leaked' });
    expect((await account('account')).balance_microdollars).toBe(before);
    // The key no longer authenticates; a second notice still calls it real.
    expect((await worker.fetch(new Request(`${ORIGIN}/api/keys`, { headers: { Authorization: `ApiKey ${key.token}` } }), env)).status).toBe(401);
    expect((await (await deliver(await notice([key.token]))).json()).results).toEqual([{ label: 'true_positive' }]);
  });

  it('refuses notices for another site, stale or unsigned', async () => {
    const key = await apiKey();
    expect((await deliver(await notice([key.token], { aud: 'hashbin.org' }))).status).toBe(401);
    expect((await deliver(await notice([key.token], { iat: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(401);
    const other = await issuerSigner({ kid: 'test-1', jwk: await crypto.subtle.exportKey('jwk', (await generateKeyPair(true)).privateKey) });
    expect((await deliver(await signLeakedKeys({ iss: dba.issuer, aud: 'cronly.org', jti: 'leak_x', iat: Math.floor(Date.now() / 1000), keys: [{ token: key.token, type: 't' }] }, other))).status).toBe(401);
    expect((await account('get', { key: `key:${key.id}` })).revoked).toBeFalsy();
  });
});
