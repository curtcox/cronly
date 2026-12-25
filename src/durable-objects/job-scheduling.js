import { doRpc } from '../rpc/rpc-client.js';
import { nextFires } from '../services/cron.js';
import { dispatchOneShots, oneShotTimers } from './one-shots.js';

const RETENTION_MS = 30 * 86400000;

const pendingRun = run => run.status === 'queued' || run.status === 'running';

/** Arm the next run, recovery attempt, budget reset or history cleanup. */
export async function armJob(job) {
  const settings = await job.storage.get('settings');
  const summaries = await job.summaries();
  const pending = await Promise.all(summaries.filter(pendingRun).map(run => job.record(run)));
  const timers = [
    ...pending.map(run => (run.enqueued ? run.expires_at : Date.now() + 1000)),
    ...(await oneShotTimers(job))
  ];
  if (summaries.some(run => run.retry?.dispatch)) timers.push(Date.now() + 1000);
  if (settings?.job?.enabled && !settings.paused && settings.next_fire) timers.push(settings.next_fire);
  if (settings?.resume_at) timers.push(settings.resume_at);
  // A disabled job still needs to clear retained logs before hibernating.
  if (summaries.length) timers.push(Math.min(...summaries.map(run => run.created_at + RETENTION_MS)));

  const alarm = await job.storage.getAlarm();
  if (timers.length) {
    const next = Math.max(Date.now() + 1000, Math.min(...timers));
    if (alarm !== next) await job.storage.setAlarm(next);
  } else if (alarm !== null) {
    await job.storage.deleteAlarm();
  }
}

/** Refresh the job definition and publish the new state before clearing a pause. */
export async function reconcileJob(job) {
  const settings = await job.storage.get('settings');
  if (!settings) return;
  const config = await doRpc(job.env, 'ACCOUNTS', settings.account, 'config', { include_run_prices: false });
  settings.paused = null;
  delete settings.resume_at;
  settings.job = Object.hasOwn(config.jobs, settings.name) ? config.jobs[settings.name] : null;
  if (!settings.job) {
    settings.next_fire = null;
    settings.paused = 'deleted';
  }
  if (settings.job?.enabled && settings.job.cron && !settings.paused) {
    settings.next_fire = Date.parse(nextFires(settings.job.cron, settings.job.timezone, 1)[0]);
  }
  // A repeated wake also rearms if the setting was saved but the alarm write failed.
  await job.publish(settings);
  await job.storage.put('settings', settings);
  await job.arm();
}

async function recoverPendingRuns(job, settings) {
  const summaries = await job.summaries();
  const pending = await Promise.all(summaries.filter(pendingRun).map(run => job.record(run)));
  for (const run of pending.filter(Boolean)) {
    if (!pendingRun(run)) continue;
    if (run.expires_at <= Date.now()) {
      await job.result({
        id: run.id,
        result: { status: 'expired', error: 'Result was not received before the deadline' }
      });
    } else if (!run.enqueued) {
      await job.send(run, settings);
    }
  }
  for (const summary of await job.summaries()) {
    if (summary.retry?.dispatch) await job.dispatchRetry(summary.id, null, false);
  }
}

async function resumeDuePause(job, settings) {
  const due = settings.resume_at && settings.resume_at <= Date.now();
  if (!due) return settings;
  const resumed = { ...settings, paused: null, resume_at: null };
  // A failed publication leaves the old deadline durable for alarm redelivery.
  await job.publish(resumed);
  await job.storage.put('settings', resumed);
  return resumed;
}

/** Start the run due at `due`; null when a refusal the schedule can outlive stopped it. */
async function startScheduled(job, settings, due) {
  try {
    // Keep the due instant in the run ID until dispatch can advance the schedule.
    return await job.start(
      {
        id: `${settings.account}:${settings.name}:${due}`,
        trigger: 'schedule',
        scheduled_at: new Date(due).toISOString(),
        input: {}
      },
      false
    );
  } catch (error) {
    if (![402, 409, 429, 503].includes(error.status) && error.code !== 'missing_input') throw error;
    return null;
  }
}

async function dispatchDueSchedule(job, settings) {
  const due = settings.next_fire;
  const ready = !settings.paused && settings.job?.enabled && due && due <= Date.now();
  if (!ready) return;

  const late = Date.now() - due > 60000;
  const started = !late || settings.job.missed === 'run_once' ? await startScheduled(job, settings, due) : null;

  const latest = await job.storage.get('settings');
  if (latest.paused) return; // Reservation refusal already published and persisted the pause.
  latest.next_fire = Date.parse(nextFires(latest.job.cron, latest.job.timezone, 1)[0]);
  // A freshly queued run publishes this advancement when it settles. After a failed
  // settings write the retry finds a duplicate and publishes here instead.
  const settles = started && !started.duplicate && started.run?.status === 'queued';
  if (!settles) await job.publish(latest);
  await job.storage.put('settings', latest);
}

/** Complete pending work before resuming a pause and dispatching the next cron occurrence. */
export async function runJobAlarm(job) {
  const settings = await job.storage.get('settings');
  if (!settings) return;
  await dispatchOneShots(job);
  await recoverPendingRuns(job, settings);
  // Expiry and retry handling can update the outcome or pause the schedule.
  const latest = await resumeDuePause(job, await job.storage.get('settings'));
  await dispatchDueSchedule(job, latest);
  await job.prune();
  await job.arm();
}
