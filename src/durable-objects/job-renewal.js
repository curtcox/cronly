import { assert } from '../utils/errors.js';
import { requireJobAuthority } from './job-authority.js';
import { openJobIdentity } from '../services/job-identity.js';
import { decryptSecret, encryptSecret } from '../services/secrets.js';
import { createProof } from '../vendor/devicebasedauth/credential.js';
import { retainJobCredential } from './job-retention.js';
import { digest } from '../utils/crypto.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { isDbaKeyId } from '../services/dba-account-policy.js';
import { keyBudget } from './definitions.js';
import { meterQuote } from '../utils/pricing.js';

export const JOB_RENEWAL_ATTEMPTS = 3;
const meta = payload => ({ cid: payload.cid, sub: payload.sub, jti: payload.jti, aud: payload.aud, iat: payload.iat, exp: payload.exp, status: payload.status.status_list });
const sealedName = name => `dba:job:${name}:state`;

/** A prepaid maintenance operation signs only its exact issuer renewal, with bounded retries. */
export async function jobRenewalOp(tx, args, env, { name, key, row, profile, job, save, bill }) {
  assert(row?.identity && row.phase === 'active' && !row.upstream_revoked && row.meta.exp * 1000 > Date.now() && job?.enabled, 'job_access_unavailable', 'Enabled, unexpired job access is required for renewal', 409);
  requireJobAuthority(job);
  const link = await tx.get('dba-link');
  assert(row.issuer === dbaIssuer(env) && link?.issuer === row.issuer && link.dba_account === row.dba_account, 'job_link_changed', 'The job account link changed; reapprove access', 409);
  assert(typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128, 'invalid_idempotency_key', 'Expected a renewal idempotency key');
  const hash = await digest(JSON.stringify({ name, jkt: row.identity.jkt, kind: 'renew' }));
  let operation = row.operations.find(item => item.kind === 'renew' && item.id === args.id);
  if (operation) assert(operation.hash === hash, 'idempotency_conflict', 'Idempotency key reused for another renewal', 409);
  if (args.op === 'job-dba-renew') {
    if (operation?.done) return { row, billing: args.dry_run ? { quote_microdollars: 0, cost_microdollars: 0 } : operation.billing };
    const keyId = args.key_id || job.creator_key_id;
    const billed = { ...args, key_id: keyId, dba: args.dba || isDbaKeyId(keyId) };
    if (args.dry_run) return { row, billing: meterQuote('dba_job', { dba: billed.dba }) };
    delete row.maintenance_paused;
    assert(!row.maintenance_id || row.maintenance_id === args.id, 'job_renewal_pending', 'Finish the current renewal before starting another', 409);
    if (!operation) {
      delete row.maintenance_paused;
      operation = { kind: 'renew', id: args.id, hash, key_id: keyId, previous: row.meta, attempts: 0, billing: await bill(tx, billed, name, 'renew', hash, job.budget) };
      row.operations = [...row.operations, operation].slice(-8); row.maintenance_id = args.id;
      const opened = await openJobIdentity(env, profile.id, name, row.identity);
      // Extend retention before issuer I/O: even a lost response may have renewed upstream.
      await retainJobCredential(tx, name, row, opened.access.lifetime_seconds);
    }
    if (operation.needs_watch) return { row, billing: operation.billing, private: { needs_watch: true, meta: row.meta, operation_id: args.id } };
    if (args.queue_only) { await save(tx, key, row); return { row, billing: operation.billing, private: { operation_id: args.id } }; }
    assert(operation.attempts < JOB_RENEWAL_ATTEMPTS, 'job_attempt_limit', 'Renewal retries exhausted; reapprove job access', 409);
    await keyBudget(tx, operation.key_id);
    operation.attempts++;
    const opened = await openJobIdentity(env, profile.id, name, row.identity);
    const { credential } = JSON.parse(await decryptSecret(env, profile.id, sealedName(name), row.sealed));
    const proof = await createProof(
      /** @type {any} */ ({
        ...opened,
        method: 'POST',
        url: `${row.issuer}/api/v1/credentials/${row.meta.cid}/renew`,
        credential,
        nonce: operation.nonce
      })
    );
    await save(tx, key, row);
    return { row, billing: operation.billing, private: { operation_id: args.id, attempt: operation.attempts,
      key_id: operation.key_id, work: { cid: row.meta.cid, credential, proof }, previous: operation.previous,
      expected: { jkt: row.identity.jkt, requested_account: opened.requested_account, access: opened.access } } };
  }
  assert(operation && row.maintenance_id === args.id, 'job_operation_changed', 'Job renewal changed', 409);
  if (args.op === 'job-dba-renew-activate') {
    assert(operation.needs_watch && row.meta.cid === args.cid, 'job_operation_changed', 'Renewal watch changed', 409);
    operation.done = true; delete operation.needs_watch; delete operation.nonce; delete row.maintenance_id; delete row.queue_deadline;
  } else {
    assert(args.op === 'job-dba-renewed' && operation.attempts === args.attempt && !operation.done && !operation.needs_watch, 'job_operation_changed', 'Job renewal attempt changed', 409);
    assert(['renewed', 'nonce', 'failed', 'refused'].includes(args.status), 'invalid_job_renewal', 'Invalid renewal result', 502);
    if (args.status === 'renewed') {
      const payload = args.verified_payload;
      assert(
        payload?.cnf?.jkt === row.identity.jkt &&
          payload.acct === row.dba_account &&
          payload.cid === operation.previous.cid &&
          payload.sub === operation.previous.sub &&
          payload.exp >= operation.previous.exp &&
          typeof args.credential === 'string' &&
          args.credential.length <= 16384,
        'invalid_job_credential',
        'Renewal changed the job approval',
        502
      );
      row.meta = meta(payload); row.renew_at = Math.floor((payload.iat + (payload.exp - payload.iat) * 2 / 3) * 1000);
      row.sealed = await encryptSecret(env, profile.id, sealedName(name), JSON.stringify({ credential: args.credential }));
      operation.needs_watch = true;
    } else if (args.status === 'nonce') {
      assert(typeof args.nonce === 'string' && args.nonce.length > 0 && args.nonce.length <= 2048, 'invalid_job_nonce', 'Invalid renewal nonce', 502);
      operation.nonce = args.nonce;
    }
    if (!operation.needs_watch && (args.status === 'refused' || operation.attempts >= JOB_RENEWAL_ATTEMPTS)) {
      // Keep the old credential/key for self-revocation, including an unknown renewed version
      // with this same cid. Do not restart automatic billing with another operation id.
      row.phase = 'needs_reapproval'; delete row.maintenance_id; delete row.queue_deadline;
    }
  }
  await save(tx, key, row);
  return { row, billing: operation.billing };
}
