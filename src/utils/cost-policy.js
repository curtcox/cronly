import { jobAudience } from './job-templates.js';
// Provider list prices checked 2026-11-15; source links in docs/business/pricing.md.
export const COST_POLICY = Object.freeze({
  workerRequest: 0.30, workerCpuMs: 0.02, doRequest: 0.15,
  doSecond: 1.5625, rowWritten: 1, rowRead: 0.001, storageKBMonth: 0.2,
  queueOperation: 0.40, dynamicWorkerDay: 2000,
  revenueKept: 0.92, minimumMargin: 1.5,
  maxJobs: 100, newAccountMaxJobs: 10, concurrency: 10,
  destinationRequestsPerMinute: 60, projectionBrakeCents: 5000,
  // Includes redirects, test-job setup, alarms, pruning, refused retries and redelivery.
  // The tally meter adds its lease row's write on reserve and on commit, and the settlement alarm
  // when a run opens a settlement window (2026-12-09).
  runRowWrites: 35, runDoRequests: 27, runWorkerRequests: 5,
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
/**
 * Conservative bounds; queue retries and bookkeeping have explicit allowances. `dba` adds the
 * cost of verifying a devicebasedauth.org credential (once per `dbaVerifications`) on the
 * request that started the work.
 */
/** The ledger's share of an action priced `price` µ$: one settlement per `tallySettleAmount`. */
export function ledgerTerm(price) { return Math.ceil(price * COST_POLICY.tallySettlement / COST_POLICY.tallySettleAmount); }
export function worstCaseCost(op, action = {}, { dba = false, unattended = false } = {}) {
  return operationCost(op, action) + dbaVerifications(dba) * COST_POLICY.dbaVerification +
    (unattended && dbaVerifications(dba) && ['run', 'hook'].includes(op) ? dbaUnattendedCheckCost(COST_POLICY) : 0);
}
/**
 * An unattended DBA-attributed run re-checks its creator inside JobDO: before a retry's reservation
 * and again after the hold. Each may wait for one status fetch (bounded by DBA_FETCH_TIMEOUT_MS,
 * 2 s, billed as DO duration) and reads the credential row from the account (one DO request).
 */
export function dbaUnattendedCheckCost(c) { return 2 * (2 * c.doSecond + c.doRequest + 5 * c.rowRead); }
function operationCost(op, action) {
  const c = COST_POLICY;
  // B5: <=8 KiB for a <=30-day horizon and 30-day terminal metadata retention,
  // bounded 100-row scans, five claim/recovery turns, creation/cancellation receipts,
  // pruning and alarms. Execution is separately prepaid by the normal run hold.
  if (op === 'one_shot') return 25 * c.rowWritten + 12 * c.doRequest + 2 * c.workerRequest + 1000 * c.rowRead + 8 * 2 * c.storageKBMonth + c.doSecond + 30 * c.workerCpuMs;
  const base = c.runDoRequests * c.doRequest + c.runRowWrites * c.rowWritten + 6 * c.queueOperation + c.runWorkerRequests * c.workerRequest + 20 * c.workerCpuMs + 16 * c.storageKBMonth + c.doSecond * 0.2 + 3000 * c.rowRead;
  // Six fresh signatures: hold counters, local/global link and watch reads, crypto CPU,
  // bounded DO turns and counter storage. This is added before reserving the HTTP run.
  if (op === 'dba_job_proof') return 6 * c.rowWritten + 18 * c.doRequest + 100 * c.workerCpuMs + 150 * c.rowRead + c.storageKBMonth + 0.5 * c.doSecond;
  // An ai action is an HTTP run to DBA's broker: a request of at most ~100 KB and an answer of at
  // most 256 KiB parsed once (~2 ms, within the run's 20 ms); the model and DBA's broker fee are paid
  // by the owner's link and DBA balance, not by cronly.
  if (op === 'run' || op === 'hook') return base + (jobAudience(action) ? operationCost('dba_job_proof', {}) : 0) + (op === 'hook' ? 2 : 0) + (action.type === 'javascript' ? c.dynamicWorkerDay + c.workerRequest + action.cpu_ms * c.workerCpuMs + action.subrequests * 2.3 : 0);
  // A DBA link charges a change before cronly pays DBA for the OIDC sign-in; an online decision
  // is a durable hold settled after DBA answers (change-sized bookkeeping plus DBA's price).
  // Broker setup covers bounded issuer retries, private state (20 KiB for <=30 days plus the bounded approval window),
  // key rotation bookkeeping and at most five queued retirement attempts. HTTP waits
  // stay outside the DO. Incoming DBA verification is added separately above.
  if (op === 'dba_job') return 20 + 20 * c.rowWritten + 20 * c.doRequest + 12 * c.workerRequest + 15 * c.queueOperation + 100 * c.workerCpuMs + 25 * c.storageKBMonth + 0.5 * c.doSecond + 500 * c.rowRead;
  // A site event (DBA B11 J7): the charge (ledger, receipt and summaries), the outbox row and its
  // delete, the alarm that queues it, and at most two queued attempts, each one message (send,
  // read, delete), a consumer invocation, a fresh DBA token, signing and the subetha POST; a DBA
  // refusal also clears the stored consent (one DO request and row).
  // An account event: a site event, plus the low-balance edge row and one receipt to DBA after it
  // is published (its signing reused; parsing and the request ~2 ms).
  if (op === 'account_event') return operationCost('site_event', action) + c.rowWritten + c.dbaEventReceipt + 2 * c.workerCpuMs;
  if (op === 'site_event') return 7 * c.rowWritten + 2 * c.doRequest + 2 * (3 * c.queueOperation + c.workerRequest + c.dbaEventToken + 6 * c.workerCpuMs) + 2 * c.storageKBMonth;
  // Prose (DBA B13): the request, the hold and its settlement, the frozen account view and
  // proposal rows, up to three broker calls signed with the prose credential (signing and parsing
  // ~4 ms each) and the read-only tools: recent runs fan out to every job (one DO request and up to
  // 100 rows each) and the projection reads the account twice. Tokens and DBA's broker fee are
  // paid by the owner's link and DBA balance, not by cronly.
  if (op === 'prose') return 2 * c.workerRequest + 40 * c.workerCpuMs + (12 + c.maxJobs) * c.doRequest + 12 * c.rowWritten + 100 * c.maxJobs * c.rowRead + 4 * c.storageKBMonth + 0.5 * c.doSecond;
  if (op === 'dba_link') return 20 + c.dbaLogin;
  if (op === 'dba_decision') return 20 + c.dbaDecision;
  return op === 'change' ? 20 : op === 'read' ? 12 + (action.job_count || 0) * 1.2 : 0;
}
