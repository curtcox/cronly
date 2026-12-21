import { operationRule } from './operation-registry.js';
import { worstCaseCost, dbaVerifications, ledgerTerm, COST_POLICY } from './cost-policy.js';
export const PRICES = Object.freeze({ run: 84, hook: 5, change: 100, read: 23, readJob: 2, jsActivation: 3300, jsCpuMs: 0.05, jsSubrequest: 5, proseBase: 500, dbaRequest: 7, dbaJob: 102, dbaJobProof: 22, dbaDecision: 59, siteEvent: 53, accountEvent: 71, dbaUnattendedCheck: 11 });
/** @typedef {import('./operation-registry.js').OperationName | keyof typeof PRICES} PriceKey */
/**
 * Quote the maximum integer charge before any billable work starts. `dba` is a request
 * authenticated by a devicebasedauth.org credential (`true`, or the number of verifications when
 * it answered timed challenges first): its reads, runs (including unattended attempts) and job-broker operations
 * carry `dbaRequest` per verification. Other operations' margins already cover that.
 * @param {PriceKey} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function price(op, action = {}, { dba = false, unattended = false } = {}) {
  const rule = operationRule(op);
  const verifications = dbaVerifications(dba);
  const surcharge = rule?.dbaSurcharge ? verifications * PRICES.dbaRequest : 0;
  const check = unattended && verifications && rule?.unattendedCheck ? PRICES.dbaUnattendedCheck : 0;
  return (rule?.price(PRICES, action) ?? (Object.hasOwn(PRICES, op) ? PRICES[op] : 0)) + surcharge + check;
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
export function floorCost(op, action, options, p = price(op, action, options)) { return COST_POLICY.minimumMargin * (Math.ceil(worstCaseCost(op, action, options)) + ledgerTerm(p)); }
/**
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function passesFloor(op, action, options) { const p = price(op, action, options); return p * COST_POLICY.revenueKept >= floorCost(op, action, options, p); }
