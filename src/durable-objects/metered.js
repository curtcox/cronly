import { assert } from '../utils/errors.js';
import { operationRule } from '../utils/operation-registry.js';
import { meterQuote } from '../utils/pricing.js';
import { dbaVerifications } from '../utils/cost-policy.js';
import { charge, reserve } from './ledger.js';

/**
 * Apply a registered price inside the caller's storage transaction. A preview skips
 * ledger preparation and work. Paid work receives the charge receipt or open hold
 * in the same transaction and must leave external I/O to its coordinator.
 * @param {any} tx
 * @param {import('../utils/operation-registry.js').OperationName} op
 * @param {{
 *   id?: string,
 *   dry_run?: boolean,
 *   now?: number,
 *   activity?: Record<string, any>,
 *   max_price?: number,
 *   prepare?: (amount: number) => any,
 *   action?: Record<string, any>,
 *   dba?: boolean | number,
 *   unattended?: boolean,
 *   units?: number
 * }} options
 * @param {(receipt: any) => any} [work]
 */
export async function metered(tx, op, { id, dry_run, now, activity, max_price, prepare, ...pricing }, work) {
  const rule = operationRule(op);
  assert(rule?.billing, 'ledger_invariant', 'Invalid ledger state', 500);
  const quote = meterQuote(op, pricing);
  const amount = quote.quote_microdollars;
  if (max_price !== undefined) {
    assert(Number.isSafeInteger(max_price) && amount <= max_price, 'price_changed', 'Execution exceeds the approved one-shot price limit', 409);
  }
  if (dry_run) return quote;
  const record = {
    ...await prepare?.(amount), id, amount, kind: rule.ledgerKind || op,
    ...(dbaVerifications(pricing.dba) ? { dba: pricing.dba } : {})
  };
  const receipt = rule.billing === 'hold'
    ? await reserve(tx, record, now, activity)
    : await charge(tx, record, now);
  return work ? work(receipt) : receipt;
}
