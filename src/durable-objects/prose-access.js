// The account's prose access (devicebasedauth.org B13 AN8; api/prose-access.js): one cronly-held
// DBA credential, approved by the owner for dba:models:invoke on the prose model, that signs prose
// calls to DBA's Claude broker. Its private record shares AccountDO's transaction with its billing
// receipts; issuer HTTP runs in the Worker, never inside this storage turn.
import { assert } from '../utils/errors.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { digest } from '../utils/crypto.js';
import { keyBudget } from './definitions.js';
import { funds } from './ledger.js';
import { metered } from './metered.js';
import { meterQuote } from '../utils/pricing.js';
import { newJobIdentity, jobEnrollmentRequest, PROSE_IDENTITY, PROSE_STATE } from '../services/job-identity.js';
import { encryptSecret } from '../services/secrets.js';

const KEY = 'prose-access';
const MAX_BYTES = 20 * 1024;
/** A credential this close to its end shows a renewal is due (renew_at in the view). */
export const PROSE_RENEW_WITHIN_MS = 7 * 86400000;

/** Public state only: never ciphertext, poll tokens or the credential. */
export function proseAccessView(row, now = Date.now()) {
  if (!row) return { status: 'off' };
  const expired = row.phase === 'active' && row.meta.exp * 1000 <= now;
  return {
    status: expired ? 'expired' : row.phase,
    ...(row.phase === 'pending' ? { approval_url: row.enrollment.approval_url, request_expires_at: row.enrollment.expires_at } : {}),
    ...(row.meta ? { cid: row.meta.cid, device_id: row.meta.sub, expires_at: row.meta.exp * 1000, renew_at: row.meta.exp * 1000 - PROSE_RENEW_WITHIN_MS } : {}),
    model_resources: row.resources, created_at: row.created_at
  };
}

async function save(tx, row) {
  assert(new TextEncoder().encode(JSON.stringify(row)).length <= MAX_BYTES, 'prose_access_size', 'Prose access state exceeds its storage allowance', 502);
  await tx.put(KEY, row);
}
async function linked(tx, env) {
  const link = await tx.get('dba-link');
  assert(link?.dba_account && link.issuer === dbaIssuer(env), 'account_not_linked', 'Link this account to devicebasedauth.org before setting up prose', 409);
  return link.dba_account;
}
/** One fixed-price broker step (setup, completion or renewal), paid before the Worker calls DBA. */
async function bill(tx, args, kind, hash) {
  const id = `prose-access:${kind}:${args.id}`;
  const paid = await metered(tx, 'dba_job', {
    id, dba: args.dba,
    prepare: async () => ({ request_hash: hash, ...await keyBudget(tx, args.key_id) })
  });
  return { cost_microdollars: paid.duplicate ? 0 : paid.charged, balance_microdollars: (await funds(tx)).balance_microdollars };
}
function idempotency(args) {
  assert(
    typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128,
    'invalid_idempotency_key',
    'Send an Idempotency-Key header for paid prose access'
  );
}

function withProseAccess(handle) {
  return async (tx, args, env) => {
    const profile = await tx.get('profile');
    assert(profile, 'not_found', 'Account not found', 404);
    return handle(tx, args, env, profile, await tx.get(KEY));
  };
}

/** Private broker operations run in the AccountDO transaction. */
export const PROSE_ACCESS_OPERATIONS = Object.freeze({
  'prose-access-status': withProseAccess(async (_tx, _args, _env, _profile, row) => {
    return proseAccessView(row);
  }),
  'prose-access-get': withProseAccess(async (tx, _args, _env, profile, row) => {
    return { row: row || null, profile_id: profile.id, dba_account: (await tx.get('dba-link'))?.dba_account || null };
  }),
  'prose-access-begin': withProseAccess(async (tx, args, env, profile, row) => {
    idempotency(args);
    if (row?.start_id === args.id) {
      return row.phase === 'starting'
        ? { view: proseAccessView(row), request: row.request }
        : { view: proseAccessView(row), cost_microdollars: 0 };
    }
    assert(
      !row || ['denied', 'expired', 'needs_reapproval'].includes(proseAccessView(row).status),
      'prose_access_exists',
      'Remove prose access before setting it up again',
      409
    );
    const account = await linked(tx, env);
    if (args.dry_run) return meterQuote('dba_job', { dba: args.dba });
    const billing = await bill(tx, args, 'start', await digest(JSON.stringify(args.access)));
    const identity = await newJobIdentity(env, profile.id, PROSE_IDENTITY, account, args.access);
    const request = await jobEnrollmentRequest(env, profile.id, PROSE_IDENTITY, identity);
    row = {
      phase: 'starting',
      issuer: dbaIssuer(env),
      dba_account: account,
      identity,
      resources: args.access.grants[0].resources,
      created_at: Date.now(),
      start_id: args.id,
      request
    };
    await save(tx, row);
    return { view: proseAccessView(row), request, ...billing };
  }),
  'prose-access-started': withProseAccess(async (tx, args, _env, _profile, row) => {
    assert(row?.phase === 'starting' && row.start_id === args.id, 'prose_access_changed', 'Prose access changed during setup', 409);
    row.phase = 'pending';
    row.enrollment = args.enrollment;
    delete row.request;
    await save(tx, row);
    return proseAccessView(row);
  }),
  'prose-access-finish': withProseAccess(async (tx, args, env, _profile, row) => {
    idempotency(args);
    assert(row && ['pending', 'active'].includes(row.phase), 'prose_access_missing', 'Set up prose access first', 409);
    if (row.phase === 'active' || args.dry_run) {
      return row.phase === 'active'
        ? { view: proseAccessView(row), cost_microdollars: 0 }
        : meterQuote('dba_job', { dba: args.dba });
    }
    assert(
      row.issuer === dbaIssuer(env) && await linked(tx, env) === row.dba_account,
      'prose_link_changed',
      'The account link changed; set up prose access again',
      409
    );
    const billing = await bill(tx, args, `finish:${row.start_id}`, await digest(row.start_id));
    return { view: proseAccessView(row), enrollment: row.enrollment, identity: row.identity, ...billing };
  }),
  'prose-access-polled': withProseAccess(async (tx, args, env, profile, row) => {
    assert(row?.phase === 'pending' && row.identity.jkt === args.jkt, 'prose_access_changed', 'Prose access changed during setup', 409);
    if (args.status === 'approved') {
      row.sealed = await encryptSecret(env, profile.id, PROSE_STATE, JSON.stringify({ credential: args.credential }));
      row.meta = pick(args.payload);
      row.phase = 'active';
      delete row.enrollment;
    } else if (['denied', 'expired'].includes(args.status)) row.phase = args.status;
    await save(tx, row);
    return proseAccessView(row);
  }),
  'prose-access-renew': withProseAccess(async (tx, args, env, _profile, row) => {
    idempotency(args);
    assert(row?.phase === 'active' && row.meta.exp * 1000 > Date.now(), 'prose_access_expired', 'Prose access is not active; set it up again', 409);
    assert(
      row.issuer === dbaIssuer(env) && await linked(tx, env) === row.dba_account,
      'prose_link_changed',
      'The account link changed; set up prose access again',
      409
    );
    if (args.dry_run) return meterQuote('dba_job', { dba: args.dba });
    return { view: proseAccessView(row), ...await bill(tx, args, 'renew', await digest(`${row.meta.cid}:${row.meta.exp}`)) };
  }),
  'prose-access-renewed': withProseAccess(async (tx, args, env, profile, row) => {
    assert(
      row?.phase === 'active' && row.identity.jkt === args.jkt && row.meta.cid === args.payload.cid,
      'prose_access_changed',
      'Prose access changed during renewal',
      409
    );
    row.sealed = await encryptSecret(env, profile.id, PROSE_STATE, JSON.stringify({ credential: args.credential }));
    row.meta = pick(args.payload);
    await save(tx, row);
    return proseAccessView(row);
  }),
  'prose-access-refused': withProseAccess(async (tx, args, _env, _profile, row) => {
    // DBA refused the credential (revoked, renewal refused): prose waits for a new setup.
    if (row?.phase === 'active' && row.identity.jkt === args.jkt) {
      row.phase = 'needs_reapproval';
      await save(tx, row);
    }
    return proseAccessView(row);
  }),
  'prose-access-remove': withProseAccess(async (tx, _args, _env, profile, row) => {
    if (row) await tx.delete(KEY);
    return { view: { status: 'off' }, row: row || null, profile_id: profile.id };
  })
});
const pick = payload => ({ cid: payload.cid, sub: payload.sub, iat: payload.iat, exp: payload.exp, aud: payload.aud });
