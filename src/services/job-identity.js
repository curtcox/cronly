// Server-as-device keys belong to the job broker, never to def:secrets or customer JavaScript.
import { encryptSecret, decryptSecret } from './secrets.js';
import { validateName } from './definitions.js';
import { assert } from '../utils/errors.js';
import { isAudienceName } from '../utils/job-templates.js';
import { validateGrants } from '../vendor/devicebasedauth/grants.js';
import { generateKeyPair, exportPublicJwk, importJwk, publicJwk, jwkThumbprint, signJws } from '../vendor/devicebasedauth/jose.js';

// The sites cronly knows. Any other audience's namespace comes from its registration at DBA
// (executor/job-issuer.js, audienceNamespaces) and is sealed with the job's identity.
// Vendor audiences (DBA B17 VX11) are reached only through DBA's grant-enforcing proxy.
const NAMESPACES = {
  'hashbin.org': 'hashbin',
  'cronly.org': 'cronly',
  'subetha.us': 'subetha',
  'devicebasedauth.org': 'dba',
  'github.com': 'github',
  'graph.microsoft.com': 'ms',
  'googleapis.com': 'google'
};
// tally moves the owner's money, beyond any budget a job has here, so no job signs in to it.
const RESERVED_NAMESPACES = new Set([...Object.values(NAMESPACES), 'tally']);
// On devicebasedauth.org a job may only call models through the owner's links (the `ai` action):
// never manage credentials, keys or the account.
const DBA_JOB_ACTIONS = ['dba:models:invoke'];
const KEY_KIND = 'dba-job-key/v1';
/** The account's prose identity (api/prose-access.js) shares the job key code under its own name. */
export const PROSE_IDENTITY = '@prose';

/** Storage identity used to seal a prose approval or its broker credential. */
export const PROSE_STATE = 'dba:prose:state';
const encryptionName = job => job === PROSE_IDENTITY ? 'dba:prose:identity' : `dba:job:${validateName(job)}:identity`;

function assertValidJobGrant(grant, wanted) {
  const namespace = grant.actions[0].split(':')[0];
  assert(
    namespace !== 'dba' || grant.actions.every(action => DBA_JOB_ACTIONS.includes(action)),
    'invalid_job_access',
    'A job grant on devicebasedauth.org may only allow dba:models:invoke'
  );
  assert(
    wanted.delete(namespace) &&
      grant.actions.length <= 16 &&
      grant.actions.every(action => action.startsWith(`${namespace}:`) && !action.includes('*') && !action.endsWith(':session')),
    'invalid_job_access',
    'Job grants need explicit actions for their audience, without sign-in permissions'
  );
  const budget = grant.limits?.spend_usd_per_month;
  assert(
    typeof budget === 'number' &&
      budget >= 0 &&
      Number.isSafeInteger(Math.round(budget * 1000000)) &&
      Number(budget.toFixed(6)) === budget,
    'invalid_job_access',
    'Each site needs a finite monthly budget in whole micro-dollars'
  );
}

/** The requested audiences whose namespace must be looked up at DBA; normalizeJobAccess refuses malformed ones. */
export function unlistedAudiences(value) {
  const aud = Array.isArray(value?.aud) ? value.aud.slice(0, 4) : [];
  return [...new Set(aud.filter(name => isAudienceName(name) && !Object.hasOwn(NAMESPACES, name)))];
}

/** A namespace DBA reports for a site cronly does not know; it can never stand in for a known one. */
export function assertUnlistedNamespace(audience, namespace) {
  assert(
    typeof namespace === 'string' && /^[a-z0-9-]{1,32}$/.test(namespace) && !RESERVED_NAMESPACES.has(namespace),
    'invalid_job_access',
    `A job cannot be given access to ${audience}`
  );
  return namespace;
}

function namespaceOf(audience, namespaces) {
  if (Object.hasOwn(NAMESPACES, audience)) return NAMESPACES[audience];
  assert(
    isAudienceName(audience) && Object.hasOwn(namespaces, audience),
    'invalid_job_access',
    'Choose up to four distinct sites registered at devicebasedauth.org'
  );
  return assertUnlistedNamespace(audience, namespaces[audience]);
}

/**
 * Bound the broker's request to explicit actions and finite per-site monthly budgets.
 * @param {any} value the caller's `access`
 * @param {Record<string, string>} [namespaces] DBA's namespace for each audience cronly does not
 *   know, from the coordinator's lookup or the sealed identity; never from the caller
 */
export function normalizeJobAccess(value, namespaces = {}) {
  assert(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every(key => ['aud', 'grants', 'lifetime_seconds'].includes(key)),
    'invalid_job_access',
    'Expected aud, grants and optional lifetime_seconds'
  );
  const { aud, grants } = value;
  assert(
    Array.isArray(aud) &&
      aud.length > 0 &&
      aud.length <= 4 &&
      new Set(aud).size === aud.length,
    'invalid_job_access',
    'Choose up to four distinct sites registered at devicebasedauth.org'
  );
  const wanted = new Set(aud.map(name => namespaceOf(name, namespaces)));
  // Grants name a namespace, not a site: with two sites in one, each grant would apply at both.
  assert(wanted.size === aud.length, 'invalid_job_access', 'Sites that share an action namespace need separate jobs');
  assert(validateGrants(grants).length === 0 && grants.length === aud.length, 'invalid_job_access', 'Use one valid grant per audience');
  for (const grant of grants) assertValidJobGrant(grant, wanted);
  const lifetime = value.lifetime_seconds ?? 30 * 86400;
  assert(Number.isInteger(lifetime) && lifetime >= 3600 && lifetime <= 30 * 86400, 'invalid_job_access', 'Job credential lifetime must be 1 hour to 30 days');
  assert(new TextEncoder().encode(JSON.stringify(value)).length <= 4096, 'invalid_job_access', 'Job access settings must fit within 4 KiB');
  return structuredClone({ aud, grants, lifetime_seconds: lifetime });
}

function accountPin(value) {
  assert(typeof value === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(value), 'invalid_job_account', 'Link the job account to devicebasedauth.org first');
  return value;
}

/** Create a fresh P-256 identity, returning only ciphertext and public metadata for storage. */
export async function newJobIdentity(env, account, job, dbaAccount, access, namespaces = {}) {
  const name = encryptionName(job);
  const request = normalizeJobAccess(access, namespaces);
  const pin = accountPin(dbaAccount);
  const pair = await generateKeyPair(true);
  const publicKey = await exportPublicJwk(pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const looked = Object.fromEntries(unlistedAudiences(request).map(audience => [audience, namespaces[audience]]));
  const sealed = await encryptSecret(env, account, name, JSON.stringify({ private_jwk: privateJwk, request, requested_account: pin,
    ...(Object.keys(looked).length ? { namespaces: looked } : {}) }));
  return { kind: KEY_KIND, jkt: await jwkThumbprint(publicKey), created_at: Date.now(), sealed };
}

/** Open only within broker/executor code; the imported private key cannot be exported. */
export async function openJobIdentity(env, account, job, record) {
  assert(record?.kind === KEY_KIND && record.sealed?.version === 2, 'invalid_job_identity', 'Unsupported job identity', 503);
  const clear = JSON.parse(await decryptSecret(env, account, encryptionName(job), record.sealed));
  const jwk = publicJwk(clear.private_jwk);
  assert(await jwkThumbprint(jwk) === record.jkt, 'invalid_job_identity', 'Job identity metadata changed', 503);
  return {
    privateKey: await importJwk(clear.private_jwk, 'sign'),
    publicJwk: jwk,
    requested_account: accountPin(clear.requested_account),
    access: normalizeJobAccess(clear.request, clear.namespaces)
  };
}

/** Sign the public enrollment request; account pin and revocation observer are broker-controlled. */
export async function jobEnrollmentRequest(env, account, job, record, now = Math.floor(Date.now() / 1000)) {
  const identity = await openJobIdentity(env, account, job, record);
  return signJws({ typ: 'dba-enroll+jwt', jwk: identity.publicJwk }, {
    iat: now, ...identity.access, requested_by: 'https://cronly.org', requested_account: identity.requested_account,
    revocation_observers: ['cronly.org'],
    device: {
      name: job === PROSE_IDENTITY ? 'cronly.org prose' : `cronly.org job ${job}`,
      kind: 'server',
      key_protection: 'software'
    }
  }, identity.privateKey);
}

/** Re-encrypt with the active master without rotating the device key or changing approval. */
export async function rotateJobIdentity(env, account, job, record) {
  await openJobIdentity(env, account, job, record);
  const clear = await decryptSecret(env, account, encryptionName(job), record.sealed);
  return { ...record, sealed: await encryptSecret(env, account, encryptionName(job), clear) };
}

/** Metadata safe for a future public job API: ciphertext and private JWK never enter it. */
export function jobIdentityMetadata(record) {
  assert(record?.kind === KEY_KIND, 'invalid_job_identity', 'Unsupported job identity', 503);
  return { jkt: record.jkt, created_at: record.created_at, key_version: record.sealed.key_version };
}
