// Private broker records share AccountDO's transaction with their billing receipts.
// External issuer HTTP belongs to the API/queue coordinator, never this storage turn.
import { assert } from '../utils/errors.js';
import { dbaIssuer } from '../auth/dba.js';
import { retainJobCredential } from './job-retention.js';
import { syncJobSchedule } from './job-schedule.js';
import { jobRenewalOp } from './job-renewal.js';
import { jobRunProof } from './job-proofs.js';
import { jobRetirementOp } from './job-retirement.js';
import { digest } from '../auth/crypto.js';
import { keyBudget } from './definitions.js';
import { validateName } from '../services/definitions.js';
import { charge, funds } from './ledger.js';
import { price } from '../utils/pricing.js';
import { newJobIdentity, normalizeJobAccess, openJobIdentity, jobEnrollmentRequest, rotateJobIdentity } from '../executor/job-identity.js';
import { encryptSecret, decryptSecret } from '../executor/secrets.js';
import { secretKeyring } from '../executor/secret-keys.js';
import { jobKeyPlan } from './job-key-plan.js';

export const JOB_BROKER_MAX_BYTES = 20 * 1024;
export const JOB_BROKER_ATTEMPTS = 3;
const nameOf = name => `dba:job:${name}:state`;
const active = row => row?.phase === 'active' && row.meta.exp * 1000 > Date.now();

/** Only public state is returned by the read route, never ciphertext, poll tokens or credentials. */
export function jobCredentialView(row) {
  if (!row) return { status: 'off' };
  return { status: row.phase === 'active' && !active(row) ? 'expired' : row.phase, jkt: row.identity?.jkt, key_version: row.identity?.sealed.key_version,
    ...(row.phase === 'pending' ? { approval_url: row.approval_url, request_expires_at: row.request_expires_at } : {}),
    ...(row.meta ? { cid: row.meta.cid, device_id: row.meta.sub, audiences: row.meta.aud, expires_at: row.meta.exp * 1000, renew_at: row.renew_at } : {}),
    ...(row.phase === 'active' && row.maintenance_id ? { maintenance_operation_id: row.maintenance_id } : {}),
    maintenance_paused: !!row.maintenance_paused, created_at: row.created_at, retained_until: row.retention_deadline, ...(row.retirement_attempts !== undefined ? { cleanup_attempts: row.retirement_attempts } : {}) };
}
async function save(tx, key, row) {
  assert(new TextEncoder().encode(JSON.stringify(row)).length <= JOB_BROKER_MAX_BYTES, 'job_access_size', 'Job credential state exceeds its storage allowance', 502);
  await syncJobSchedule(tx, key.slice(8), row);
  await tx.put(key, row);
}
async function linked(tx, env) {
  const link = await tx.get('dba-link');
  assert(link?.dba_account && link.issuer === dbaIssuer(env), 'account_not_linked', 'Link the configured devicebasedauth.org issuer before giving a job access', 409);
  return link.dba_account;
}
async function identity(tx, env, profile, name, row) {
  assert(row?.identity, 'job_access_missing', 'Give this job access first', 409);
  assert(row.issuer === dbaIssuer(env), 'job_issuer_changed', 'The job credential issuer changed; retire its old access first', 409);
  const opened = await openJobIdentity(env, profile.id, name, row.identity);
  assert(await linked(tx, env) === opened.requested_account, 'job_link_changed', 'The job account link changed; reapprove access', 409);
  return opened;
}
function known(row, kind, id, hash) {
  const operation = row?.operations.find(op => op.kind === kind && op.id === id);
  if (operation) assert(operation.hash === hash, 'idempotency_conflict', 'Idempotency key used for another job request', 409);
  return operation;
}
async function bill(tx, args, name, kind, hash, budget) {
  const receiptId = `job-dba:${name}:${kind}:${args.id}`;
  const prior = await tx.get(`receipt:${receiptId}`);
  assert(!prior, 'job_operation_expired', 'This job operation has aged out; use a new idempotency key', 409);
  const amount = price('dba_job', {}, { dba: args.dba });
  const paid = await charge(tx, { id: receiptId, amount, kind: 'dba_job', job: name, budget, request_hash: hash, ...(args.dba ? { dba: args.dba } : {}), ...await keyBudget(tx, args.key_id) });
  return { cost_microdollars: paid.charged, balance_microdollars: (await funds(tx)).balance_microdollars };
}
const remember = (row, operation) => { row.operations = [...row.operations, operation].slice(-8); };
const reply = (row, operation) => ({ view: jobCredentialView(row), ...operation?.billing });

/** Private namespace operations; the coordinator constructs arguments, never forwards request JSON. */
export async function jobCredentialOp(tx, args, env) {
  if (args.op === 'job-dba-key-plan') return jobKeyPlan(tx, args.cursor);
  const name = validateName(args.name); const key = `dba-job:${name}`;
  if (args.op === 'job-dba-link') return { dba_account: await linked(tx, env), issuer: dbaIssuer(env) };
  if (['job-dba-begin', 'job-dba-poll', 'job-dba-rotate'].includes(args.op)) assert(typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128, 'invalid_idempotency_key', 'Expected an idempotency key');
  const profile = await tx.get('profile');
  const job = await tx.get(`def:jobs:${name}`);
  let row = await tx.get(key);
  if (['job-dba-renew', 'job-dba-renewed', 'job-dba-renew-activate'].includes(args.op)) {
    const result = await jobRenewalOp(tx, args, env, { name, key, row, profile, job, save, bill });
    return { view: jobCredentialView(result.row), ...result.billing, ...result.private };
  }
  if (args.op === 'job-dba-proof') return jobRunProof(tx, args, env, { name, row, profile, job });
  if (args.op === 'job-dba-task') {
    const operation = row?.operations.find(item => item.kind === 'renew' && item.id === args.id);
    return { stale: !row?.identity || row.identity.jkt !== args.jkt || (args.task === 'renew' && (row.maintenance_paused || row.maintenance_id !== args.id || operation?.done)), status: jobCredentialView(row).status };
  }
  if (['job-dba-queued', 'job-dba-maintenance-pause'].includes(args.op)) {
    if (!row?.identity || row.identity.jkt !== args.jkt || (args.id && row.maintenance_id !== args.id)) return jobCredentialView(row);
    if (args.op === 'job-dba-queued') { row.queue_deadline = args.deadline; }
    else { row.maintenance_paused = true; delete row.queue_deadline; if (args.retiring) row.phase = 'needs_attention'; }
    await save(tx, key, row); return jobCredentialView(row);
  }
  if (args.op === 'job-dba-status') return jobCredentialView(row);
  if (['job-dba-stop', 'job-dba-retire', 'job-dba-retired'].includes(args.op)) {
    const result = await jobRetirementOp(tx, args, env, { name, key, row, profile, save });
    return { view: jobCredentialView(result.row), cost_microdollars: 0, ...result.private };
  }
  if (args.op === 'job-dba-revoked') {
    if (row?.meta?.cid === args.cid && !row.upstream_revoked) {
      row.upstream_revoked = true;
      if (!['retiring', 'retired', 'needs_attention'].includes(row.phase)) row.phase = 'needs_reapproval';
      await save(tx, key, row);
    }
    return jobCredentialView(row);
  }
  if (args.op === 'job-dba-rotate') {
    const hash = await digest(JSON.stringify({ name, jkt: row?.identity?.jkt, kind: 'rotate' }));
    const prior = known(row, 'rotate', args.id, hash); if (prior && !args.dry_run) return { ...reply(row, prior), needs_rotation: true, rotated: true };
    assert(row?.identity && profile, 'job_access_missing', 'This job has no retained key to rewrap', 409);
    const target = secretKeyring(env).active;
    const needed = row.identity.sealed.key_version !== target || (row.sealed && row.sealed.key_version !== target);
    if (!needed) return { ...reply(row), needs_rotation: false, rotated: false, quote_microdollars: 0, cost_microdollars: 0 };
    if (args.dry_run) return { needs_rotation: true, quote_microdollars: price('dba_job', {}, { dba: args.dba }), cost_microdollars: 0 };
    const operation = { kind: 'rotate', id: args.id, hash, billing: await bill(tx, args, name, 'rotate', hash, job?.budget || {}), done: true };
    await openJobIdentity(env, profile.id, name, row.identity);
    row.identity = await rotateJobIdentity(env, profile.id, name, row.identity);
    if (row.sealed) row.sealed = await encryptSecret(env, profile.id, nameOf(name), await decryptSecret(env, profile.id, nameOf(name), row.sealed));
    remember(row, operation); await save(tx, key, row); return { ...reply(row, operation), needs_rotation: true, rotated: true };
  }
  assert(profile && job, 'not_found', 'Job not found', 404);
  if (args.op === 'job-dba-begin') {
    const access = normalizeJobAccess(args.access);
    assert(typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128, 'invalid_idempotency_key', 'Expected an idempotency key');
    const hash = await digest(JSON.stringify({ name, access }));
    const prior = known(row, 'start', args.id, hash);
    if (prior) {
      if (args.dry_run) return { quote_microdollars: price('dba_job', {}, { dba: args.dba }), cost_microdollars: 0 };
      if (row.phase !== 'starting') return reply(row, prior);
      assert(row.start_attempts < JOB_BROKER_ATTEMPTS, 'job_attempt_limit', 'Enrollment retries exhausted; start a new setup', 409);
      row.start_attempts++; await save(tx, key, row);
      return { ...reply(row, prior), request: row.request, operation_id: args.id };
    }
    // A lost start reply or an expired poll ticket does not prove that the owner did
    // not approve. Retain that key until safe retirement or the last possible expiry.
    assert(!row?.identity, 'job_access_retained', 'Previous job access must be retired before creating another key', 409);
    assert(!row || ['off', 'denied', 'expired', 'retired'].includes(row.phase), 'job_access_exists', 'Remove existing job access before replacing it', 409);
    const account = await linked(tx, env);
    if (args.dry_run) return { quote_microdollars: price('dba_job', {}, { dba: args.dba }), cost_microdollars: 0 };
    const billing = await bill(tx, args, name, 'start', hash, job.budget);
    const record = await newJobIdentity(env, profile.id, name, account, access);
    row = { ...(row?.retention_deadline ? { retention_deadline: row.retention_deadline } : {}), phase: 'starting', issuer: dbaIssuer(env), dba_account: account, created_at: Date.now(), identity: record, operations: [], start_attempts: 1 };
    remember(row, { kind: 'start', id: args.id, hash, billing });
    row.request = await jobEnrollmentRequest(env, profile.id, name, record);
    await retainJobCredential(tx, name, row, access.lifetime_seconds);
    await save(tx, key, row);
    return { ...reply(row, row.operations[0]), request: row.request, operation_id: args.id };
  }
  assert(row, 'job_access_missing', 'Give this job access first', 409);
  if (args.op === 'job-dba-started') {
    const operation = row.operations.find(op => op.kind === 'start' && op.id === args.id);
    assert(operation, 'job_operation_changed', 'Job setup changed; reload its status', 409);
    if (row.phase !== 'starting') return reply(row, operation);
    await identity(tx, env, profile, name, row);
    // URL/timing validation is performed by the Worker issuer client before this private RPC.
    assert(args.enrollment && Number.isSafeInteger(args.enrollment.expires_at), 'invalid_job_enrollment', 'Invalid enrollment result', 502);
    row.sealed = await encryptSecret(env, profile.id, nameOf(name), JSON.stringify({ enrollment: args.enrollment }));
    row.phase = 'pending'; row.approval_url = args.enrollment.approval_url; row.request_expires_at = args.enrollment.expires_at;
    delete row.request;
    await save(tx, key, row); return reply(row, operation);
  }
  if (args.op === 'job-dba-poll') {
    assert(['pending', 'approved', 'active'].includes(row.phase), 'job_not_pending', 'This job has no approval waiting', 409);
    assert(typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128, 'invalid_idempotency_key', 'Expected an idempotency key');
    const hash = await digest(JSON.stringify({ name, jkt: row.identity.jkt }));
    let operation = known(row, 'poll', args.id, hash);
    if (operation?.done || row.phase === 'active') return args.dry_run ? { quote_microdollars: 0, cost_microdollars: 0 } : reply(row, operation);
    assert(['pending', 'approved'].includes(row.phase), 'job_not_pending', 'This job has no approval waiting', 409);
    if (args.dry_run) return { quote_microdollars: price('dba_job', {}, { dba: args.dba }), cost_microdollars: 0 };
    if (!operation) { operation = { kind: 'poll', id: args.id, hash, attempts: 0, billing: await bill(tx, args, name, 'poll', hash, job.budget) }; remember(row, operation); }
    assert(operation.attempts < JOB_BROKER_ATTEMPTS, 'job_attempt_limit', 'Completion retries exhausted; use a new idempotency key', 409);
    operation.attempts++;
    const opened = await identity(tx, env, profile, name, row);
    const secret = JSON.parse(await decryptSecret(env, profile.id, nameOf(name), row.sealed));
    await save(tx, key, row);
    return { ...reply(row, operation), operation_id: args.id, ...(row.phase === 'approved' ? { needs_watch: true, meta: row.meta } : { enrollment: secret.enrollment }),
      expected: { jkt: row.identity.jkt, requested_account: opened.requested_account, access: opened.access } };
  }
  if (args.op === 'job-dba-polled') {
    const operation = row.operations.find(op => op.kind === 'poll' && op.id === args.id);
    assert(operation, 'job_operation_changed', 'Job completion changed', 409);
    if (operation.done || row.phase === 'active') return reply(row, operation);
    assert(row.phase === 'pending', 'job_not_pending', 'Job is not awaiting approval', 409);
    await identity(tx, env, profile, name, row);
    assert(['pending', 'denied', 'expired', 'approved'].includes(args.status), 'invalid_job_enrollment', 'Invalid enrollment result', 502);
    if (args.status === 'approved') {
      // Only the trusted coordinator supplies this, after verifyJobCredential. Check the
      // binding again locally before encrypting, never accept a public API's claimed payload.
      const payload = args.verified_payload;
      assert(payload?.cnf?.jkt === row.identity.jkt && payload.acct === await linked(tx, env) && typeof args.credential === 'string' && args.credential.length <= 16384, 'invalid_job_credential', 'Approval does not match the job key and account', 502);
      row.meta = { cid: payload.cid, sub: payload.sub, jti: payload.jti, aud: payload.aud, iat: payload.iat, exp: payload.exp, status: payload.status.status_list };
      row.renew_at = Math.floor((payload.iat + (payload.exp - payload.iat) * 2 / 3) * 1000);
      row.sealed = await encryptSecret(env, profile.id, nameOf(name), JSON.stringify({ credential: args.credential }));
      row.phase = 'approved';
      delete row.approval_url;
    } else {
      operation.done = true;
      if (args.status !== 'pending') { row.phase = args.status; delete row.approval_url; }
    }
    await save(tx, key, row); return reply(row, operation);
  }
  if (args.op === 'job-dba-activate') {
    const operation = row.operations.find(op => op.kind === 'poll' && op.id === args.id);
    assert(operation && row.meta?.cid === args.cid && ['approved', 'active'].includes(row.phase), 'job_operation_changed', 'Job approval changed before activation', 409);
    await identity(tx, env, profile, name, row);
    row.phase = 'active'; operation.done = true; await save(tx, key, row);
    return reply(row, operation);
  }
  assert(false, 'unknown_job_credential_operation', 'Unknown job credential operation', 404);
}
