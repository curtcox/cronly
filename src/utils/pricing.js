import { operationRule } from './operation-registry.js';
import { assert } from './errors.js';
import { worstCaseCost, dbaVerifications, ledgerTerm, COST_POLICY } from './cost-policy.js';
export const PRICES = Object.freeze({
  run: 79,
  hook: 5,
  change: 71,
  read: 23,
  readJob: 2,
  jsActivation: 3300,
  jsCpuMs: 0.05,
  // Held for the 2,000 ms Cloudflare lets a run use past its limit; settlement keeps the measured part.
  jsCpuOverrun: 100,
  jsCpuMinimum: 5,
  jsSubrequest: 3,
  proseBase: 500,
  dbaRequest: 7,
  dbaJob: 102,
  dbaJobProof: 22,
  dbaDecision: 59,
  dbaLink: 59,
  oneShot: 58,
  siteEvent: 53,
  accountEvent: 71,
  dbaUnattendedCheck: 9
});

/** PRINCIPLES.md §4.2.2: no price should keep more than half of kept revenue as margin. */
export const MARGIN_CEILING = 0.5;
/** @typedef {import('./operation-registry.js').OperationName | keyof typeof PRICES} PriceKey */
/**
 * Quote the maximum integer charge before any billable work starts. `dba` is a request
 * authenticated by a devicebasedauth.org credential (`true`, or the number of verifications when
 * it answered timed challenges first): its reads, runs (including unattended attempts) and job-broker operations
 * carry `dbaRequest` per verification. Other operations' margins already cover that.
 * A missing or malformed price is refused, never quoted as free (PRINCIPLES.md §4.3.2).
 * @param {PriceKey} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function price(op, action = {}, { dba = false, unattended = false } = {}) {
  const rule = operationRule(op);
  const verifications = dbaVerifications(dba);
  const surcharge = rule?.dbaSurcharge ? verifications * PRICES.dbaRequest : 0;
  const check = unattended && verifications && rule?.unattendedCheck ? PRICES.dbaUnattendedCheck : 0;
  const base = rule ? rule.price(PRICES, action) : Object.hasOwn(PRICES, op) ? PRICES[op] : NaN;
  const total = base + surcharge + check;
  assert(Number.isSafeInteger(total) && total >= 0, 'price_unavailable', 'This operation has no current price', 503);
  return total;
}
/**
 * Preview an operation without opening a hold or charging the account.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {{ action?: Record<string, any>, dba?: boolean | number, unattended?: boolean, units?: number }} [options]
 */
export function meterQuote(op, { action, dba, unattended, units = 1 } = {}) {
  return { quote_microdollars: units * price(op, action, { dba, unattended }), cost_microdollars: 0 };
}
/**
 * What a price `p` must cover, after the revenue haircut: the margin over the worst-case cost and the ledger term.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 * @param {number} [p]
 */
export function floorCost(op, action, options, p = price(op, action, options)) {
  return COST_POLICY.minimumMargin * (Math.ceil(worstCaseCost(op, action, options)) + ledgerTerm(p));
}
/**
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function passesFloor(op, action, options) {
  const p = price(op, action, options);
  return p * COST_POLICY.revenueKept >= floorCost(op, action, options, p);
}
/**
 * Share of kept revenue remaining after worst-case marginal cost and tally settlement at price `p`.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {number} p
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function marginAt(op, p, action = {}, options = {}) {
  const kept = p * COST_POLICY.revenueKept;
  return (kept - Math.ceil(worstCaseCost(op, action, options)) - ledgerTerm(p)) / kept;
}
/**
 * Current margin of `op` at its published price.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function margin(op, action = {}, options = {}) {
  return marginAt(op, price(op, action, options), action, options);
}
/**
 * Lowest integer price meeting the floor after payment losses and tally's share.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function floorPrice(op, action = {}, options = {}) {
  const baseCost = Math.ceil(worstCaseCost(op, action, options));
  let p = Math.ceil((COST_POLICY.minimumMargin * baseCost) / COST_POLICY.revenueKept);
  while (p * COST_POLICY.revenueKept < floorCost(op, action, options, p)) p++;
  return p;
}
/**
 * Highest integer price whose margin stays at or under the §4.2.2 50% ceiling.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function ceilingPrice(op, action = {}, options = {}) {
  let p = floorPrice(op, action, options);
  while (marginAt(op, p + 1, action, options) <= MARGIN_CEILING) p++;
  return p;
}
/**
 * True when `op` stays at or below the §4.2.2 50% margin ceiling.
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function passesCeiling(op, action = {}, options = {}) {
  return margin(op, action, options) <= MARGIN_CEILING;
}
