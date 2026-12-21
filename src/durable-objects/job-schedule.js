// A bounded account schedule holds active jobs only. Encrypted historical keys use their
// separate expiry index; deleting many jobs cannot make every run alarm scan that history.
import { assert } from '../utils/errors.js';
import { digest } from '../utils/crypto.js';
import { claimOutboxEntry } from './outbox.js';
const SCHEDULE = 'dba-job-schedule';
const OUTBOX = 'dba-job-outbox:';
const RETIRE_WATCHDOG = 'dba-job-watchdog:';
const WATCHDOG_MS = 10 * 60000;
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
async function alarmBy(tx, at) {
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > at) await tx.setAlarm(at);
}

/** Keep at most 100 small active-job entries, charged to those jobs' broker operations. */
export async function syncJobSchedule(tx, name, row) {
  const prior = await tx.get(SCHEDULE) || [];
  const entries = prior.filter(item => item.name !== name);
  const job = row?.phase === 'active' ? await tx.get(`def:jobs:${name}`) : null;
  if (job?.enabled && !row.maintenance_paused && (!row.maintenance_id || row.queue_deadline)) {
    const item = { name, jkt: row.identity.jkt, at: row.queue_deadline || row.renew_at,
      ...(row.queue_deadline ? { watchdog: row.maintenance_id } : {}) };
    assert(Number.isSafeInteger(item.at) && bytes(item) + SCHEDULE.length + 2 <= 256, 'job_access_size', 'Invalid broker schedule entry', 502);
    entries.push(item);
  }
  assert(entries.length <= 100, 'job_limit', 'At most 100 active job credentials');
  entries.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  if (JSON.stringify(entries) !== JSON.stringify(prior)) {
    if (entries.length) await tx.put(SCHEDULE, entries);
    else await tx.delete(SCHEDULE);
  }
  if (entries.length) await alarmBy(tx, Math.max(Date.now() + 1000, entries[0].at));
}

/** Stage one prepaid cleanup message, with no key, credential or poll token in the queue. */
export async function queueJobTask(tx, account, name, row, task, id) {
  const message = { kind: 'job-maintenance', task, account, name, jkt: row.identity.jkt, id };
  assert(bytes(message) + new TextEncoder().encode(OUTBOX + name).length <= 1024, 'job_access_size', 'Job maintenance message exceeds its allowance', 502);
  await tx.put(OUTBOX + name, message);
  if (task === 'retire') {
    const at = Date.now() + WATCHDOG_MS;
    const key = `${RETIRE_WATCHDOG}${String(at).padStart(16, '0')}:${name}`;
    const watch = { name, jkt: row.identity.jkt, at };
    assert(bytes(watch) + key.length <= 512, 'job_access_size', 'Cleanup watchdog exceeds its allowance', 502);
    await tx.put(key, watch);
  }
  await alarmBy(tx, Date.now() + 1000);
}

/** A definition deletion or account unlink stops access in the same transaction. */
export async function stopJobBroker(tx, account, name) {
  const key = `dba-job:${name}`;
  const row = await tx.get(key);
  if (!row?.identity || ['retired', 'retiring', 'needs_attention'].includes(row.phase)) return;
  row.phase = 'retiring';
  row.retirement_attempts = 0;
  delete row.approval_url;
  delete row.queue_deadline;
  assert(bytes(row) <= 20 * 1024, 'job_access_size', 'Job state exceeds its storage allowance', 502);
  await tx.put(key, row);
  await syncJobSchedule(tx, name, row);
  await queueJobTask(tx, account, name, row, 'retire', `retire:${row.identity.jkt}`);
}

/** Process one due renewal per alarm. Every failure rolls back its whole payment transaction. */
export async function runDueJobTask(object) {
  let due;
  try {
    await object.storage.transaction(async tx => {
      due = (await tx.get(SCHEDULE) || [])[0];
      if (!due || due.at > Date.now()) {
        due = null;
        return;
      }
      const row = await tx.get(`dba-job:${due.name}`);
      if (!row?.identity || row.identity.jkt !== due.jkt) {
        await syncJobSchedule(tx, due.name, row);
        return;
      }
      if (due.watchdog) {
        await object.dispatch(tx, { op: 'job-dba-maintenance-pause', name: due.name, jkt: due.jkt, id: due.watchdog });
        return;
      }
      const profile = await tx.get('profile');
      const id = `auto:${await digest(row.meta.jti || `${row.meta.cid}:${row.meta.exp}`)}`;
      await object.dispatch(tx, { op: 'job-dba-renew', name: due.name, id, queue_only: true });
      await object.dispatch(tx, { op: 'job-dba-queued', name: due.name, jkt: due.jkt, id, deadline: Date.now() + WATCHDOG_MS });
      await queueJobTask(tx, profile.id, due.name, row, 'renew', id);
    });
  } catch {
    if (due) await object.storage.transaction(tx => object.dispatch(tx, { op: 'job-dba-maintenance-pause', name: due.name, jkt: due.jkt }));
  }
}

/** Claim each outbox once before Queue.send: an ambiguous send cannot cause unbounded sends.
 * A prepaid watchdog exposes failed/interrupted delivery for owner recovery. */
export async function flushJobTask(object) {
  const message = await claimOutboxEntry(object.storage, OUTBOX);
  if (message) {
    try {
      await object.env.RUN_QUEUE.send(message);
    } catch {
      await object.storage.transaction(tx =>
        object.dispatch(tx, {
          op: 'job-dba-maintenance-pause',
          name: message.name,
          jkt: message.jkt,
          ...(message.task === 'renew' ? { id: message.id } : { retiring: true })
        })
      );
    }
  }
  await object.storage.transaction(async tx => {
    if ((await tx.list({ prefix: OUTBOX, limit: 1 })).size) await alarmBy(tx, Date.now() + 1000);
  });
}

/** Earliest cleanup watchdog, without scanning historical jobs. */
export async function nextRetirementWatchdog(tx) {
  const [entry] = await tx.list({ prefix: RETIRE_WATCHDOG, limit: 1 });
  return entry?.[1].at || null;
}

/** A process death after claiming an outbox must not leave cleanup looking successful/pending. */
export async function runRetirementWatchdog(object) {
  await object.storage.transaction(async tx => {
    const [entry] = await tx.list({ prefix: RETIRE_WATCHDOG, limit: 1 });
    if (!entry || entry[1].at > Date.now()) return;
    const [key, watch] = entry;
    const row = await tx.get(`dba-job:${watch.name}`);
    if (row?.identity?.jkt === watch.jkt && row.phase === 'retiring') {
      await object.dispatch(tx, { op: 'job-dba-maintenance-pause', name: watch.name, jkt: watch.jkt, retiring: true });
    }
    await tx.delete(key);
    const next = await nextRetirementWatchdog(tx);
    if (next) await alarmBy(tx, Math.max(Date.now() + 1000, next));
  });
}
