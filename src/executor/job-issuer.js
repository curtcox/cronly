// All issuer HTTP runs in Worker/queue turns, outside JobDO's billable wall-clock waits.
import { dbaIssuer } from '../services/dba-issuer.js';
import { assert, ApiError } from '../utils/errors.js';
import { createVerifier } from '../vendor/devicebasedauth/verifier.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { isNarrowing } from '../vendor/devicebasedauth/grants.js';
import { assertUnlistedNamespace } from '../services/job-identity.js';

const verifiers = new Map();
const CLIENTS = new WeakMap();
const JSON_LIMIT = 32768;
// A public audience record holds up to 200 described actions.
const AUDIENCE_LIMIT = 262144;
// Any site can be an audience, so the isolate keeps only the newest verifiers.
const MAX_VERIFIERS = 100;

function issuer(env) {
  const value = dbaIssuer(env);
  assert(value, 'job_issuer_unavailable', 'The job credential issuer is not configured', 503);
  return value;
}
async function bytes(response, max) {
  const chunks = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      assert(size <= max, 'job_issuer_response', 'The credential issuer returned an oversized response', 502);
      chunks.push(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
async function boundedFetch(env, url, init = {}, max = JSON_LIMIT) {
  try {
    const response = await (env.JOB_DBA_FETCH || fetch)(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(3000) });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ApiError(502, 'job_issuer_redirect', 'The credential issuer redirected a request');
    }
    // Only parsed content reaches the verifier; upstream encoding/length headers describe the
    // original stream and cannot be reused after buffering a decoded response.
    return new Response(await bytes(response, max), {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('Content-Type') || 'application/json',
        ...(response.headers.has('DPoP-Nonce') ? { 'DPoP-Nonce': response.headers.get('DPoP-Nonce') } : {})
      }
    });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, 'job_issuer_unavailable', 'The credential issuer could not be reached');
  }
}
async function json(env, url, init) {
  const target = new URL(url);
  assert(
    target.origin === issuer(env) && !target.username && !target.password && !target.hash,
    'invalid_job_issuer_url',
    'Credential requests must stay on the configured issuer',
    502
  );
  const response = await boundedFetch(env, target.href, init);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(502, 'job_issuer_response', 'The credential issuer returned invalid JSON');
  }
  assert(data && typeof data === 'object' && !Array.isArray(data), 'job_issuer_response', 'The credential issuer returned an invalid object', 502);
  assert(
    response.ok,
    response.status === 401 ? 'job_credential_refused' : 'job_issuer_refused',
    'The credential issuer refused the request',
    response.status === 401 ? 401 : 502
  );
  return data;
}

async function audienceNamespace(env, audience) {
  const response = await boundedFetch(env, `${issuer(env)}/api/v1/audiences/${audience}`, {}, AUDIENCE_LIMIT);
  assert(response.status !== 404, 'unknown_audience', `${audience} is not registered at devicebasedauth.org`);
  const record = response.ok ? await response.json().catch(() => null) : null;
  assert(record?.name === audience, 'job_issuer_unavailable', 'The credential issuer could not describe the requested site', 503);
  return assertUnlistedNamespace(audience, record.namespace);
}

/** Each audience's action namespace, from its public registration at the issuer (a free read there). */
export async function audienceNamespaces(env, audiences) {
  return Object.fromEntries(await Promise.all(audiences.map(async name => [name, await audienceNamespace(env, name)])));
}

function validApprovalUrl(url, issuerOrigin) {
  return (
    url?.origin === issuerOrigin &&
    !url.username &&
    !url.password &&
    url.pathname === '/approve.html' &&
    !url.search &&
    url.hash.startsWith('#enr_') &&
    url.href.length <= 16384
  );
}

function validPollUrl(url, issuerOrigin, enrollmentId) {
  return (
    url?.origin === issuerOrigin &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.pathname === `/api/v1/enrollments/${enrollmentId}` &&
    [...url.searchParams.keys()].length === 1 &&
    (url.searchParams.get('poll_token')?.length || 0) >= 8 &&
    url.href.length <= 4096
  );
}

/** Start a paid-by-the-coordinator enrollment; only the public signed request leaves Cronly. */
export async function startJobEnrollment(env, request, now = Date.now()) {
  assert(typeof request === 'string' && request.length <= 8192, 'invalid_job_request', 'Invalid signed job enrollment');
  const issuerOrigin = issuer(env);
  const data = await json(env, `${issuerOrigin}/api/v1/enrollments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request })
  });
  let approval;
  let poll;
  try {
    approval = new URL(data.approval_url);
    poll = new URL(data.poll_url);
  } catch {
    /* refused below */
  }
  assert(
    /^enr_[A-Za-z0-9_-]{8,100}$/.test(data.enrollment_id) &&
      validApprovalUrl(approval, issuerOrigin) &&
      validPollUrl(poll, issuerOrigin, data.enrollment_id),
    'job_issuer_response',
    'The credential issuer returned invalid enrollment URLs',
    502
  );
  assert(
    Number.isInteger(data.expires_in) &&
      data.expires_in > 0 &&
      data.expires_in <= 3600 &&
      Number.isInteger(data.interval) &&
      data.interval >= 1 &&
      data.interval <= 60,
    'job_issuer_response',
    'Invalid enrollment timing',
    502
  );
  return {
    id: data.enrollment_id,
    approval_url: approval.href,
    poll_url: poll.href,
    expires_at: now + data.expires_in * 1000,
    interval: data.interval
  };
}

/** Poll once after explicit completion; never start an unpaid background polling loop. */
export async function pollJobEnrollment(env, enrollment) {
  const url = new URL(enrollment.poll_url);
  assert(
    url.pathname === `/api/v1/enrollments/${enrollment.id}` && url.searchParams.has('poll_token'),
    'invalid_job_issuer_url',
    'Invalid enrollment poll URL',
    502
  );
  const data = await json(env, url.href);
  assert(['pending', 'denied', 'expired', 'approved'].includes(data.status), 'job_issuer_response', 'Invalid enrollment result', 502);
  if (data.status === 'approved') {
    assert(
      typeof data.credential === 'string' && data.credential.length <= 16384,
      'job_issuer_response',
      'Invalid issued credential',
      502
    );
  }
  return data;
}

function budgetNarrower(child, parent) {
  const childBudget = child.limits?.spend_usd_per_month;
  const parentBudget = parent.limits?.spend_usd_per_month;
  if (typeof childBudget !== 'number' || childBudget < 0 || childBudget > parentBudget) return false;
  // The shared delegator conservatively requires identical limits. Compare the decreasing
  // spend ceiling separately, retaining its exact checks for every other constraint.
  const withoutBudget = grant => {
    const copy = structuredClone(grant);
    if (copy.limits) {
      delete copy.limits.spend_usd_per_month;
      if (!Object.keys(copy.limits).length) delete copy.limits;
    }
    return copy;
  };
  return isNarrowing(withoutBudget(child), withoutBudget(parent));
}
function verifier(env, audience) {
  // A function binding exists only in tests; never share its cache with another fake issuer.
  let cache = verifiers;
  if (typeof env.JOB_DBA_FETCH === 'function') {
    if (!CLIENTS.has(env.JOB_DBA_FETCH)) CLIENTS.set(env.JOB_DBA_FETCH, new Map());
    cache = CLIENTS.get(env.JOB_DBA_FETCH);
  }
  const key = `${issuer(env)} ${audience}`;
  if (!cache.has(key) && cache.size >= MAX_VERIFIERS) cache.delete(cache.keys().next().value);
  if (!cache.has(key)) cache.set(key, createVerifier({ issuer: issuer(env), audience, fetch: (url, init) => boundedFetch(env, url, init, 131072) }));
  return cache.get(key);
}

async function verifyIssuedSignature(env, audience, credential) {
  try {
    return await verifier(env, audience).verify(credential);
  } catch (error) {
    if (['revoked', 'expired'].includes(error.code)) {
      throw new ApiError(401, 'job_credential_refused', 'The job credential needs reapproval');
    }
    if (error instanceof ApiError || ['jwks_unavailable', 'status_unavailable'].includes(error.code)) {
      throw new ApiError(503, 'job_issuer_unavailable', 'The job credential could not be verified');
    }
    throw new ApiError(502, 'invalid_job_credential', 'The issuer returned an invalid job credential');
  }
}

function credentialMatchesApproval(payload, expected) {
  return (
    new TextEncoder().encode(payload.status.status_list.uri).length <= 512 &&
    payload.svc === undefined &&
    payload.acct === expected.requested_account &&
    payload.cnf?.jkt === expected.jkt &&
    payload.aud.length > 0 &&
    payload.aud.every(name => expected.access.aud.includes(name)) &&
    payload.grants.every(child => expected.access.grants.some(parent => budgetNarrower(child, parent))) &&
    payload.exp > Date.now() / 1000 &&
    payload.exp - payload.iat <= expected.access.lifetime_seconds
  );
}

/**
 * Verify the issuer signature/status, then enforce the exact saved key, owner and approval.
 * @param {any} env
 * @param {any} expected
 * @param {string} credential
 * @param {{ cid: string, sub: string, iat: number, exp: number } | null} [previous] the credential being renewed
 */
export async function verifyJobCredential(env, expected, credential, previous = null) {
  let audience;
  try {
    const { payload } = decodeJws(credential, 16384);
    audience = expected.access.aud.find(name => Array.isArray(payload.aud) && payload.aud.includes(name));
  } catch {
    /* refused below */
  }
  assert(audience, 'invalid_job_credential', 'The issued credential does not name a requested audience', 502);
  const { payload } = await verifyIssuedSignature(env, audience, credential);
  assert(
    credentialMatchesApproval(payload, expected),
    'invalid_job_credential',
    'The issued job credential does not match its approval',
    502
  );
  assert(
    !previous ||
      (payload.cid === previous.cid &&
        payload.sub === previous.sub &&
        payload.iat >= previous.iat &&
        payload.exp >= previous.exp),
    'invalid_job_credential',
    'Renewal changed the job identity',
    502
  );
  return payload;
}

function dpopNonceResponse(response, data) {
  const nonce = response.headers.get('DPoP-Nonce') || data?.dpop_nonce;
  if (
    response.status === 401 &&
    data?.code === 'use_dpop_nonce' &&
    typeof nonce === 'string' &&
    nonce.length > 0 &&
    nonce.length <= 2048
  ) {
    return { status: 'nonce', nonce };
  }
  return null;
}

/** Retire only this credential on the pinned issuer; challenges consume a bounded cleanup turn. */
export async function revokeJobCredential(env, { credential, proof, cid }) {
  const response = await boundedFetch(env, `${issuer(env)}/api/v1/self/revoke`, {
    method: 'POST',
    headers: { Authorization: `DBA ${credential}`, DPoP: proof }
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(502, 'job_issuer_response', 'The credential issuer returned invalid cleanup JSON');
  }
  const challenge = dpopNonceResponse(response, data);
  if (challenge) return challenge;
  assert(
    response.ok && Array.isArray(data?.revoked) && data.revoked.includes(cid),
    'job_retirement_unconfirmed',
    'Upstream credential retirement has not been confirmed',
    502
  );
  return { status: 'revoked', cid };
}

/** One bounded issuer renewal; nonce/refusal responses never start a hidden retry loop. */
export async function renewJobCredential(env, { cid, credential, proof }) {
  const response = await boundedFetch(env, `${issuer(env)}/api/v1/credentials/${cid}/renew`, {
    method: 'POST',
    headers: { Authorization: `DBA ${credential}`, DPoP: proof, 'Content-Type': 'application/json' },
    body: '{}'
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(502, 'job_issuer_response', 'The credential issuer returned invalid renewal JSON');
  }
  const challenge = dpopNonceResponse(response, data);
  if (challenge) return challenge;
  if (response.status >= 400 && response.status < 500) return { status: 'refused' };
  assert(
    response.ok && typeof data?.credential === 'string' && data.credential.length <= 16384,
    'job_issuer_response',
    'The issuer did not return a renewed credential',
    502
  );
  return { status: 'renewed', credential: data.credential };
}
