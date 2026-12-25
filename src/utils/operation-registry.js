import { jobAudience } from './job-templates.js';

function proofCost(c) {
  // Six fresh signatures, including hold counters, link and watch reads, and signing CPU.
  return 6 * c.rowWritten + 18 * c.doRequest + 100 * c.workerCpuMs + 150 * c.rowRead + c.storageKBMonth + 0.5 * c.doSecond;
}

// `measured_cpu_ms` is set only at settlement, once Cloudflare has reported the run's CPU time.
function javascriptCost(c, action) {
  const cpu = action.measured_cpu_ms ?? action.cpu_ms + c.jsCpuOverrunMs;
  // The tail reports the CPU time to the account, which the executor asks for up to four times.
  const report = 5 * c.doRequest + 4 * c.workerCpuMs;
  return c.dynamicWorkerDay + c.workerRequest + cpu * c.workerCpuMs + report + action.subrequests * c.jsSubrequest;
}

function javascriptPrice(p, action) {
  const held = Math.ceil(action.cpu_ms * p.jsCpuMs) + p.jsCpuOverrun;
  const cpu = action.measured_cpu_ms === undefined
    ? held
    : Math.min(held, Math.max(p.jsCpuMinimum, Math.ceil(action.measured_cpu_ms * p.jsCpuMs)));
  return p.jsActivation + cpu + action.subrequests * p.jsSubrequest;
}

function runCost(c, action, hookCost = 0) {
  const base = c.runDoRequests * c.doRequest + c.runRowWrites * c.rowWritten + 6 * c.queueOperation +
    c.runWorkerRequests * c.workerRequest + 20 * c.workerCpuMs + 16 * c.storageKBMonth +
    c.doSecond * 0.2 + 3000 * c.rowRead;
  // For AI actions, the account pays DBA's model charges. Cronly pays for the HTTP run and proofs.
  const javascript = action.type === 'javascript' ? javascriptCost(c, action) : 0;
  return base + (jobAudience(action) ? proofCost(c) : 0) + hookCost + javascript;
}

function runPrice(p, action, hookPrice = 0) {
  const javascript = action.type === 'javascript' ? javascriptPrice(p, action) : 0;
  return p.run + (jobAudience(action) ? p.dbaJobProof : 0) + hookPrice + javascript;
}

function siteEventCost(c) {
  // Charge, outbox, alarm and up to two attempts with a fresh DBA token per attempt.
  // A refusal also clears the consent row.
  return 7 * c.rowWritten + 2 * c.doRequest +
    2 * (3 * c.queueOperation + c.workerRequest + c.dbaEventToken + 6 * c.workerCpuMs) +
    2 * c.storageKBMonth;
}

const changeRate = { cost: c => c.changeBase, price: p => p.change, absorbsDbaVerifications: true };

// Each operation declares its cost, charge, surcharges and public quote input together.
// The two functions receive the published rates so the model can also evaluate candidate rates.
export const OPERATIONS = Object.freeze({
  run: {
    cost: runCost, price: runPrice, dbaSurcharge: true, unattendedCheck: true,
    quote: 'job', foregroundDba: true, publicCost: true, billing: 'hold'
  },
  hook: {
    cost: (c, action) => runCost(c, action, c.hookOverhead), price: (p, action) => runPrice(p, action, p.hook),
    dbaSurcharge: true, unattendedCheck: true, quote: 'job', publicCost: true, billing: 'hold', ledgerKind: 'run'
  },
  change: { ...changeRate, quote: 'flat', publicCost: true, billing: 'charge' },
  secret_rotation: { ...changeRate, billing: 'hold', ledgerKind: 'change' },
  read: {
    cost: (c, { job_count }) => c.readBase + (job_count || 0) * c.readPerJob,
    price: (p, { job_count }) => p.read + p.readJob * (job_count || 0),
    dbaSurcharge: true, quote: 'read', publicCost: true, billing: 'charge'
  },
  // DBA bills cronly for the OIDC login or online decision, in addition to local bookkeeping.
  dba_link: { cost: c => c.changeBase + c.dbaLogin, price: p => p.dbaLink, publicCost: true, billing: 'charge', ledgerKind: 'change' },
  dba_decision: { cost: c => c.changeBase + c.dbaDecision, price: p => p.dbaDecision, publicCost: true, billing: 'hold' },
  prose: {
    // Hold and settlement, frozen config and proposal, three broker calls, and read-only tools.
    cost: c => 2 * c.workerRequest + 40 * c.workerCpuMs + (12 + c.maxJobs) * c.doRequest +
      12 * c.rowWritten + 100 * c.maxJobs * c.rowRead + 4 * c.storageKBMonth + 0.5 * c.doSecond,
    price: p => p.proseBase, absorbsDbaVerifications: true, quote: 'flat', publicCost: true, billing: 'hold'
  },
  one_shot: {
    // Up to 8 KiB for a 30-day horizon and 30-day retention, 100-row scans, five claim/recovery
    // turns, receipts, pruning and alarms. A separate prepaid hold covers execution.
    cost: c => 25 * c.rowWritten + 12 * c.doRequest + 2 * c.workerRequest + 1000 * c.rowRead +
      8 * 2 * c.storageKBMonth + c.doSecond + 30 * c.workerCpuMs,
    price: p => p.oneShot, dbaSurcharge: true, publicCost: true, billing: 'charge'
  },
  dba_job_proof: { cost: proofCost, price: p => p.dbaJobProof },
  dba_job: {
    // Bounded issuer retries and private state, key rotation and five queued retirement attempts.
    cost: c => 20 + 20 * c.rowWritten + 20 * c.doRequest + 12 * c.workerRequest +
      15 * c.queueOperation + 100 * c.workerCpuMs + 25 * c.storageKBMonth + 0.5 * c.doSecond + 500 * c.rowRead,
    price: p => p.dbaJob, dbaSurcharge: true, billing: 'charge'
  },
  site_event: { cost: siteEventCost, price: p => p.siteEvent, billing: 'charge' },
  account_event: {
    // Adds the low-balance edge row and a receipt to DBA after publishing.
    cost: c => siteEventCost(c) + c.rowWritten + c.dbaEventReceipt + 2 * c.workerCpuMs,
    price: p => p.accountEvent, billing: 'charge'
  }
});

/** @typedef {keyof typeof OPERATIONS} OperationName */

/**
 * Resolve registered operations without inheriting properties from Object.prototype.
 * @param {OperationName | string} op
 * @returns {Record<string, any> | undefined}
 */
export function operationRule(op) {
  return Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : undefined;
}
