import { assert } from '../utils/errors.js';

const PREFIX = 'dba-job-expiry:';
// Signed starts remain valid for 10 minutes. Issuer tickets last at most one hour,
// and verifiers allow 60 seconds of clock skew after a credential expires.
export const JOB_APPROVAL_WINDOW_MS = 70 * 60000 + 60000;
const indexKey = (name, deadline) => `${PREFIX}${String(deadline).padStart(16, '0')}:${name}`;

/** Bound even an interrupted setup whose ticket/credential response never reached Cronly. */
export async function retainJobCredential(tx, name, row, lifetimeSeconds) {
  const deadline = Date.now() + lifetimeSeconds * 1000 + JOB_APPROVAL_WINDOW_MS;
  const key = indexKey(name, deadline);
  const value = { name, deadline };
  assert(new TextEncoder().encode(key + JSON.stringify(value)).length <= 256, 'job_access_size', 'Job expiry index exceeds its storage allowance', 502);
  if (row.retention_deadline) await tx.delete(indexKey(name, row.retention_deadline));
  row.retention_deadline = deadline;
  await tx.put(key, value);
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > deadline) await tx.setAlarm(deadline);
}

/** Remove only keys whose latest possible issued credential is no longer usable. */
export async function pruneJobCredentials(tx, now) {
  // A sorted, bounded index avoids scanning all encrypted keys at every run-hold alarm.
  for (let count = 0; count < 25; count++) {
    const [entry] = await tx.list({ prefix: PREFIX, limit: 1 });
    if (!entry) return null;
    const [key, { name, deadline }] = entry;
    if (deadline > now) return deadline;
    const row = await tx.get(`dba-job:${name}`);
    if (row?.retention_deadline === deadline) await tx.delete(`dba-job:${name}`);
    await tx.delete(key);
  }
  const [next] = await tx.list({ prefix: PREFIX, limit: 1 });
  return next ? Math.max(now + 1000, next[1].deadline) : null;
}
