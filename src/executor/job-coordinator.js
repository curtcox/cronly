// Worker/queue orchestration only: no issuer HTTP runs inside an AccountDO turn.
import { dbaStatusRevoked } from '../services/dba-issuer.js';
import { isDbaKeyId } from '../services/dba-account-policy.js';
import { doRpc } from '../rpc/rpc-client.js';
import { assert } from '../utils/errors.js';
import { validateName } from '../services/definitions.js';
import { validateDestination } from '../services/destinations.js';
import { normalizeJobAccess, unlistedAudiences } from '../services/job-identity.js';
import { audienceNamespaces, startJobEnrollment, pollJobEnrollment, verifyJobCredential, revokeJobCredential, renewJobCredential } from './job-issuer.js';

// Deliberately select public fields: private RPC results include poll tokens and signed requests.
function paidFailure(error, paid) {
  error.details = { ...error.details, cost_microdollars: paid.cost_microdollars || 0, balance_microdollars: paid.balance_microdollars };
  return error;
}
const publicResult = result => ({
  ...result.view,
  ...Object.fromEntries(
    ['cost_microdollars', 'balance_microdollars', 'quote_microdollars', 'needs_rotation', 'rotated']
      .filter(key => result[key] !== undefined)
      .map(key => [key, result[key]])
  )
});
async function linked(env, account, name) {
  const link = await doRpc(env, 'ACCOUNTS', account, 'job-dba-link', { name });
  assert(
    env.DBA_LINKS && (await doRpc(env, 'DBA_LINKS', link.dba_account, 'get')).account === account,
    'account_not_linked',
    'Confirm this account’s devicebasedauth.org link before giving a job access',
    409
  );
  return link;
}
function options(value, auth) {
  assert(value && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128, 'invalid_idempotency_key', 'Expected an idempotency key');
  // Public JSON never becomes a private RPC argument (especially verified_payload/credential).
  return { id: value.id, ...(auth.key_id ? { key_id: auth.key_id } : {}), ...(auth.dba ? { dba: auth.dba } : {}), ...(value.dry_run ? { dry_run: true } : {}) };
}

/** Prepay setup, create the job key atomically, then start one bounded issuer enrollment. */
export async function beginJobAccess(env, account, name, value, auth = {}) {
  validateName(name);
  const args = options(value, auth);
  // Looked up before anything is charged, so an unknown site costs nothing.
  const namespaces = await audienceNamespaces(env, unlistedAudiences(value.access));
  const access = normalizeJobAccess(value.access, namespaces);
  // Preserve Cronly's anti-loop guard: job credentials do not authorize calling Cronly itself.
  for (const audience of access.aud) validateDestination(`https://${audience}/`);
  await linked(env, account, name);
  const started = await doRpc(env, 'ACCOUNTS', account, 'job-dba-begin', { ...args, access, namespaces, name });
  if (!started.request) return publicResult(started);
  try {
    const enrollment = await startJobEnrollment(env, started.request);
    return publicResult(await doRpc(env, 'ACCOUNTS', account, 'job-dba-started', { id: started.operation_id, enrollment, name }));
  } catch (error) { throw paidFailure(error, started); }
}

async function activate(env, account, name, id, meta) {
  const watched = await doRpc(env, 'DBA_REVOCATIONS', 'global', 'watch', { account, name, cid: meta.cid, status: meta.status, exp: meta.exp });
  if (watched.revoked) {
    const view = await doRpc(env, 'ACCOUNTS', account, 'job-dba-revoked', { cid: meta.cid, name });
    return { view };
  }
  // A callback arriving after registration but before this turn wins: AccountDO refuses
  // activation from needs_reapproval. No synchronous callback is made by watch registration.
  return doRpc(env, 'ACCOUNTS', account, 'job-dba-activate', { id, cid: meta.cid, name });
}

/** Explicit paid completion polls once, verifies the real credential, and watches before use. */
export async function finishJobAccess(env, account, name, value, auth = {}) {
  validateName(name);
  const args = options(value, auth);
  await linked(env, account, name);
  const polled = await doRpc(env, 'ACCOUNTS', account, 'job-dba-poll', { ...args, name });
  if (args.dry_run || (!polled.enrollment && !polled.needs_watch)) return publicResult(polled);
  try {
    let meta = polled.meta;
    let result = polled;
    if (!polled.needs_watch) {
      const response = await pollJobEnrollment(env, polled.enrollment);
      const payload = response.status === 'approved' ? await verifyJobCredential(env, polled.expected, response.credential) : null;
      result = await doRpc(env, 'ACCOUNTS', account, 'job-dba-polled', { id: polled.operation_id, status: response.status,
        ...(payload ? { credential: response.credential, verified_payload: payload } : {}), name });
      if (!payload) return publicResult(result);
      meta = { cid: payload.cid, status: payload.status.status_list, exp: payload.exp };
    }
    await linked(env, account, name);
    const activated = await activate(env, account, name, polled.operation_id, meta);
    return publicResult({ ...polled, ...activated });
  } catch (error) { throw paidFailure(error, polled); }
}

/** Rewrap private broker state with the active master; a fresh operation pays before crypto. */
export async function rotateJobAccess(env, account, name, value, auth = {}) {
  validateName(name);
  return publicResult(await doRpc(env, 'ACCOUNTS', account, 'job-dba-rotate', { ...options(value, auth), name }));
}

/** Stop locally first, then perform at most one of the five prepaid cleanup attempts. */
export async function retireJobAccess(env, account, name, { dry_run = false } = {}) {
  validateName(name);
  const stopped = await doRpc(env, 'ACCOUNTS', account, 'job-dba-stop', { dry_run, name });
  if (dry_run) return { ...publicResult(stopped), quote_microdollars: 0 };
  const prepared = await doRpc(env, 'ACCOUNTS', account, 'job-dba-retire', { name });
  if (!prepared.work) return publicResult(prepared);
  const issuerEnv = { ...env, DBA_ISSUER: prepared.work.issuer };
  let result;
  try {
    if (prepared.work.action === 'revoke') result = await revokeJobCredential(issuerEnv, prepared.work);
    else {
      const response = await pollJobEnrollment(issuerEnv, prepared.work.enrollment);
      const payload = response.status === 'approved' ? await verifyJobCredential(issuerEnv, prepared.work.expected, response.credential) : null;
      result = { status: response.status, ...(payload ? { credential: response.credential, verified_payload: payload } : {}) };
    }
  } catch { result = { status: 'failed' }; }
  return publicResult(await doRpc(env, 'ACCOUNTS', account, 'job-dba-retired', { attempt: prepared.attempt, ...result, name }));
}

async function executeJobRenewalWork(env, account, prepared) {
  try {
    let refused = false;
    if (isDbaKeyId(prepared.key_id)) {
      const creator = await doRpc(env, 'ACCOUNTS', account, 'dba-key-status', { credential_id: prepared.key_id });
      refused =
        !creator.found ||
        creator.revoked ||
        creator.expires_at <= Date.now() ||
        (await dbaStatusRevoked(env, creator.status));
      if (refused) await doRpc(env, 'ACCOUNTS', account, 'dba-key-revoked', { credential_id: prepared.key_id });
    }
    const result = refused ? { status: 'refused' } : await renewJobCredential(env, prepared.work);
    if (result.status === 'renewed') {
      result.verified_payload = await verifyJobCredential(env, prepared.expected, result.credential, prepared.previous);
    }
    return result;
  } catch {
    return { status: 'failed' };
  }
}

/** Paid maintenance; the scheduler reuses one id for at most three issuer attempts. */
export async function renewJobAccess(env, account, name, value, auth = {}) {
  validateName(name);
  const args = options(value, auth);
  await linked(env, account, name);
  const prepared = await doRpc(env, 'ACCOUNTS', account, 'job-dba-renew', { ...args, name });
  if (args.dry_run || (!prepared.work && !prepared.needs_watch)) return publicResult(prepared);
  try {
    let metadata = prepared.meta;
    if (prepared.work) {
      const result = await executeJobRenewalWork(env, account, prepared);
      const saved = await doRpc(env, 'ACCOUNTS', account, 'job-dba-renewed', {
        id: prepared.operation_id,
        attempt: prepared.attempt,
        ...result,
        name
      });
      if (result.status !== 'renewed') return publicResult(saved);
      const payload = result.verified_payload;
      metadata = { cid: payload.cid, status: payload.status.status_list, exp: payload.exp };
    }
    await linked(env, account, name);
    const watched = await doRpc(env, 'DBA_REVOCATIONS', 'global', 'watch', { account, name, ...metadata });
    if (watched.revoked) {
      const revoked = await doRpc(env, 'ACCOUNTS', account, 'job-dba-revoked', { cid: metadata.cid, name });
      return { ...revoked, cost_microdollars: prepared.cost_microdollars };
    }
    return publicResult(
      await doRpc(env, 'ACCOUNTS', account, 'job-dba-renew-activate', {
        id: prepared.operation_id,
        cid: metadata.cid,
        name
      })
    );
  } catch (error) {
    throw paidFailure(error, prepared);
  }
}
