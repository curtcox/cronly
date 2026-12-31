import { COST_POLICY as C } from '../utils/cost-policy.js';
import { doRpc } from '../rpc/rpc-client.js';
import { alertRequest } from './alert-webhook.js';
import { observedCost } from './providers/cloudflare-usage.js';

async function collectAccountMetrics(env, day) {
  let revenue = 0;
  let estimated = 0;
  let cursor;
  do {
    const page = await doRpc(env, 'SAFETY', 'global', 'accounts', { cursor });
    for (const { account } of page.items) {
      const metric = await doRpc(env, 'ACCOUNTS', account, 'metrics', { period: day });
      revenue += metric.spent_microdollars || 0;
      estimated += metric.estimated_cost_microdollars || 0;
      await doRpc(env, 'ACCOUNTS', account, 'maintenance');
    }
    cursor = page.next_cursor;
  } while (cursor);
  return { revenue, estimated };
}

async function resumeCostPausedAccounts(env) {
  let pending;
  do {
    pending = await doRpc(env, 'SAFETY', 'global', 'resume-accounts');
    for (const { account, version } of pending.items) {
      await doRpc(env, 'ACCOUNTS', account, 'resume-cost-jobs');
      await doRpc(env, 'SAFETY', 'global', 'resumed-account', { account, version });
    }
  } while (pending.more);
}

/** Reconcile daily infrastructure against prepaid revenue; stale/missing analytics stops runs. */
export async function runCostMonitor(env, now = Date.now()) {
  if (env.ENVIRONMENT === 'local') return { local: true };
  const { version } = await doRpc(env, 'SAFETY', 'global', 'begin-monitor');
  let report;
  try {
    const observed = await observedCost(env, now);
    const day = new Date(now - 86400000).toISOString().slice(0, 10);
    const { revenue, estimated } = await collectAccountMetrics(env, day);
    // The ledger estimate includes Queue operations and sandbox activation; take the
    // higher total until all billable datasets are available in the operator account.
    const cost = Math.max(observed, estimated);
    const projectedLoss = Math.max(0, (cost - revenue * C.revenueKept) * 30);
    report = {
      checked_at: now,
      day,
      observed_microdollars: observed,
      estimated_microdollars: estimated,
      revenue_microdollars: revenue,
      projected_loss_microdollars: Math.ceil(projectedLoss),
      brake: projectedLoss > C.projectionBrakeCents * 10000,
      method: 'Cloudflare Worker/DO observations with conservative ledger allowance for Queue/sandbox costs'
    };
  } catch {
    report = {
      checked_at: now,
      brake: true,
      reason: 'Analytics missing, incomplete or unavailable; operator must investigate'
    };
  }
  report = await doRpc(env, 'SAFETY', 'global', 'record', { report, version });
  if (report.superseded) return report;
  if (!report.brake) await resumeCostPausedAccounts(env);
  if (report.brake && env.ALERT_WEBHOOK_URL) {
    const text = 'cronly cost safety brake is active. Inspect the private safety report.';
    const [url, init] = alertRequest(env.ALERT_WEBHOOK_URL, { title: 'cronly cost brake', text, priority: 5, json: { text } });
    await fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  }
  return report;
}
