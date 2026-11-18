import { AsyncLocalStorage } from 'node:async_hooks';
import { createSiteAuth, createOidcClient } from '../vendor/devicebasedauth/site.js';
import { USER_SCOPES } from './scopes.js';
import { assert } from '../utils/errors.js';
import { rpc } from '../utils/rpc.js';

/** cronly's audience and OIDC client id at devicebasedauth.org. */
export const DBA_AUDIENCE = 'cronly.org';
export const DBA_DEFAULT_ISSUER = 'https://devicebasedauth.org';

/** The devicebasedauth.org issuer this deployment trusts. */
export function dbaIssuer(env) { return env.DBA_ISSUER || DBA_DEFAULT_ISSUER; }

// Resolve fetch per call so tests (and a future instrumented fetch) can replace the global.
const fetcher = (...args) => globalThis.fetch(...args);

/**
 * OIDC client for linking a cronly account to a DBA account (authorization code + PKCE).
 * Built per link request on purpose: linking is rare, and the vendored client caches discovery
 * and JWKS bodies without checking the HTTP status, so a module-level client could keep a
 * transient error response for the life of the isolate.
 */
export function dbaOidc(env) {
  return createOidcClient({ clientId: DBA_AUDIENCE, redirectUri: `${env.APP_ORIGIN}/auth/dba/callback`, issuer: dbaIssuer(env), fetch: fetcher });
}

// One site verifier per issuer at module scope: JWKS, status lists and the DPoP replay cache
// persist for the isolate instead of being refetched on every request.
const sites = new Map();
// linkedUser only receives the DBA account; the request's bindings reach it through here.
const requestEnv = new AsyncLocalStorage();
function siteAuth(env) {
  const issuer = dbaIssuer(env);
  if (!sites.has(issuer)) sites.set(issuer, createSiteAuth({ audience: DBA_AUDIENCE, namespace: 'cronly', scopes: USER_SCOPES, issuer, fetch: fetcher, linkedUser: dbaAccount => linkedAccount(requestEnv.getStore(), dbaAccount) }));
  return sites.get(issuer);
}
/** The cronly account a DBA account's claim names (the AccountDO still has to confirm it). */
async function linkedAccount(env, dbaAccount) {
  return env?.DBA_LINKS ? (await rpc(env.DBA_LINKS, dbaAccount, 'get')).account : null;
}
/** Grants state USD per month; cronly budgets are integer µ$ (sub-µ$ precision is meaningless). */
export function monthlyMicrodollars(usd) { return usd === undefined ? null : Math.round(usd * 1000000); }

/**
 * Authenticate `Authorization: DBA <credential>` + `DPoP`, or a DBA access token presented as
 * `Bearer` (JWS typ `dba-access+jwt`). Returns null for any other header so Clerk and API keys
 * keep working. The credential id is the request's key id, so per-key metering, holds and the
 * grant's monthly spend cap reuse the API-key paths. `cronly:session` deliberately does not grant
 * SESSION: a device credential must not mint API keys, pay, or move the DBA link.
 */
export async function authenticateDba(request, env) {
  const result = await requestEnv.run(env, () => siteAuth(env).authenticate(request));
  if (!result) return null;
  assert(result.ok, result.code, result.message || 'Invalid devicebasedauth.org credential', result.status, result.dba_account ? { dba_account: result.dba_account } : undefined);
  // Confirms the link from the account side and records the credential's expiry and cap.
  await rpc(env.ACCOUNTS, result.userId, 'dba-authenticate', {
    dba_account: result.dbaAccount, credential_id: result.credentialId, device_id: result.deviceId,
    device_name: typeof result.payload.device?.name === 'string' ? result.payload.device.name.slice(0, 64) : null,
    expires_at: result.payload.exp * 1000, monthly_spend_microdollars: monthlyMicrodollars(result.caveats.spend_usd_per_month)
  });
  return { account: result.userId, key_id: result.credentialId, scopes: result.scopes, session: false, dba: { account: result.dbaAccount, device_id: result.deviceId, credential_id: result.credentialId } };
}
