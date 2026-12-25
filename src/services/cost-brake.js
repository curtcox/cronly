import { doRpc } from '../rpc/rpc-client.js';

/**
 * Whether the cost brake stops new spending: the operator's hard stop, or the safety monitor's
 * report. Outside local mode a deployment without the monitor is stopped too, because nothing
 * bounds its costs (PRINCIPLES.md §4.3.2).
 */
export async function costBraked(env) {
  if (env.COST_SAFETY_HARD_STOP === 'true') return true;
  if (!env.SAFETY) return env.ENVIRONMENT !== 'local';
  return (await doRpc(env, 'SAFETY', 'global', 'status')).brake !== false;
}
