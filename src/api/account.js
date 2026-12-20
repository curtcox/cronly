import { devFund } from '../durable-objects/tally.js';
import { summaryCredentialIds } from '../services/summary-credentials.js';
import { assert, readJson } from '../utils/errors.js';
import { doRpc } from '../durable-objects/rpc-client.js';

/** Return the signed-in account's balance and job runtime summary. */
export function account(_route, _request, env, auth) {
  return doRpc(env, 'ACCOUNTS', auth.account, 'account');
}

/** Read account money and requested credential spending without scanning jobs. */
export function dbaSummary(_route, request, env, auth) {
  const credentials = summaryCredentialIds(new URL(request.url).searchParams.get('credentials'));
  return doRpc(env, 'ACCOUNTS', auth.account, 'dba-summary', { credentials });
}

/** Read a page of the account's most recent audit entries. */
export function audit(_route, request, env, auth) {
  const cursor = new URL(request.url).searchParams.get('cursor');
  return doRpc(env, 'ACCOUNTS', auth.account, 'list', { prefix: 'audit:', reverse: true, cursor });
}

/** Fund the account in local tally for development. */
export async function devDeposit(_route, request, env, auth) {
  assert(env.ENVIRONMENT === 'local', 'not_found', 'Not found', 404);
  const { amount_microdollars: amount } = await readJson(request);
  assert(Number.isSafeInteger(amount) && amount > 0, 'invalid_money', 'Expected positive integer micro-dollars');
  if (new URL(request.url).searchParams.get('dry_run') === '1') {
    return { quote_microdollars: 0, cost_microdollars: 0, development_credit_microdollars: amount };
  }
  const { tally_account: account } = await doRpc(env, 'ACCOUNTS', auth.account, 'account');
  assert(account, 'dba_link_required', 'Link a devicebasedauth.org account to pay for cronly', 402);
  await devFund(env, account, amount, request.headers.get('Idempotency-Key') || crypto.randomUUID());
  const { balance_microdollars } = await doRpc(env, 'ACCOUNTS', auth.account, 'tally-refresh');
  return { development_credit_microdollars: amount, balance_microdollars, cost_microdollars: 0 };
}
