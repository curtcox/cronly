import { beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { authenticate } from './middleware.js';
import { b64u } from '../vendor/devicebasedauth/jose.js';

// Real signatures checked by the installed @clerk/backend, so an upgrade cannot change who may sign in unnoticed.
const ORIGIN = 'https://cronly.org';
const WEBHOOK_KEY = new Uint8Array(24).fill(7);
const base64 = bytes => btoa(String.fromCharCode(...bytes));
const encode = value => b64u(new TextEncoder().encode(JSON.stringify(value)));
// Clerk marks each token's kind in its header; only a session may sign in.
const SESSION = 'cl_B7d4PD111AAA';
const MACHINE = 'cl_B7d4PD333AAA';
let keys, other, jwk, env, kid, instance = 0;

const rsa = () => crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']
);
async function token(claims = {}, { key = keys.privateKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: 'RS256', typ: 'JWT', kid, cat: SESSION, ...header })}.${encode({
    iss: 'https://clerk.cronly.org', sub: 'user_alice', sid: 'sess_1', azp: ORIGIN, iat: now, nbf: now - 5, exp: now + 60, ...claims
  })}`;
  return `${body}.${b64u(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(body))))}`;
}
const signIn = jwt => authenticate(new Request(`${ORIGIN}/api/account`, { headers: { Authorization: `Bearer ${jwt}` } }), env);
const invalid = { status: 401, code: 'invalid_auth' };

beforeAll(async () => {
  [keys, other] = [await rsa(), await rsa()];
  jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
});
beforeEach(() => {
  // Clerk caches keys by id for the life of the isolate.
  kid = `ins_test${++instance}`;
  env = { ENVIRONMENT: 'production', APP_ORIGIN: ORIGIN, CLERK_SECRET_KEY: 'sk_test_unit', CLERK_WEBHOOK_SECRET: `whsec_${base64(WEBHOOK_KEY)}` };
  env.ACCOUNTS = namespace(AccountDO, env);
  vi.stubGlobal('fetch', vi.fn(async url => {
    expect(String(url?.url || url)).toBe('https://api.clerk.com/v1/jwks');
    return Response.json({ keys: [{ ...jwk, kid, use: 'sig', alg: 'RS256' }] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

it('signs in the subject of a session token Clerk signed for this origin, as an account session', async () => {
  expect(await signIn(await token())).toEqual({ account: 'user_alice', session: true });
});

it('refuses a token that is forged, expired, early, unsigned, for another origin or not a session', async () => {
  const now = Math.floor(Date.now() / 1000);
  const good = await token();
  const refused = [
    await token({}, { key: other.privateKey }),
    await token({ exp: now - 60 }),
    await token({ nbf: now + 600 }),
    await token({ azp: 'https://evil.example' }),
    await token({ sid: undefined }),
    await token({}, { header: { cat: MACHINE } }),
    await token({}, { header: { cat: undefined } }),
    `${encode({ alg: 'none', kid })}.${good.split('.')[1]}.`,
    good.slice(0, -8),
    'nonsense'
  ];
  for (const jwt of refused) await expect(signIn(jwt)).rejects.toMatchObject(invalid);
});

it('refuses sign-in, rather than failing open, when Clerk’s keys cannot be fetched', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1000 });
  try {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    await expect(signIn(await token())).rejects.toMatchObject(invalid);
  } finally { vi.useRealTimers(); }
});

async function webhook(event, { at = Math.floor(Date.now() / 1000), secret = WEBHOOK_KEY, tamper = false } = {}) {
  const body = JSON.stringify(event);
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`msg_1.${at}.${body}`));
  return worker.fetch(new Request(`${ORIGIN}/webhooks/clerk`, {
    method: 'POST', body: tamper ? body.replace('user_new', 'user_bad') : body,
    headers: { 'svix-id': 'msg_1', 'svix-timestamp': String(at), 'svix-signature': `v1,${base64(new Uint8Array(mac))}` }
  }), env);
}
const created = { type: 'user.created', object: 'event', data: { id: 'user_new', object: 'user' } };

it('creates the account a signed Clerk webhook names, and nothing from a forged, altered or old one', async () => {
  const now = Math.floor(Date.now() / 1000);
  for (const options of [{ secret: new Uint8Array(24).fill(9) }, { tamper: true }, { at: now - 3600 }]) {
    const refused = await webhook(created, options);
    expect(refused.status).toBe(400); expect(await refused.json()).toMatchObject({ code: 'invalid_signature' });
  }
  expect(env.ACCOUNTS.objects.size).toBe(0);
  expect((await webhook(created)).status).toBe(200);
  expect(await rpc(env.ACCOUNTS, 'user_new', 'get', { key: 'profile' })).toMatchObject({ id: 'user_new' });
});
