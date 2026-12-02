import { jobAudience } from './job-templates.js';
import { worstCaseCost, dbaVerifications, COST_POLICY } from './cost-policy.js';
export const PRICES = Object.freeze({ run: 79, hook: 5, change: 100, read: 21, readJob: 2, jsActivation: 3300, jsCpuMs: 0.05, jsSubrequest: 5, proseBase: 500, proseMarkup: 1.64, minimumDepositCents: 500, dbaRequest: 7, dbaJobProof: 20, dbaDecision: 58, siteEvent: 51, accountEvent: 69, dbaUnattendedCheck: 11 });
/**
 * Quote the maximum integer charge before any billable work starts. `dba` is a request
 * authenticated by a devicebasedauth.org credential (`true`, or the number of verifications when
 * it answered timed challenges first): its reads, runs (including unattended attempts) and job-broker operations
 * carry `dbaRequest` per verification. Other operations' margins already cover that.
 */
export function price(op, action = {}, { dba = false, unattended = false } = {}) {
  if (op === 'one_shot') return PRICES.change;
  return operationPrice(op, action) + (['read', 'run', 'hook', 'dba_job'].includes(op) ? dbaVerifications(dba) * PRICES.dbaRequest : 0) +
    (unattended && dbaVerifications(dba) && ['run', 'hook'].includes(op) ? PRICES.dbaUnattendedCheck : 0);
}
function operationPrice(op, action) {
  if (op === 'dba_job_proof') return PRICES.dbaJobProof;
  if (op === 'dba_job') return PRICES.change;
  if (op === 'dba_link') return PRICES.change;
  if (op === 'dba_decision') return PRICES.dbaDecision;
  if (op === 'site_event') return PRICES.siteEvent;
  if (op === 'account_event') return PRICES.accountEvent;
  if (op === 'run' || op === 'hook') return PRICES.run + (jobAudience(action) ? PRICES.dbaJobProof : 0) + (op === 'hook' ? PRICES.hook : 0) + (action.type === 'javascript' ? PRICES.jsActivation + Math.ceil(action.cpu_ms * PRICES.jsCpuMs) + action.subrequests * PRICES.jsSubrequest : 0);
  if (op === 'read') return PRICES.read + PRICES.readJob * (action.job_count || 0);
  return PRICES[op] ?? 0;
}
/** Assert a price preserves the required margin after payment losses. */
export function passesFloor(op, action, options) { return price(op, action, options) * COST_POLICY.revenueKept >= COST_POLICY.minimumMargin * Math.ceil(worstCaseCost(op, action, options)); }
