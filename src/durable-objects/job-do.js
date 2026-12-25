import { price } from '../utils/pricing.js';
import { assert, errorResponse } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { isDbaKeyId } from '../services/dba-account-policy.js';
import { dbaStatusRevoked } from '../services/dba-issuer.js';
import { armJob, reconcileJob, runJobAlarm } from './job-scheduling.js';
import {
  indexRun,
  pruneRunHistory,
  readRun,
  readRunRecord,
  replaceRunSummary,
  runSummaries
} from './job-history.js';
import { jobOperations } from './job-operations.js';
import { operationHandler } from '../utils/do-operation.js';

const DAY = 86400000;
export const BALANCE_RECHECK_MS = 3600000;
const isFinished = run => ['success', 'failure', 'expired'].includes(run?.status);

/** What a finished run keeps: never its input or the key that authorized it. */
function finishedRun({ input: _input, key_id: _key, ...run }, outcome, receipt) {
  const { input: _outcomeInput, key_id: _outcomeKey, ...reported } = outcome;
  return {
    ...run,
    ...reported,
    id: run.id,
    job: run.job,
    cost_microdollars: receipt.charged,
    subrequests: receipt.gateway_count ?? reported.subrequests ?? 0,
    finished_at: Date.now()
  };
}

/** Per-job alarm and run log. Never waits for customer HTTP inside the DO. */
export class JobDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.storage = ctx.storage;
    this.env = env;
  }
  async fetch(request) {
    try {
      const args = await request.json();
      // Serialize short orchestration turns, including queue dispatch and outbox completion.
      const result = await this.ctx.blockConcurrencyWhile(() => this.dispatch(args));
      return Response.json(result ?? {});
    } catch (error) {
      return errorResponse(error);
    }
  }
  async dispatch(args) {
    return operationHandler(jobOperations(), args.op, 'Unknown job operation')(this, args);
  }
  async arm() {
    return armJob(this);
  }
  async reconcile() {
    return reconcileJob(this);
  }
  async enforceCostBrake() {
    assert(this.env.COST_SAFETY_HARD_STOP !== 'true', 'cost_brake', 'Runs are paused by the operator', 503);
    if (!this.env.SAFETY || !(await doRpc(this.env, 'SAFETY', 'global', 'status')).brake) return;
    const prior = await this.storage.get('settings');
    if (prior) {
      const settings = { ...prior, paused: 'cost_brake' };
      delete settings.resume_at;
      // Keep the due schedule retryable until the account sees the pause.
      // Otherwise a failed publication/alarm could hide it until recovery.
      await this.publish(settings);
      if (JSON.stringify(settings) !== JSON.stringify(prior)) await this.storage.put('settings', settings);
      await this.arm();
    }
    assert(false, 'cost_brake', 'Runs are paused pending cost reconciliation', 503);
  }
  shouldPauseForRefusal(error, args) {
    const moneyRefusal =
      error.status === 402 && ['insufficient_balance', 'budget_day', 'budget_month'].includes(error.code);
    const creatorRefusal =
      error.details?.creator_bound &&
      ((error.status === 401 && error.code === 'invalid_auth') ||
        (error.status === 402 && ['key_budget_day', 'key_budget_month'].includes(error.code)));
    const scheduledInputRefusal = error.code === 'missing_input' && args.trigger === 'schedule';
    return Boolean(moneyRefusal || scheduledInputRefusal || creatorRefusal || error.code === 'job_creator_unknown');
  }
  pauseResumeAt(settings, code) {
    if (['budget_day', 'key_budget_day'].includes(code)) {
      return Date.parse(new Date(Date.now() + DAY).toISOString().slice(0, 10));
    }
    if (['budget_month', 'key_budget_month'].includes(code)) {
      const date = new Date();
      return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
    }
    // Money is added in tally, which does not tell cronly. A schedule refused for funds looks
    // again hourly (one lease request to tally), and the user can resume it at once.
    if (code === 'insufficient_balance') {
      // Repeated refusals keep the first deadline.
      return settings.paused === 'insufficient_balance' && settings.resume_at > Date.now()
        ? settings.resume_at
        : Date.now() + BALANCE_RECHECK_MS;
    }
    return undefined;
  }
  async pauseOnRefusal(settings, args, error, rearm, finalize) {
    if (finalize) settings.last_outcome = finalize.last_outcome;
    const prior = JSON.stringify(settings);
    const resumeAt = this.pauseResumeAt(settings, error.code);
    settings.paused = error.code;
    delete settings.resume_at;
    if (resumeAt !== undefined) settings.resume_at = resumeAt;
    // Publish before committing the pause: a failed publication must leave
    // the due schedule available for alarm redelivery, even without a hold.
    await this.publish(settings);
    // One durable log records each transition. An input-dependent schedule
    // cannot supply its own input, so it must not keep retrying unpaid.
    if (JSON.stringify(settings) !== prior) {
      const pausedRun = {
        id: args.id,
        status: 'paused',
        reason: error.code,
        created_at: Date.now(),
        cost_microdollars: 0,
        job: settings.name
      };
      await this.history(pausedRun, false, settings, undefined, finalize?.summary);
      if (finalize) error.finalized = true;
    }
    // The pause's transaction already committed its resumption wakeup. Callers passing
    // rearm=false (alarm, completion) arm once at the end of the same turn.
    if (rearm) await this.arm();
  }
  async verifyUnattendedCreator(run, settings, reservation, args, rearm) {
    try {
      await this.checkDbaCredential(reservation.pending.key_id);
      return null;
    } catch (error) {
      // A status-provider outage is a failed, paid run (without customer HTTP or JS
      // activation). Terminal revocations release the hold and pause only its creator's
      // schedule: a separate run-only caller cannot disable somebody else's schedule.
      if (![401, 403].includes(error.status)) {
        await this.history(run, false, null, reservation.retry);
        const completed = await this.result({
          id: run.id,
          result: {
            status: 'failure',
            error: 'Creating credential status could not be checked',
            charge_microdollars: price(
              args.trigger === 'webhook' ? 'hook' : 'run',
              {},
              { dba: true, unattended: true }
            )
          }
        });
        return { run: completed, cost_microdollars: completed.cost_microdollars || 0 };
      }
      await doRpc(this.env, 'ACCOUNTS', settings.account, 'settle', { id: args.id, actual: 0 });
      if (reservation.job?.creator_key_id === reservation.pending.key_id) {
        settings.paused = 'invalid_auth';
        delete settings.resume_at;
        await this.publish(settings);
        await this.storage.put('settings', settings);
      }
      if (rearm) await this.arm();
      throw error;
    }
  }
  /**
   * Reserve and enqueue a run. `rearm` is false when the caller arms once at the end of its turn.
   * `finalize` ({ summary, last_outcome }) is a completed parent whose retry this is: a budget or
   * balance refusal commits the parent's final row and outcome with the pause, and marks the
   * thrown error `finalized`.
   * @param {any} args
   * @param {boolean} [rearm]
   * @param {{ summary: any, last_outcome: string } | null} [finalize]
   */
  async start(args, rearm = true, finalize = null) {
    await this.enforceCostBrake();
    const settings = await this.storage.get('settings');
    assert(settings?.job, 'not_found', 'Job not found', 404);
    const prior = await this.readRun(args.id);
    if (prior) return { run: prior, duplicate: true, cost_microdollars: 0 };
    let reservation;
    try {
      reservation = await doRpc(this.env, 'ACCOUNTS', settings.account, 'prepare-run', {
        ...args,
        name: settings.name,
        account: settings.account,
        test_action: settings.job.test_action
      });
    } catch (error) {
      if (this.shouldPauseForRefusal(error, args)) {
        await this.pauseOnRefusal(settings, args, error, rearm, finalize);
      }
      throw error;
    }
    if (reservation.duplicate && reservation.settled) {
      return { id: args.id, duplicate: true, cost_microdollars: 0 };
    }
    const run = {
      id: args.id,
      job: settings.name,
      status: 'queued',
      reserved_microdollars: reservation.amount,
      ...reservation.pending
    };
    if (isDbaKeyId(reservation.pending.key_id) && !args.dba) {
      const stopped = await this.verifyUnattendedCreator(run, settings, reservation, args, rearm);
      if (stopped) return stopped;
    }
    await this.history(run, false, null, reservation.retry);
    if (run.expires_at <= Date.now()) {
      const expired = await this.result({
        id: run.id,
        result: { status: 'expired', error: 'Result was not received before the deadline' }
      });
      return { run: expired, cost_microdollars: 0 };
    }
    // A failed enqueue is retried from the durable pending row, without a second hold.
    await this.send(run, settings);
    // The scheduled alarm advances next_fire and rearms once after dispatch. Its
    // pending outbox already has a durable wakeup if that outer turn fails.
    if (rearm) await this.arm();
    return { run, cost_microdollars: 0, reserved_microdollars: reservation.amount };
  }
  async send(run, settings) {
    await this.env.RUN_QUEUE.send({ account: settings.account, name: settings.name, id: run.id });
    const retry = (await this.storage.get(`history:${run.id}`))?.retry;
    await this.history({ ...run, enqueued: true }, false, null, retry);
  }
  async loadRetryPayload(id, run, outcome, settings) {
    // Keep new runs' retry input with the pending outbox: settlement removes the
    // account's execution snapshot before this object's completion can commit.
    const shouldRetry =
      run.trigger !== 'once' && outcome.status === 'failure' && run.attempt < (settings.job?.retries || 0);
    if (!shouldRetry) return null;
    const retryData =
      (await this.storage.get(`history:${id}`))?.retry ||
      (await doRpc(this.env, 'ACCOUNTS', settings.account, 'retry-data', { id }));
    return {
      input: retryData.input || {},
      key_id: run.key_id,
      attempt: run.attempt + 1,
      trigger: run.trigger,
      scheduled_at: run.scheduled_at
    };
  }
  async finalizeCompletedRun(id, result, settings, changed, retry) {
    if (!retry) {
      await this.history(result, true, changed ? settings : null);
      return;
    }
    // S4: the retry is reserved before the parent finalizes, so no outbox row is written and
    // cleared. Until the final row commits the parent stays pending with its staged outcome
    // and retry input; redelivery settles idempotently and finds the deterministic retry id.
    if (await this.startRetry(id, retry, { summary: result, last_outcome: result.status })) return;
    // Starting the retry awaited other objects, so finalize against current settings. A retry
    // that already finished (its reservation had expired) recorded the newer outcome.
    const latest = await this.storage.get('settings');
    const child = await this.storage.get(`history:${id}:retry`);
    const update =
      !isFinished(child) && latest.last_outcome !== result.status;
    if (update) latest.last_outcome = result.status;
    await this.history(result, true, update ? latest : null);
  }
  async result(args, recover = false) {
    const summary = await this.storage.get(`history:${args.id}`);
    // The compact completion is authoritative. Redelivery must not load the
    // retained body (up to 16 KB) merely to acknowledge an already finished run.
    if (isFinished(summary)) return this.completed(args.id, summary);
    const run = summary ? await this.record(summary) : await this.storage.get(`run:${args.id}`);
    if (recover && !run) return {};
    assert(run, 'not_found', 'Run not found', 404);
    if (isFinished(run)) return this.completed(args.id, summary);
    const staged = await this.storage.get(`run:${args.id}`);
    if (recover && !staged?.completion) return {};
    const outcome = staged?.completion || args.result;
    assert(outcome, 'missing_result', 'Run result is missing', 409);
    const settings = await this.storage.get('settings');
    // Persist the observed result before settlement can remove its execution hold.
    // Redelivery and the existing pending alarm can now finish the same outcome.
    if (!staged?.completion) await this.storage.put(`run:${args.id}`, { ...run, completion: outcome });
    const retry = await this.loadRetryPayload(args.id, run, outcome, settings);
    const receipt = await doRpc(this.env, 'ACCOUNTS', settings.account, 'settle', {
      id: args.id,
      actual: outcome.charge_microdollars ?? run.reserved_microdollars,
      runtime: this.runtime({ ...settings, last_outcome: outcome.status })
    });
    const result = finishedRun(run, outcome, receipt);
    const changed = settings.last_outcome !== result.status;
    settings.last_outcome = result.status;
    await this.finalizeCompletedRun(args.id, result, settings, changed, retry);
    await this.prune();
    await this.arm();
    return result;
  }
  async completed(id, summary) {
    // Older completions may still need publication. New completions publish
    // atomically with settlement, including when its response was lost.
    try {
      if (!summary?.settlement?.runtime_published) await this.publish(await this.storage.get('settings'));
    } finally {
      await this.dispatchRetry(id, summary);
    }
    return { duplicate: true };
  }
  /** Reserve a failed run's private retry, then clear its outbox; `rearm` is false when the caller arms afterwards. */
  async dispatchRetry(id, summary, rearm = true) {
    summary ||= await this.storage.get(`history:${id}`);
    if (!summary?.retry?.dispatch) return;
    const {
      retry: { dispatch: _dispatch, ...retry },
      ...completed
    } = summary;
    await this.startRetry(id, retry, null, rearm);
    await replaceRunSummary(this, id, completed);
  }
  /**
   * Start a failed run's retry; returns true when a refusal pause also committed `finalize`.
   * Revoked/expired keys, newly required input and budget/balance refusals cannot authorize
   * this retry later either, so they end it rather than wake an unpaid loop. Infrastructure
   * failures throw, keeping the parent recoverable for funded redelivery.
   * @param {string} id
   * @param {any} retry
   * @param {{ summary: any, last_outcome: string } | null} [finalize] the parent run to complete with it
   * @param {boolean} [rearm]
   */
  async startRetry(id, retry, finalize = null, rearm = false) {
    try {
      if (isDbaKeyId(retry.key_id)) {
        // A known revocation refuses the retry before any hold. A status outage (bounded by the
        // DBA fetch timeout) no longer throws for unpaid redelivery: the retry reserves, and its
        // prepaid post-hold check settles the outage as a paid failure (DBA B11 J5 retry-cost audit).
        try {
          await this.checkDbaCredential(retry.key_id);
        } catch (error) {
          if ([401, 403].includes(error.status)) throw error;
        }
      }
      await this.start({ ...retry, id: `${id}:retry`, retry: true }, rearm, finalize);
    } catch (error) {
      if (
        ![400, 401, 402, 403, 404, 409, 429].includes(error.status) &&
        !['cost_brake', 'sandbox_acceptance_required'].includes(error.code)
      )
        throw error;
      return error.finalized === true;
    }
    return false;
  }
  /**
   * A retry started by a devicebasedauth.org credential re-checks it at DBA (pushed revocations,
   * then the status list) before it is reserved; a revoked one is marked, so the reservation is
   * refused (401) and the retry dropped. An unreachable status list keeps the outbox for later.
   */
  async checkDbaCredential(credentialId) {
    const account = (await this.storage.get('settings'))?.account;
    if (!account) return;
    const key = await doRpc(this.env, 'ACCOUNTS', account, 'dba-key-status', { credential_id: credentialId });
    // Missing, revoked and expired rows are already refused by the reservation itself.
    assert(
      key.found && !key.revoked && key.status && key.expires_at > Date.now(),
      'invalid_auth',
      'The creating credential needs reapproval',
      401
    );
    if (await dbaStatusRevoked(this.env, key.status)) {
      await doRpc(this.env, 'ACCOUNTS', account, 'dba-key-revoked', { credential_id: credentialId });
      assert(false, 'invalid_auth', 'The creating credential was revoked', 401);
    }
  }
  async publish(settings) {
    await doRpc(this.env, 'ACCOUNTS', settings.account, 'job-runtime', {
      name: settings.name,
      runtime: this.runtime(settings)
    });
  }
  runtime(settings) {
    return { next_fire: settings.next_fire, paused: settings.paused, last_outcome: settings.last_outcome || null };
  }
  async summaries() {
    return runSummaries(this);
  }
  async readRun(id) {
    return readRun(this, id);
  }
  async record(summary) {
    return readRunRecord(this, summary);
  }
  async history(run, finalized, settings, retry, parent) {
    return indexRun(this, run, finalized, settings, retry, parent);
  }
  async prune() {
    return pruneRunHistory(this);
  }
  async alarm() {
    return this.ctx.blockConcurrencyWhile(() => runJobAlarm(this));
  }
}
