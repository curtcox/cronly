import { worstCaseCost, COST_POLICY } from '../utils/cost-policy.js';
import { price, PRICES } from '../utils/pricing.js';
import { operationRule } from '../utils/operation-registry.js';
import { assert } from '../utils/errors.js';
import { accountMoney, accountMetric, updateAccountMetric } from './account-money.js';
import { getHold, listHolds, putHold } from './hold-storage.js';
import { ownValue } from '../utils/records.js';
import { localFunds, leaseShort, linkRequired, tallyAccount } from './tally.js';
import { money } from '../utils/money.js';

/**
 * The account's funds, read inside the same storage transaction. Money is held in tally: the
 * balance is the user's cronly allowance there as last reported (less unsettled use), and what
 * may be spent right now is the local lease (`spendable_microdollars`).
 */
export async function funds(tx) {
  const state = await accountMoney(tx);
  const account = await tallyAccount(tx);
  const holds = await listHolds(tx, state);
  const held = holds.reduce((sum, h) => sum + h.amount, 0);
  const meter = account ? await localFunds(tx).state(account) : null;
  return {
    balance_microdollars: (meter?.allowance_microdollars || 0) + held,
    held_microdollars: held,
    spendable_microdollars: meter?.remaining_microdollars || 0,
    tally_account: account,
    holds
  };
}
// Budget counters share the two account summary writes. Keep reading old counters
// until each job/key first settles in that period; no bulk migration is needed.
async function budgetSpent(tx, metric, kind, id, period) {
  return ownValue(metric?.budget_spent?.[kind], id) ?? (await tx.get(`spent:${kind}:${id}:${period}`)) ?? 0;
}
/** Daily and monthly caps of the job and of the authorizing key, counting every outstanding hold. */
async function assertBudgets(tx, args, holds, { day, month }) {
  for (const [kind, id, budget] of [['job', args.job, args.budget], ['key', args.key_id, args.key_budget]]) {
    if (!id || !budget) continue;
    for (const [window, period] of [['day', day], ['month', month]]) {
      const limit = budget[window];
      if (limit === undefined || limit === null) continue;
      money(limit);
      const metric = await accountMetric(tx, period);
      const spent = await budgetSpent(tx, metric, kind, id, period);
      const pending = holds.filter(h => h[kind === 'job' ? 'job' : 'key_id'] === id && h[window] === period).reduce((sum, h) => sum + h.amount, 0);
      assert(spent + pending + args.amount <= limit, `${kind === 'key' ? 'key_' : ''}budget_${window}`, `${kind} ${window} budget exceeded`, 402);
    }
  }
}
// Both durable reservations and immediate charges enforce the same funds and caps.
async function reservation(tx, args, now, immediate = false) {
  money(args.amount);
  assert(args.amount > 0, 'invalid_money', 'Reservation must be positive');
  const prior = await getHold(tx, args.id) || await tx.get(`receipt:${args.id}`);
  if (prior) return { ...prior, duplicate: true };
  const { holds, tally_account: account } = await funds(tx);
  if (!account) throw linkRequired(args.amount);
  // Funds first, then budgets, and nothing is written until both pass: a refusal stays write-free.
  const local = localFunds(tx, now);
  const lease = await local.state(account);
  if (lease.withdrawal_pending || lease.remaining_microdollars < args.amount) {
    throw leaseShort(account, args.amount, { needed_microdollars: args.amount - lease.remaining_microdollars });
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  await assertBudgets(tx, args, holds, { day, month });
  // An immediate charge settles with a single authorize write; a reservation holds its maximum.
  if (!immediate) assert((await local.reserve(account, args.amount, { id: args.id })).ok, 'ledger_invariant', 'Invalid ledger state', 500);
  return { ...args, tally_account: account, day, month, created_at: now, expires_at: now + (args.ttl_ms || 120000), settled: false };
}
/** Reserve before any external work; budgets include every outstanding hold. */
export async function reserve(tx, args, now = Date.now(), activity) {
  const hold = await reservation(tx, args, now);
  if (hold.duplicate) return hold;
  await putHold(tx, hold, activity);
  const alarm = await tx.getAlarm();
  if (!alarm || alarm > hold.expires_at) await tx.setAlarm(hold.expires_at);
  return hold;
}
/**
 * Settle once, releasing unused credit. Expired holds are charged in full, and so is the CPU time
 * of a JavaScript run unless `cpuMs` says what Cloudflare measured.
 * @param {any} tx
 * @param {string} id
 * @param {number} actual
 * @param {number} [now]
 * @param {number} [cpuMs]
 */
export async function settle(tx, id, actual, now = Date.now(), cpuMs) {
  money(actual);
  if (cpuMs !== undefined) money(cpuMs);
  const hold = await getHold(tx, id) || await tx.get(`receipt:${id}`);
  assert(hold, 'unknown_hold', 'Reservation not found', 404);
  return settleReservation(tx, hold, actual, now, { cpuMs });
}
/** Bill work completed in this transaction, without writing a transient hold or alarm. */
export async function charge(tx, args, now = Date.now()) {
  // Fixed-price broker work is paid in full before its Worker coordinator makes HTTP calls.
  const rule = operationRule(args.kind);
  assert(rule?.billing === 'charge' && !rule.ledgerKind, 'invalid_charge', 'External work requires a durable reservation');
  const hold = await reservation(tx, args, now, true);
  return settleReservation(tx, hold, hold.amount, now, { immediate: !hold.duplicate });
}
/** The held CPU time a JavaScript run did not use. */
function unusedCpu(hold, cpuMs) {
  const action = hold.execution?.action;
  if (cpuMs === undefined || action?.type !== 'javascript') return 0;
  return price('run', action) - price('run', { ...action, measured_cpu_ms: cpuMs });
}

async function settleActivationMaximum(tx, hold, actual, now, unused) {
  let maximum = (hold.actual_price ?? hold.amount) - unused;
  if (!hold.activation_day) return maximum;
  const activationKey = `activation:${hold.execution.version}:${hold.activation_day}`;
  // Concurrent claims each retain the full hold until one activation is paid.
  // A refunded/braked claim must not give later executions a free activation.
  if (await tx.get(activationKey)) {
    maximum = Math.min(maximum, hold.amount - unused - PRICES.jsActivation);
  } else if (Math.min(hold.amount, actual, maximum) >= PRICES.jsActivation) {
    await tx.put(activationKey, { created_at: now });
  }
  return maximum;
}

async function commitTallySettlement(tx, hold, amount, now, immediate) {
  if (!hold.tally_account) return;
  const local = localFunds(tx, now);
  const opening = (await local.state(hold.tally_account)).flush_at === null;
  const committed = /** @type {any} */ (
    immediate
      ? await local.authorize(hold.tally_account, amount)
      : await local.commit({ id: hold.id, account: hold.tally_account }, amount)
  );
  assert(committed.ok, 'ledger_invariant', 'Invalid ledger state', 500);
  // Settlement runs from the alarm: arm it when this charge opens a settlement window or makes
  // one due. Later charges in an open window keep the alarm already set.
  if (committed.flush_at !== null && (opening || committed.settle_due)) {
    const alarm = await tx.getAlarm();
    if (alarm === null || alarm > committed.flush_at) await tx.setAlarm(committed.flush_at);
  }
}

function estimateSettlementCost(hold, amount, activationPaid, cpuMs) {
  if (hold.kind === 'prose') return amount > 0 ? worstCaseCost('prose') : 0;
  const operation = hold.kind === 'run' && hold.execution?.trigger === 'webhook' ? 'hook' : hold.kind;
  // A hold of an unregistered kind must still settle; count its whole charge as cost.
  if (!operationRule(operation)) return amount;
  const action = hold.execution?.action || { job_count: hold.read_job_count || 0 };
  const base = worstCaseCost(operation, { ...action, measured_cpu_ms: cpuMs }, { dba: hold.dba });
  const discountedActivation =
    action.type === 'javascript' && activationPaid ? COST_POLICY.dynamicWorkerDay : 0;
  return base - discountedActivation;
}

async function updatedBudgetSpent(tx, metric, hold, period, amount) {
  const budget_spent = { ...metric.budget_spent };
  for (const [kind, value] of [
    ['job', hold.job],
    ['key', hold.key_id]
  ]) {
    if (!value) continue;
    const total = (await budgetSpent(tx, metric, kind, value, period)) + amount;
    budget_spent[kind] = { ...budget_spent[kind], [value]: total };
  }
  return budget_spent;
}

async function recordSettlementMetrics(tx, state, hold, amount, estimate) {
  const jobGroup = hold.job || hold.kind || 'other';
  const actionGroup = hold.action || hold.kind || 'other';
  const runIncrement = hold.kind === 'run' ? 1 : 0;
  for (const period of [hold.day, hold.month]) {
    const existing = await accountMetric(tx, period, state);
    const metric = typeof existing === 'number' ? { spent_microdollars: existing } : existing || {};
    const budget_spent = await updatedBudgetSpent(tx, metric, hold, period, amount);
    await updateAccountMetric(tx, state, {
      period,
      budget_spent,
      run_count_by_job: {
        ...metric.run_count_by_job,
        [jobGroup]: (ownValue(metric.run_count_by_job, jobGroup) ?? 0) + runIncrement
      },
      by_job: { ...metric.by_job, [jobGroup]: (ownValue(metric.by_job, jobGroup) ?? 0) + amount },
      by_action: { ...metric.by_action, [actionGroup]: (ownValue(metric.by_action, actionGroup) ?? 0) + amount },
      spent_microdollars: (metric.spent_microdollars || 0) + amount,
      estimated_cost_microdollars: (metric.estimated_cost_microdollars || 0) + estimate
    });
  }
}

/**
 * @param {any} tx
 * @param {any} hold
 * @param {number} actual
 * @param {number} now
 * @param {{ immediate?: boolean, cpuMs?: number }} [options]
 */
async function settleReservation(tx, hold, actual, now, { immediate = false, cpuMs } = {}) {
  if (hold.settled) return hold;
  const id = hold.id;
  const unused = unusedCpu(hold, cpuMs);
  const maximum = await settleActivationMaximum(tx, hold, actual, now, unused);
  const amount = Math.min(hold.amount, actual, maximum);
  const state = await accountMoney(tx);
  // The charge lands in this same commit. Holds from before tally have no lease to commit to.
  await commitTallySettlement(tx, hold, amount, now, immediate);
  const compact = state.holds?.some(item => item.id === id);
  if (compact) state.holds = state.holds.filter(item => item.id !== id);
  const estimate = Math.ceil(estimateSettlementCost(hold, amount, maximum < hold.amount - unused, cpuMs));
  await recordSettlementMetrics(tx, state, hold, amount, estimate);
  // The compact holds and the active summaries commit together with the charge.
  await tx.put('balance', state);
  const { execution: _execution, ...receipt } = hold;
  const result = {
    ...receipt,
    ...(hold.activation_day ? { actual_price: maximum } : {}),
    settled: true,
    charged: amount,
    settled_at: now
  };
  // The permanent receipt is also the reservation tombstone; duplicates cannot spend twice.
  if (!immediate && !compact) await tx.delete(`hold:${id}`);
  await tx.put(`receipt:${id}`, result);
  return result;
}
