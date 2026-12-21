import { ApiError } from '../utils/errors.js';

export const SERVICE = 'cronly';
export const DEFAULT_ORIGIN = 'https://tally.devicebasedauth.org';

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
 * Local development only: adds `amount` µ$ to the account's money in a local tally (`wrangler dev`
 * of ../tally) and moves it into the cronly allowance, as a top-up would. tally refuses these
 * routes outside local mode.
 */
export async function devFund(env, account, amount, key) {
  const send = tallyFetch(env);
  if (!send) throw new ApiError(503, 'ledger_unavailable', 'No local tally is configured (TALLY_ORIGIN)');
  const origin = env.TALLY_ORIGIN || DEFAULT_ORIGIN;
  const requests = [
    ['/v1/dev/topups', { credit_microdollars: amount }, 'topup'],
    [`/v1/allowances/${SERVICE}`, { amount_microdollars: amount }, 'allowance']
  ];
  for (const [path, body, suffix] of requests) {
    const response = await send(
      new Request(`${origin}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `LocalDev ${account}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `cronly-dev-${suffix}-${key}`
        },
        body: JSON.stringify(body)
      })
    );
    if (!response.ok) throw new ApiError(502, 'ledger_refused', `Local tally refused ${path}`, { status: response.status });
  }
}
