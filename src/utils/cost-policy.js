import { operationRule } from './operation-registry.js';
import { assert } from './errors.js';
// Provider list prices checked 2026-11-15; source links in docs/business/pricing.md.
export const COST_POLICY = Object.freeze({
  workerRequest: 0.30, workerCpuMs: 0.02, doRequest: 0.15,
  doSecond: 1.5625, rowWritten: 1, rowRead: 0.001, storageKBMonth: 0.2,
  queueOperation: 0.40, dynamicWorkerDay: 2000,
  hookOverhead: 2,
  // A request through the JavaScript gateway: a Worker and a DO request, a write to count it, a
  // sixth of the write that admits six to their hosts, 5 ms of CPU and row reads
  // (durable-objects/gateway-cost.test.js).
  jsSubrequest: 1.75,
  // Cloudflare stopped runs up to 2,049 ms past their limit (docs/acceptance/2026-12-25.md).
  jsCpuOverrunMs: 2100,
  changeBase: 20, readBase: 12, readPerJob: 1.2,
  revenueKept: 0.92, minimumMargin: 1.5,
  maxJobs: 100, newAccountMaxJobs: 10, concurrency: 10,
  destinationRequestsPerMinute: 60,
  // Annual loss budget (PRINCIPLES.md §4.3.1; owner 2026-12-16): $300/year, matching DBA.
  // The 30-day projected-loss brake is one twelfth of that ($25/month).
  lossBudgetCentsPerYear: 30000,
  projectionBrakeCents: 2500,
  // Own fixed cost (cronly.org domain, $11.20/year; owner 2026-12-16). Shared Cloudflare plan belongs to tally.
  fixedAnnualMicrodollars: 11200000,
  fixedMonthlyMicrodollars: Math.ceil(11200000 / 12),
  // Includes redirects, test-job setup, alarms that fire during and after the run, pruning, refused
  // retries and redelivery. The tally meter adds its lease row's write on reserve and on commit,
  // and an alarm (2026-12-25, durable-objects/run-cost.test.js).
  runRowWrites: 31, runDoRequests: 29, runWorkerRequests: 5,
  // tally's cost of one settlement (S, tally docs/PLAN.md §7, with one retry) and the settlement
  // amount that triggers it. Each price carries ceil(price × S / amount) for it (tally T4).
  tallySettlement: 21, tallySettleAmount: 10000,
  // devicebasedauth.org (its docs/business/pricing.md): online decisions and OIDC sign-ins are
  // billed to cronly as the cronly.org audience owner, including denials.
  dbaDecision: 15, dbaLogin: 15,
  // A site-event publish token (DBA B11 J7), billed to cronly as the source site's audience owner.
  dbaEventToken: 10,
  // An account event's receipt (DBA B11 J7), billed to cronly likewise.
  dbaEventReceipt: 10,
  // Verifying one DBA-authenticated request beyond an API key's cost: the DbaLinkDO lookup, the
  // shared DPoP replay claim (DO request, row write and its later delete), the account's
  // credential row (a write when it changes), the pushed-revocations read and ECDSA CPU.
  dbaVerification: 3.64
});
/**
 * A request answering timed DPoP challenges (`net.client.latency`) was verified once per
 * challenge it answered and once more: at most 1 + DBA's 5 samples (its NET_LIMITS.samples).
 */
export const DBA_MAX_VERIFICATIONS = 6;
/**
 * How many devicebasedauth.org verifications a request carries: `true` is one (a plain DBA
 * request), a positive integer is that many (capped), anything else none.
 */
export function dbaVerifications(dba) {
  if (dba === true) return 1;
  return Number.isSafeInteger(dba) && dba > 0 ? Math.min(dba, DBA_MAX_VERIFICATIONS) : 0;
}
/** The ledger's share of an action priced `price` µ$: one settlement per `tallySettleAmount`. */
export function ledgerTerm(price) {
  return Math.ceil(price * COST_POLICY.tallySettlement / COST_POLICY.tallySettleAmount);
}

/**
 * Conservative operation cost including inbound DBA verifications and unattended checks. An operation
 * whose cost has no bound is refused rather than counted as free (PRINCIPLES.md §4.3.2).
 * @param {import('./operation-registry.js').OperationName} op
 * @param {Record<string, any>} [action]
 * @param {{ dba?: boolean | number, unattended?: boolean }} [options]
 */
export function worstCaseCost(op, action = {}, { dba = false, unattended = false } = {}) {
  const rule = operationRule(op);
  // Operations that absorb DBA verifications (change, secret_rotation, prose) include up to
  // DBA_MAX_VERIFICATIONS (5 failed latency challenges + 1 passing verification) in their own worst case.
  const verifications = rule?.absorbsDbaVerifications ? DBA_MAX_VERIFICATIONS : dbaVerifications(dba);
  const check = unattended && verifications && rule?.unattendedCheck ? dbaUnattendedCheckCost(COST_POLICY) : 0;
  const cost = (rule ? rule.cost(COST_POLICY, action) : NaN) + verifications * COST_POLICY.dbaVerification + check;
  assert(Number.isFinite(cost) && cost >= 0, 'cost_unbounded', 'This operation has no cost bound', 503);
  return cost;
}
/**
 * An unattended DBA-attributed run re-checks its creator inside JobDO: before a retry's reservation
 * and again after the hold. Each may wait for one status fetch (bounded by DBA_FETCH_TIMEOUT_MS,
 * 2 s, billed as DO duration) and reads the credential row from the account (one DO request).
 */
export function dbaUnattendedCheckCost(c) {
  return 2 * (2 * c.doSecond + c.doRequest + 5 * c.rowRead);
}
