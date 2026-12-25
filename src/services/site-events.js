// Shared site events (devicebasedauth.org B11 J7): cronly's own independent signing keyring.
import { siteOrigin } from './dba-issuer.js';
import { issuerSigner, jwksFor } from '../vendor/devicebasedauth/issuer.js';
import { signSiteEvent } from '../vendor/devicebasedauth/site-events.js';

// Only facts cronly itself knows; transfer events wait on DBA D19.
const TYPES = new Set(['balance.low', 'account.frozen', 'account.link_removed', 'run.finished', 'run.failed']);
let cached;
const coordinate = value => typeof value === 'string' && value.length === 43 && !/[^A-Za-z0-9_-]/.test(value);
const flag = value => value === undefined || typeof value === 'boolean';
const validKey = key => key && typeof key.kid === 'string' && key.kid.length >= 1 && key.kid.length <= 64 && !/[^A-Za-z0-9_-]/.test(key.kid) &&
  key.jwk?.kty === 'EC' && key.jwk.crv === 'P-256' && coordinate(key.jwk.x) && coordinate(key.jwk.y) && flag(key.retired) && flag(key.withdrawn) &&
  (key.retired || key.withdrawn || coordinate(key.jwk.d));

function keyring(env) {
  const source = env.SITE_EVENT_KEYS;
  if (cached && cached.source === source) return cached;
  const invalid = () => {
    throw new Error('Site event key configuration is invalid');
  };
  if (source !== undefined && typeof source !== 'string') invalid();
  if (typeof source === 'string' && source.length > 8192) invalid();
  let keys;
  try {
    keys = source === undefined || source === '' ? [] : JSON.parse(source);
  } catch {
    invalid();
  }
  if (!Array.isArray(keys) || keys.length > 4 || new Set(keys.map(key => key?.kid)).size !== keys.length || !keys.every(validKey)) invalid();
  cached = { source, keys, signer: null };
  return cached;
}

/** Public halves only; retired keys stay trusted, withdrawn keys do not. Missing config is off. */
export function siteEventJwks(env) {
  return jwksFor(keyring(env).keys.filter(key => !key.withdrawn));
}

/** Readiness never creates a key or enables a producer on an unconfigured deployment. */
export function siteEventSigningReady(env) {
  return keyring(env).keys.some(key => !key.retired && !key.withdrawn);
}

/**
 * Sign one cronly fact. The producing operation must have prepaid first; only fixed claims sign
 * (the issuer is this deployment's configured origin, never caller input).
 * @param {Record<string, any>} env Worker env with SITE_EVENT_KEYS and APP_ORIGIN
 * @param {{acct: string, jti: string, type: string, data: object}} event
 */
export async function signCronlyEvent(env, event) {
  if (!TYPES.has(event?.type)) throw new Error('Unsupported cronly event type');
  const ring = keyring(env);
  const active = ring.keys.find(key => !key.retired && !key.withdrawn);
  if (!active) throw new Error('Site event signing is not configured');
  if (ring.signer?.kid !== active.kid) ring.signer = { kid: active.kid, signer: issuerSigner(active) };
  const { acct, jti, type, data } = event;
  return signSiteEvent({ iss: siteOrigin(env), acct, jti, iat: Math.floor(Date.now() / 1000), type, data }, await ring.signer.signer);
}

/** Public metadata route; configuration errors never print private key material. */
export function siteEventJwksResponse(env) {
  try {
    return Response.json(siteEventJwks(env), {
      headers: { 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' }
    });
  } catch {
    return Response.json({ error: 'Site event signing is unavailable', code: 'events_unavailable' }, { status: 503 });
  }
}
