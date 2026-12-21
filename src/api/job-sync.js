import { doRpc } from '../rpc/rpc-client.js';

/** Best-effort trigger of durable job-sync outbox after a non-dry-run definition change. */
export async function syncJobsBestEffort(env, account) {
  try {
    await doRpc(env, 'ACCOUNTS', account, 'sync-jobs');
  } catch {
    /* The durable outbox handles recovery. */
  }
}
