// Retirement is prepaid by setup. It never bills a deleted job or needs an active account link.
import { assert } from '../utils/errors.js';
import { openJobIdentity } from '../services/job-identity.js';
import { decryptSecret, encryptSecret } from '../services/secrets.js';
import { createProof } from '../vendor/devicebasedauth/credential.js';

export const JOB_RETIREMENT_ATTEMPTS = 5;
const sealedName = name => `dba:job:${name}:state`;
const done = row => !row || row.phase === 'retired';
function confirmed(row) {
  row.phase = 'retired';
  row.upstream_revoked = true;
  // Retried starts may have unknown tickets. Their key stays until the safe deadline.
  if (row.start_attempts === 1) {
    delete row.identity;
    delete row.sealed;
  }
  delete row.retire_nonce;
  delete row.request;
}

async function handleJobStop(tx, args, { key, row, save }) {
  if (args.dry_run || done(row)) return { row };
  if (!['retiring', 'needs_attention'].includes(row.phase)) {
    row.phase = 'retiring';
    row.retirement_attempts = 0;
    delete row.approval_url;
    await save(tx, key, row);
  }
  return { row };
}

async function handleJobRetire(tx, env, { name, key, row, profile, save }) {
  if (row.upstream_revoked && row.meta?.cid) {
    confirmed(row);
    await save(tx, key, row);
    return { row };
  }
  if (row.retirement_attempts >= JOB_RETIREMENT_ATTEMPTS || row.phase === 'needs_attention') return { row };
  row.retirement_attempts++;
  const opened = await openJobIdentity(env, profile.id, name, row.identity);
  const secret = row.sealed ? JSON.parse(await decryptSecret(env, profile.id, sealedName(name), row.sealed)) : {};
  let work;
  if (secret.credential) {
    const url = `${row.issuer}/api/v1/self/revoke`;
    work = {
      action: 'revoke',
      credential: secret.credential,
      cid: row.meta.cid,
      proof: await createProof(
        /** @type {any} */ ({ ...opened, method: 'POST', url, credential: secret.credential, nonce: row.retire_nonce })
      )
    };
  } else if (secret.enrollment) {
    work = {
      action: 'poll',
      enrollment: secret.enrollment,
      expected: { jkt: row.identity.jkt, requested_account: opened.requested_account, access: opened.access }
    };
  } else {
    // No poll token means a lost start reply. Do not invent a successful cancellation.
    row.phase = 'needs_attention';
  }
  await save(tx, key, row);
  return { row, private: work ? { work: { ...work, issuer: row.issuer }, attempt: row.retirement_attempts } : {} };
}

/** The owner approved while access was being removed: keep the credential, so it can revoke itself. */
async function keepLateApproval(args, env, { name, row, profile }) {
  const payload = args.verified_payload;
  const opened = await openJobIdentity(env, profile.id, name, row.identity);
  assert(
    payload?.cnf?.jkt === row.identity.jkt &&
      payload.acct === opened.requested_account &&
      typeof args.credential === 'string' &&
      args.credential.length <= 16384,
    'invalid_job_credential',
    'Cleanup approval does not match the retained key',
    502
  );
  row.meta = {
    cid: payload.cid,
    sub: payload.sub,
    aud: payload.aud,
    iat: payload.iat,
    exp: payload.exp,
    status: payload.status.status_list
  };
  row.sealed = await encryptSecret(env, profile.id, sealedName(name), JSON.stringify({ credential: args.credential }));
}

async function handleJobRetired(tx, args, env, { name, key, row, profile, save }) {
  assert(
    args.op === 'job-dba-retired' && args.attempt === row.retirement_attempts,
    'job_operation_changed',
    'Job cleanup changed',
    409
  );
  assert(
    ['revoked', 'nonce', 'pending', 'denied', 'expired', 'approved', 'failed'].includes(args.status),
    'invalid_job_retirement',
    'Invalid cleanup result',
    502
  );
  if (args.status === 'approved') {
    await keepLateApproval(args, env, { name, row, profile });
  } else if (args.status === 'revoked') {
    assert(row.meta?.cid === args.cid, 'invalid_job_retirement', 'Cleanup revoked another credential', 502);
    confirmed(row);
  } else if (args.status === 'nonce') {
    assert(
      typeof args.nonce === 'string' && args.nonce.length > 0 && args.nonce.length <= 2048,
      'invalid_job_retirement',
      'Invalid cleanup nonce',
      502
    );
    row.retire_nonce = args.nonce;
  } else if (['denied', 'expired'].includes(args.status)) {
    // Issuance and denial can race upstream; the key remains until its maximum expiry.
    row.phase = 'needs_attention';
  }
  if (row.phase !== 'retired' && row.retirement_attempts >= JOB_RETIREMENT_ATTEMPTS) row.phase = 'needs_attention';
  await save(tx, key, row);
  return { row };
}

/** Private cleanup protocol; the Worker verifies issuer responses before reporting a result. */
export async function jobRetirementOp(tx, args, env, context) {
  if (args.op === 'job-dba-stop') return handleJobStop(tx, args, context);
  const { row, profile } = context;
  if (done(row)) return { row };
  assert(
    profile && row.identity && ['retiring', 'needs_attention'].includes(row.phase),
    'job_not_retiring',
    'Stop job access before retiring its key',
    409
  );
  if (args.op === 'job-dba-retire') return handleJobRetire(tx, env, context);
  return handleJobRetired(tx, args, env, context);
}
