import { accountOperations, accountTransactionOperations } from './account-operations.js';
import { alarmBy } from './account-alarm.js';
import { runDueJobTask, flushJobTask, nextRetirementWatchdog, runRetirementWatchdog } from './job-schedule.js';
import { pruneJobCredentials } from './job-retention.js';
import { errorResponse } from '../utils/errors.js';
import { operationHandler } from '../utils/do-operation.js';
import { doRpc } from '../rpc/rpc-client.js';
import { CpuTimes } from './cpu-times.js';
import { DestinationRates } from './destination-rates.js';
import { settle } from './ledger.js';
import { tallyMeter, refusalError } from './tally.js';
import { listHolds } from './hold-storage.js';
import { flushSiteEvent, queueRunEvent, rearmLowBalance } from './site-event-outbox.js';

/** Account definitions and money share one transactional, SQLite-backed object. */
export class AccountDO {
  /** @type {any} */
  tallyMeter;
  cpuTimes = new CpuTimes();
  destinations = new DestinationRates();
  constructor(ctx, env) {
    this.ctx = ctx;
    this.storage = ctx.storage;
    this.env = env;
  }
  async fetch(request) {
    try {
      const args = await request.json();
      const handler = operationHandler(accountOperations(), args.op);
      return Response.json((await handler(this, args)) ?? {});
    } catch (error) { return errorResponse(error); }
  }
  async dispatch(tx, args) {
    return operationHandler(accountTransactionOperations(), args.op)(this, tx, args);
  }
  /** tally's meter for this object (settlement and lease renewal); created once. */
  meter() { return (this.tallyMeter ||= tallyMeter(this.env, this.storage)); }
  /**
   * Runs `work` in a storage transaction. A charge the local lease cannot cover rolls the
   * transaction back with `error.lease`; the lease is then renewed from tally (outside any
   * transaction: it is a network call) and the work runs again. Refusals become 402 or 503.
   */
  async funded(work) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.storage.transaction(work);
      } catch (error) {
        if (!error?.lease || attempt >= 2) throw error;
        const renewed = await this.meter().ensure(error.lease.account, error.lease.amount);
        // tally does not tell cronly when money arrives. A renewal it once refused and now grants
        // means it did, so jobs paused for funds wake (they also look again hourly).
        if (!renewed.ok) {
          if (renewed.code === 'allowance_exhausted' && !(await this.storage.get('tally:refused'))) await this.storage.put('tally:refused', Date.now());
          throw refusalError(renewed, this.env);
        }
        if (await this.storage.get('tally:refused')) {
          await this.storage.transaction(async tx => {
            await tx.delete('tally:refused');
            await this.nudge(tx);
          });
        }
        await this.storage.transaction(tx => rearmLowBalance(tx));
      }
    }
  }
  async nudge(tx, reason = 'insufficient_balance') {
    const profile = await tx.get('profile');
    if (!profile) return;
    const names = [...(await tx.list({ prefix: 'def:jobs:' })).keys()].map(key => key.slice('def:jobs:'.length));
    // One bounded outbox per cause replaces an account-wide row-write fanout.
    // Keep definition synchronization separate: a deposit must not clear a
    // budget/cost pause or supersede an unacknowledged edit or deletion.
    if (names.length) await tx.put(`wake:${reason}`, { account: profile.id, names, reason, version: crypto.randomUUID() });
    if (names.length || (await tx.list({ prefix: 'sync:' })).size || (await tx.list({ prefix: 'wake:' })).size) {
      const next = Date.now() + 1000;
      const alarm = await tx.getAlarm();
      if (alarm === null || alarm > next) await tx.setAlarm(next);
    }
  }
  async syncJobs() {
    for (const [key, item] of await this.storage.list({ prefix: 'sync:' })) {
      const job = await this.storage.get(`def:jobs:${item.name}`);
      await doRpc(this.env, 'JOBS', `${item.account}:${item.name}`, 'configure', { account: item.account, name: item.name, job: job || null });
      await this.storage.transaction(async tx => {
        const current = await tx.get(key);
        if (current?.version === item.version) await tx.delete(key);
      });
    }
    for (const [key, item] of await this.storage.list({ prefix: 'wake:' })) {
      for (const name of item.names) await doRpc(this.env, 'JOBS', `${item.account}:${name}`, 'wake', { reason: item.reason });
      // Partial delivery can replay safely. A concurrent deposit/recovery gets
      // a new version, so an older batch cannot acknowledge its wakeup.
      await this.storage.transaction(async tx => {
        const current = await tx.get(key);
        if (current?.version === item.version) await tx.delete(key);
      });
    }
  }
  async alarm() {
    const expired = await this.storage.transaction(async tx => {
      const runs = [];
      const now = Date.now();
      let next;
      for (const hold of await listHolds(tx)) {
        if (hold.expires_at <= now) {
          await settle(tx, hold.id, hold.amount, now);
          if (hold.kind === 'run' && hold.job) runs.push(hold);
        } else next = Math.min(next || Infinity, hold.expires_at);
      }
      const due = (await tx.get('dba-job-schedule') || [])[0]?.at;
      if (due) next = Math.min(next || Infinity, Math.max(now + 1000, due));
      const watchdog = await nextRetirementWatchdog(tx);
      if (watchdog) next = Math.min(next || Infinity, Math.max(now + 1000, watchdog));
      const expiry = await pruneJobCredentials(tx, now);
      if (expiry) next = Math.min(next || Infinity, expiry);
      if (next) await tx.setAlarm(next);
      return runs;
    });
    // Apart from the expiry itself: an event that cannot be paid for must never hold up a settlement.
    for (const hold of expired) {
      await this.funded(tx => queueRunEvent(tx, this.env, { hold, outcome: 'expired', alarmBy })).catch(() => null);
    }
    await runRetirementWatchdog(this);
    await runDueJobTask(this);
    await flushJobTask(this);
    if (await flushSiteEvent(this)) {
      await this.storage.transaction(async tx => {
        const at = Date.now() + 1000;
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > at) await tx.setAlarm(at);
      });
    }
    // Settle what is due with tally (batched per object); retries keep their own backoff.
    const flushed = await this.meter().flush().catch(() => ({ next_at: Date.now() + 60000 }));
    if (flushed.next_at !== null) await this.storage.transaction(tx => alarmBy(tx, Math.max(flushed.next_at, Date.now() + 1000)));
    try {
      await this.syncJobs();
    } catch {
      // Synchronization may yield to new reservations. Its retry must not delay
      // either the next existing expiry or a newly committed hold's deadline.
      await this.storage.transaction(async tx => {
        const retry = Date.now() + 60000;
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > retry) await tx.setAlarm(retry);
      });
    }
  }
}
