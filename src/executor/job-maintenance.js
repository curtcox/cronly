import { doRpc } from '../rpc/rpc-client.js';
import { renewJobAccess, retireJobAccess } from './job-coordinator.js';

/** Queue redelivery shares durable attempt counters; no delivery invents a new paid id. */
export async function consumeJobMaintenance(message, env) {
  const { account, name, task, id, jkt } = message.body;
  if (!['renew', 'retire'].includes(task)) {
    message.ack();
    return;
  }
  const state = await doRpc(env, 'ACCOUNTS', account, 'job-dba-task', { name, task, id, jkt });
  if (state.stale) {
    message.ack();
    return;
  }
  // One queue message performs the bounded issuer sequence. External waits remain in
  // this Worker turn; only short storage/crypto operations run inside AccountDO.
  const limit = task === 'renew' ? 3 : 5;
  for (let attempt = 0; attempt < limit; attempt++) {
    try {
      const result = task === 'renew' ? await renewJobAccess(env, account, name, { id }) : await retireJobAccess(env, account, name);
      if (task === 'renew') {
        const next = await doRpc(env, 'ACCOUNTS', account, 'job-dba-task', { name, task, id, jkt });
        if (next.stale || result.status !== 'active' || result.maintenance_paused) break;
      } else if (['off', 'retired', 'needs_attention'].includes(result.status)) break;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) break;
      throw error;
    }
  }
  message.ack();
}
