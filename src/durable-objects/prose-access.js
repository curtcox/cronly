// The account's prose access (devicebasedauth.org B13 AN8; api/prose-access.js): one cronly-held
// DBA credential, approved by the owner for dba:models:invoke on the prose model, that signs prose
// calls to DBA's Claude broker. Its private record shares AccountDO's transaction with its billing
// receipts; issuer HTTP runs in the Worker, never inside this storage turn.
import { assert } from '../utils/errors.js';
import { dbaIssuer } from '../auth/dba.js';
import { digest } from '../auth/crypto.js';
import { keyBudget } from './definitions.js';
import { charge, funds } from './ledger.js';
import { price } from '../utils/pricing.js';
import { newJobIdentity, jobEnrollmentRequest, PROSE_IDENTITY } from '../executor/job-identity.js';
import { encryptSecret } from '../executor/secrets.js';

const KEY = 'prose-access';
export const PROSE_STATE = 'dba:prose:state';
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
  const paid = await charge(tx, { id, amount: price('dba_job', {}, { dba: args.dba }), kind: 'dba_job', request_hash: hash, ...(args.dba ? { dba: args.dba } : {}), ...await keyBudget(tx, args.key_id) });
  return { cost_microdollars: paid.duplicate ? 0 : paid.charged, balance_microdollars: (await funds(tx)).balance_microdollars };
}
function idempotency(args) {
  assert(typeof args.id === 'string' && args.id.length > 0 && args.id.length <= 128, 'invalid_idempotency_key', 'Send an Idempotency-Key header for paid prose access');
}

/** Private AccountDO operations; the API constructs their arguments, never forwarding request JSON. */
export async function proseAccessOp(tx, args, env) {
  const profile = await tx.get('profile');
  assert(profile, 'not_found', 'Account not found', 404);
  let row = await tx.get(KEY);
  const quote = () => ({ quote_microdollars: price('dba_job', {}, { dba: args.dba }), cost_microdollars: 0 });
  switch (args.op) {
    case 'prose-access-status': return proseAccessView(row);
    // Private: the Worker opens the identity and credential to sign broker, renewal and revocation calls.
    case 'prose-access-get': return { row: row || null, profile_id: profile.id, dba_account: (await tx.get('dba-link'))?.dba_account || null };
    case 'prose-access-begin': {
      idempotency(args);
      if (row?.start_id === args.id) return row.phase === 'starting' ? { view: proseAccessView(row), request: row.request } : { view: proseAccessView(row), cost_microdollars: 0 };
      assert(!row || ['denied', 'expired', 'needs_reapproval'].includes(proseAccessView(row).status), 'prose_access_exists', 'Remove prose access before setting it up again', 409);
      const account = await linked(tx, env);
      if (args.dry_run) return quote();
      const billing = await bill(tx, args, 'start', await digest(JSON.stringify(args.access)));
      const identity = await newJobIdentity(env, profile.id, PROSE_IDENTITY, account, args.access);
      const request = await jobEnrollmentRequest(env, profile.id, PROSE_IDENTITY, identity);
      row = { phase: 'starting', issuer: dbaIssuer(env), dba_account: account, identity, resources: args.access.grants[0].resources, created_at: Date.now(), start_id: args.id, request };
      await save(tx, row);
      return { view: proseAccessView(row), request, ...billing };
    }
    case 'prose-access-started': {
      assert(row?.phase === 'starting' && row.start_id === args.id, 'prose_access_changed', 'Prose access changed during setup', 409);
      row.phase = 'pending'; row.enrollment = args.enrollment; delete row.request;
      await save(tx, row);
      return proseAccessView(row);
    }
    case 'prose-access-finish': {
      idempotency(args);
      assert(row && ['pending', 'active'].includes(row.phase), 'prose_access_missing', 'Set up prose access first', 409);
      if (row.phase === 'active' || args.dry_run) return row.phase === 'active' ? { view: proseAccessView(row), cost_microdollars: 0 } : quote();
      assert(row.issuer === dbaIssuer(env) && await linked(tx, env) === row.dba_account, 'prose_link_changed', 'The account link changed; set up prose access again', 409);
      const billing = await bill(tx, args, `finish:${row.start_id}`, await digest(row.start_id));
      return { view: proseAccessView(row), enrollment: row.enrollment, identity: row.identity, ...billing };
    }
    case 'prose-access-polled': {
      assert(row?.phase === 'pending' && row.identity.jkt === args.jkt, 'prose_access_changed', 'Prose access changed during setup', 409);
      if (args.status === 'approved') {
        row.sealed = await encryptSecret(env, profile.id, PROSE_STATE, JSON.stringify({ credential: args.credential }));
        row.meta = pick(args.payload); row.phase = 'active'; delete row.enrollment;
      } else if (['denied', 'expired'].includes(args.status)) row.phase = args.status;
      await save(tx, row);
      return proseAccessView(row);
    }
    case 'prose-access-renew': {
      idempotency(args);
      assert(row?.phase === 'active' && row.meta.exp * 1000 > Date.now(), 'prose_access_expired', 'Prose access is not active; set it up again', 409);
      assert(row.issuer === dbaIssuer(env) && await linked(tx, env) === row.dba_account, 'prose_link_changed', 'The account link changed; set up prose access again', 409);
      if (args.dry_run) return quote();
      return { view: proseAccessView(row), ...await bill(tx, args, 'renew', await digest(`${row.meta.cid}:${row.meta.exp}`)) };
    }
    case 'prose-access-renewed': {
      assert(row?.phase === 'active' && row.identity.jkt === args.jkt && row.meta.cid === args.payload.cid, 'prose_access_changed', 'Prose access changed during renewal', 409);
      row.sealed = await encryptSecret(env, profile.id, PROSE_STATE, JSON.stringify({ credential: args.credential }));
      row.meta = pick(args.payload);
      await save(tx, row);
      return proseAccessView(row);
    }
    case 'prose-access-refused': {
      // DBA refused the credential (revoked, renewal refused): prose waits for a new setup.
      if (row?.phase === 'active' && row.identity.jkt === args.jkt) { row.phase = 'needs_reapproval'; await save(tx, row); }
      return proseAccessView(row);
    }
    case 'prose-access-remove': {
      if (row) await tx.delete(KEY);
      return { view: { status: 'off' }, row: row || null, profile_id: profile.id };
    }
  }
  assert(false, 'not_found', 'Unknown prose access operation', 404);
}
const pick = payload => ({ cid: payload.cid, sub: payload.sub, iat: payload.iat, exp: payload.exp, aud: payload.aud });
