/**
 * Money lives in tally (the shared ledger, ../tally). cronly meters each account's spending
 * locally against a lease tally grants on the user's cronly allowance (`hold:<acct>:cronly`), and
 * settles in batches from the AccountDO alarm. tally's client is vendored unmodified in
 * src/vendor/tally/.
 *
 * Charges happen inside AccountDO's storage transaction through `localMeter`, which never calls
 * the network. When the lease is short it throws a refusal carrying `lease`; AccountDO leaves the
 * transaction, renews the lease with `meter.ensure` and runs the operation again.
 */
import { createMeter, localMeter } from '../vendor/tally/index.js';
import { ApiError } from '../utils/errors.js';

export const SERVICE = 'cronly';
/** Local development's stand-in for a DBA link (its own row, so profile rewrites keep it). */
export const LOCAL_ACCOUNT = 'local-tally-account';
const DEFAULT_ORIGIN = 'https://tally.devicebasedauth.org';

/**
 * The tally account (a devicebasedauth.org `acct`) that pays for this cronly account: its DBA
 * link. Local development, which has no DBA, uses the cronly account id (recorded at init).
 * Returns null when there is none.
 */
export async function tallyAccount(tx) {
  const link = await tx.get('dba-link');
  if (link?.dba_account) return link.dba_account;
  return (await tx.get(LOCAL_ACCOUNT)) || null;
}

/** The local half of the meter on this transaction. */
export const localFunds = (tx, now = Date.now()) => localMeter({ storage: tx, now: () => now });

/** A refusal raised inside a transaction when the lease cannot cover `amount`. */
export function leaseShort(account, amount, details = {}) {
  const error = new ApiError(402, 'insufficient_balance', 'Insufficient balance', { required_microdollars: amount, ...details });
  error.lease = { account, amount };
  return error;
}

/** Paying needs a devicebasedauth.org identity (tally T10). */
export function linkRequired(amount) {
  return new ApiError(402, 'dba_link_required', 'Link a devicebasedauth.org account to pay for cronly', { required_microdollars: amount });
}

/** Where a user adds money or allowance: tally's statement page. */
export function topupUrl(env) {
  try {
    const url = new URL(env.TALLY_ORIGIN || DEFAULT_ORIGIN);
    if (url.username || url.password) return `${DEFAULT_ORIGIN}/`;
    return new URL('/?service=cronly', url).href;
  } catch { return `${DEFAULT_ORIGIN}/?service=cronly`; }
}

/**
 * How cronly reaches tally: the TALLY service binding when there is one, else HTTPS to an
 * explicitly configured TALLY_ORIGIN (production until tally's Worker exists, and local dev at
 * http://localhost:8790). Null when neither is set.
 */
export function tallyFetch(env) {
  if (env.TALLY?.fetch) return request => env.TALLY.fetch(request);
  if (!env.TALLY_ORIGIN) return null;
  try {
    const url = new URL(env.TALLY_ORIGIN);
    const local = env.ENVIRONMENT === 'local' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== 'https:' && !local)) return null;
  } catch { return null; }
  return request => fetch(request);
}

/**
 * The full meter for this object's storage. Without a way to reach tally and a key (tests without
 * a ledger, or a deployment before TALLY_KEY is set) every renewal is refused as unavailable:
 * paid work fails closed.
 */
export function tallyMeter(env, storage) {
  const send = tallyFetch(env);
  if (!send || !env.TALLY_KEY) {
    const unavailable = async (_acct, amount = 0) => ({ ok: false, code: 'ledger_unavailable', required_microdollars: amount });
    return { ensure: unavailable, refresh: unavailable, flush: async () => ({ sent: 0, failed: 0, next_at: null }), nextFlushAt: async () => null, state: acct => localMeter({ storage }).state(acct) };
  }
  return createMeter({
    service: SERVICE, storage,
    ledger: { fetch: send, key: env.TALLY_KEY, origin: env.TALLY_ORIGIN || DEFAULT_ORIGIN }
  });
}

/** The API error for a meter refusal outside a transaction: 402 to add money, 503 if tally is down. */
export function refusalError(refusal, env) {
  if (refusal.code === 'ledger_unavailable') return new ApiError(503, 'ledger_unavailable', 'Billing is temporarily unavailable; try again shortly', { required_microdollars: refusal.required_microdollars, retry_after_seconds: 30 });
  return new ApiError(402, 'insufficient_balance', 'Insufficient balance', {
    required_microdollars: refusal.required_microdollars,
    needed_microdollars: Math.max(refusal.required_microdollars - (refusal.available_microdollars || 0), 0),
    topup_url: topupUrl(env)
  });
}

/**
 * Local development only: adds `amount` µ$ to the account's money in a local tally (`wrangler dev`
 * of ../tally) and moves it into the cronly allowance, as a top-up would. tally refuses these
 * routes outside local mode.
 */
export async function devFund(env, account, amount, key) {
  const send = tallyFetch(env);
  if (!send) throw new ApiError(503, 'ledger_unavailable', 'No local tally is configured (TALLY_ORIGIN)');
  const origin = env.TALLY_ORIGIN || DEFAULT_ORIGIN;
  for (const [path, body, suffix] of [['/v1/dev/topups', { credit_microdollars: amount }, 'topup'], [`/v1/allowances/${SERVICE}`, { amount_microdollars: amount }, 'allowance']]) {
    const response = await send(new Request(`${origin}${path}`, { method: 'POST', headers: { Authorization: `LocalDev ${account}`, 'Content-Type': 'application/json', 'Idempotency-Key': `cronly-dev-${suffix}-${key}` }, body: JSON.stringify(body) }));
    if (!response.ok) throw new ApiError(502, 'ledger_refused', `Local tally refused ${path}`, { status: response.status });
  }
}
