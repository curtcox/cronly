import { createOidcClient } from '../vendor/devicebasedauth/site.js';
import { createVerifier } from '../vendor/devicebasedauth/verifier.js';
import { durableReplayCache } from '../vendor/devicebasedauth/replay-do.js';
import { assert } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';

const DEFAULT_SITE = 'cronly.org';
/**
 * This deployment's audience and OIDC client id at devicebasedauth.org: DBA_AUDIENCE, for an
 * instance on another domain (docs/ops/self-hosting.md), or cronly.org.
 */
export const dbaAudience = env => env?.DBA_AUDIENCE || DEFAULT_SITE;
/** The public origin this deployment answers on, without a trailing slash. */
export const siteOrigin = env => env?.APP_ORIGIN || `https://${DEFAULT_SITE}`;
/** cronly's action namespace, the same on every instance. */
export const DBA_NAMESPACE = 'cronly';
export const DBA_DEFAULT_ISSUER = 'https://devicebasedauth.org';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The DBA issuer this deployment trusts: DBA_ISSUER, or https://devicebasedauth.org. It must be
 * an https origin; local mode also accepts http on localhost (a local DBA). Null otherwise.
 */
export function dbaIssuer(env) {
  let url;
  try {
    url = new URL(env?.DBA_ISSUER || DBA_DEFAULT_ISSUER);
  } catch {
    return null;
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) return null;
  const local = env?.ENVIRONMENT === 'local' && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  return url.protocol === 'https:' || local ? url.origin : null;
}
export function requireDbaIssuer(env) {
  const issuer = dbaIssuer(env);
  assert(issuer, 'dba_unavailable', 'DBA_ISSUER is not a valid devicebasedauth.org issuer', 503);
  return issuer;
}

// Resolve fetch per call so tests (and a future instrumented fetch) can replace the global.
// Every DBA fetch (keys, status lists, catalog, OIDC, DNS) is bounded: a hung upstream must not hold a
// Durable Object (billed while it waits) past the allowance unattended runs prepay (DBA_FETCH_TIMEOUT_MS).
export const DBA_FETCH_TIMEOUT_MS = 2000;
export const dbaFetch = (input, init = {}) => globalThis.fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(DBA_FETCH_TIMEOUT_MS) });
// Kept for the life of the isolate so DBA's JWKS, status lists, catalog and OIDC discovery
// survive across requests. The vendored client caches only successful responses.
const verifiers = new Map();
const oidcClients = new Map();

/**
 * The shared verifier for this deployment's issuer. The catalog is DBA's cronly.org record, so
 * actions whose policy requires gates go online; DBA_API_KEY (a secret) enables those online
 * decisions (src/auth/dba-online.js), each billed to cronly.org and held from the caller first.
 */
export function dbaVerifier(env) {
  const issuer = requireDbaIssuer(env);
  const audience = dbaAudience(env);
  const key = `${issuer} ${audience} ${env.DBA_API_KEY ? 'online' : 'offline'} ${env.DBA_REPLAY ? 'shared' : 'isolate'}`;
  if (!verifiers.has(key)) {
    verifiers.set(key, createVerifier({
      audience, issuer, catalog: true, fetch: dbaFetch, acceptConnectorTokens: true,
      ...(env.DBA_REPLAY ? { replay: durableReplayCache(env.DBA_REPLAY) } : {}),
      ...(env.DBA_API_KEY ? { online: { apiKey: env.DBA_API_KEY } } : {})
    }));
  }
  return verifiers.get(key);
}

/** OIDC client for linking a cronly account to a DBA account (authorization code + PKCE). */
export function dbaOidc(env) {
  const issuer = requireDbaIssuer(env);
  const redirectUri = `${env.APP_ORIGIN}/auth/dba/callback`;
  const clientId = dbaAudience(env);
  const key = `${issuer} ${clientId} ${redirectUri}`;
  if (!oidcClients.has(key)) oidcClients.set(key, createOidcClient({ clientId, redirectUri, issuer, fetch: dbaFetch }));
  return oidcClients.get(key);
}

/** The key a revoked status entry is known by (spec/events.md: the status entry is what is revoked). */
export function dbaStatusKey(status) {
  return status && typeof status.uri === 'string' && Number.isSafeInteger(status.idx) ? `${status.uri}#${status.idx}` : null;
}
const PUSHED_TTL_MS = 30000;
/** @type {{ binding: any, keys: Map<string, { revoked: boolean, until: number }> } | null} */
let pushed = null;
/** One bounded status lookup; never load another account's fleet into a request's cache. */
export async function pushedDbaRevoked(env, status) {
  const key = dbaStatusKey(status);
  if (!key || !env?.DBA_REVOCATIONS) return false;
  if (!pushed || pushed.binding !== env.DBA_REVOCATIONS) pushed = { binding: env.DBA_REVOCATIONS, keys: new Map() };
  const cache = pushed;
  const cached = cache.keys.get(key);
  if (cached && cached.until > Date.now()) return cached.revoked;
  try {
    const result = await doRpc(env, 'DBA_REVOCATIONS', 'global', 'is-revoked', { status });
    if (cache.keys.size >= 10000) cache.keys.delete(cache.keys.keys().next().value);
    cache.keys.set(key, { revoked: result.revoked === true, until: Date.now() + PUSHED_TTL_MS });
    return result.revoked === true;
  } catch { return false; } // The signed status list remains authoritative on storage failure.
}
/** Forget pushed-status caches after a verified webhook delivery (and in tests). */
export function forgetPushedDbaRevocations() {
  pushed = null;
}

/**
 * Is this credential's status entry revoked (pushed, or set in DBA's status list)? Throws when
 * the status list cannot be fetched, so callers fail closed.
 */
export async function dbaStatusRevoked(env, status) {
  const key = dbaStatusKey(status);
  if (!key) return true;
  if (await pushedDbaRevoked(env, status)) return true;
  return dbaVerifier(env).isRevoked({ status: { status_list: status } });
}
