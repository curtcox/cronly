import { price } from '../utils/pricing.js';
import { hasJobAuthority } from './job-authority.js';
import { assert, errorResponse } from '../utils/errors.js';
import { rpc } from '../utils/rpc.js';
import { nextFires } from '../services/cron.js';
import { jobDefinition } from '../services/definitions.js';
import { compareRuns, runCursor, parseRunCursor } from '../services/run-pagination.js';
import { sameRecord } from '../utils/records.js';
import { digest } from '../auth/crypto.js';
import { isDbaKeyId } from './dba-account.js';
import { dbaStatusRevoked } from '../auth/dba.js';
import { dispatchOneShots, oneShotTimers, oneShots } from './one-shots.js';

const DAY = 86400000;
export const BALANCE_RECHECK_MS = 3600000;
/** Per-job alarm and run log. Never waits for customer HTTP inside the DO. */
export class JobDO {
  constructor(ctx, env) { this.ctx = ctx; this.storage = ctx.storage; this.env = env; }
  async fetch(request) {
    try {
      const args = await request.json();
      // Serialize short orchestration turns, including queue dispatch and outbox completion.
      const result = await this.ctx.blockConcurrencyWhile(() => this.dispatch(args));
      return Response.json(result ?? {});
    } catch (error) { return errorResponse(error); }
  }
  async dispatch(args) {
    switch (args.op) {
      case 'once-create': case 'once-cancel': case 'once-read': case 'once-list': return oneShots(this, args);
      case 'configure': {
        const prior = await this.storage.get('settings');
        const settings = { account: args.account, name: args.name, job: args.job ? jobDefinition(args.job) : args.job, paused: null, ...(prior?.last_outcome ? { last_outcome: prior.last_outcome } : {}) };
        if (args.job && !args.job.test_action && !hasJobAuthority(args.job)) settings.paused = 'job_creator_unknown';
        settings.next_fire = args.job?.enabled && args.job.cron ? (prior?.job?.cron === args.job.cron && prior?.job?.timezone === args.job.timezone && prior.next_fire > Date.now() ? prior.next_fire : Date.parse(nextFires(args.job.cron, args.job.timezone, 1)[0])) : null;
        if (!sameRecord(prior, settings)) await this.storage.put('settings', settings);
        await this.publish(settings); await this.arm(); return settings;
      }
      case 'triggers': return { items: [...(await this.storage.list({ prefix: 'trigger:' })).values()].map(({ id, rate, revoked, verify }) => ({ id, rate_per_minute: rate, revoked, ...(verify ? { verify } : {}) })) };
      // A trigger token GitHub's secret scanning found in public (DBA GH8, src/api/dba-leaked-keys.js): revoked, free.
      case 'leaked-trigger': {
        const trigger = await this.storage.get(`trigger:${args.id}`);
        if (!trigger) return { label: 'false_positive', revoked: false };
        if (!trigger.revoked) await this.storage.put(`trigger:${args.id}`, { ...trigger, revoked: true, revoked_reason: 'leaked' });
        return { label: 'true_positive', revoked: !trigger.revoked };
      }
      case 'change-trigger': {
        const settings = await this.storage.get('settings'); assert(settings?.job, 'not_found', 'Job not found', 404);
        const prior = await this.storage.get(`trigger:${args.id}`);
        if (args.revoke) assert(prior, 'not_found', 'Trigger not found', 404);
        else if (!args.dry_run) assert(!prior || (prior.rate === args.rate && prior.verify === args.verify), 'idempotency_conflict', 'Trigger id already used', 409);
        assert(prior || (await this.storage.list({ prefix: 'trigger:' })).size < 100, 'trigger_limit', 'Maximum 100 triggers per job');
        const request_hash = await digest(JSON.stringify({ job: settings.name, id: args.id, revoke: !!args.revoke, ...(!args.revoke ? { rate: args.rate, ...(args.verify ? { verify: args.verify } : {}) } : {}) }));
        const result = await rpc(this.env.ACCOUNTS, settings.account, 'bill-change', { id: `trigger:${settings.name}:${args.id}:${args.revoke ? 'revoke' : 'create'}`, request_hash, key_id: args.key_id, dry_run: args.dry_run });
        // Revocation must preserve the creation settings: a later create replay
        // returns its original token without restoring access or rewriting state.
        const verify = args.revoke ? prior.verify : args.verify;
        const trigger = { id: args.id, rate: args.revoke ? prior.rate : args.rate, revoked: args.revoke || prior?.revoked || false, ...(verify ? { verify } : {}) };
        if (!args.dry_run && !sameRecord(prior, trigger)) await this.storage.put(`trigger:${args.id}`, trigger);
        return { ...result, id: args.id };
      }
      case 'hook': {
        const settings = await this.storage.get('settings'); const trigger = await this.storage.get(`trigger:${args.token_id}`);
        assert(settings?.job && trigger && !trigger.revoked, 'invalid_trigger', 'Invalid trigger token', 401);
        // Verified triggers only run after their transport-specific signature check.
        assert((trigger.verify ?? null) === (args.verify ?? null), 'invalid_trigger', 'Invalid trigger token', 401);
        // Validate current definitions and input without consuming a token attempt
        // or replaying a prior run that used the caller's idempotency key.
        if (args.dry_run) return rpc(this.env.ACCOUNTS, settings.account, 'prepare-run', { id: 'preview', name: settings.name, input: args.input, trigger: 'webhook', dry_run: true });
        let bucket = await this.storage.get(`trigger-rate:${args.token_id}`); const now = Date.now();
        if (!bucket || bucket.reset <= now) bucket = { count: 0, reset: now + 60000 };
        const operation = await digest(args.id);
        // A lost reservation reply or pending write must remain recoverable at
        // the token limit. Remember at most the configured 60 distinct attempts
        // in this same bounded row; known retries need no additional rate write.
        if (!bucket.ids?.includes(operation)) {
          assert(bucket.count < trigger.rate, 'rate_limited', 'Trigger rate exceeded', 429);
          bucket = { ...bucket, count: bucket.count + 1, ids: [...(bucket.ids || []), operation] };
          await this.storage.put(`trigger-rate:${args.token_id}`, bucket);
        }
        return this.start({ ...args, trigger: 'webhook', scheduled_at: new Date().toISOString() });
      }
      case 'status': return await this.storage.get('settings') || {};
      case 'test-action': {
        // Test setup and reservation share one orchestration turn/request. Keep
        // the same durable configure/start steps so either can recover alone.
        await this.dispatch({ op: 'configure', account: args.account, name: `_test:${args.test_action}`, job: { action: args.test_action, test_action: args.test_action, enabled: true, cron: null, retries: 0 } });
        return this.start(args);
      }
      case 'start': return this.start(args);
      case 'result': return this.result(args);
      case 'recover-result': return this.result(args, true);
      case 'wake': {
        const settings = await this.storage.get('settings'); if (!settings?.job) return {};
        if (settings.paused === (args.reason || 'insufficient_balance') || args.force) await this.reconcile();
        else { await this.publish(settings); await this.arm(); }
        return {};
      }
      case 'runs': {
        const limit = Math.min(args.limit || 100, 100); const before = args.before || Infinity;
        const cursor = parseRunCursor(args.cursor);
        const entries = (await this.summaries()).filter(r => r.created_at < before && (!cursor || compareRuns(r, cursor) > 0) && (!args.status || r.status === args.status) && (!args.from || r.created_at >= args.from) && (!args.to || r.created_at <= args.to)).sort(compareRuns);
        const page = entries.slice(0, limit); const items = args.summary ? page.map(({ pending: _pending, retry: _retry, settlement: _settlement, ...summary }) => summary) : await Promise.all(page.map(r => this.record(r)));
        return { items: items.filter(Boolean), next_before: entries.length > limit ? page.at(-1).created_at : null, next_cursor: entries.length > limit ? runCursor(page.at(-1)) : null };
      }
      case 'run': return (await this.readRun(args.id)) || {};
      default: assert(false, 'unknown_operation', 'Unknown job operation', 404);
    }
  }
  async arm() {
    const settings = await this.storage.get('settings');
    const summaries = (await this.summaries());
    const pending = await Promise.all(summaries.filter(r => r.status === 'queued' || r.status === 'running').map(r => this.record(r)));
    const timers = [...pending.map(r => r.enqueued ? r.expires_at : Date.now() + 1000), ...await oneShotTimers(this)];
    if (summaries.some(r => r.retry?.dispatch)) timers.push(Date.now() + 1000);
    if (settings?.job?.enabled && !settings.paused && settings.next_fire) timers.push(settings.next_fire);
    if (settings?.resume_at) timers.push(settings.resume_at);
    // Once disabled, old logs get one final cleanup alarm, then hibernate indefinitely.
    const records = summaries;
    if (records.length) timers.push(Math.min(...records.map(r => r.created_at + 30 * DAY)));
    const alarm = await this.storage.getAlarm();
    if (timers.length) {
      const next = Math.max(Date.now() + 1000, Math.min(...timers));
      if (alarm !== next) await this.storage.setAlarm(next);
    } else if (alarm !== null) await this.storage.deleteAlarm();
  }
  async reconcile() {
    const settings = await this.storage.get('settings'); if (!settings) return;
    const config = await rpc(this.env.ACCOUNTS, settings.account, 'config', { include_run_prices: false });
    settings.paused = null; delete settings.resume_at;
    settings.job = Object.hasOwn(config.jobs, settings.name) ? config.jobs[settings.name] : null;
    if (!settings.job) { settings.next_fire = null; settings.paused = 'deleted'; }
    if (settings.job?.enabled && settings.job.cron && !settings.paused) settings.next_fire = Date.parse(nextFires(settings.job.cron, settings.job.timezone, 1)[0]);
    // Retain the pause until publication succeeds. A repeated wake also rearms
    // after a failed alarm write, even when settings already show the resumption.
    await this.publish(settings); await this.storage.put('settings', settings); await this.arm();
  }
  /**
   * Reserve and enqueue a run. `rearm` is false when the caller arms once at the end of its turn.
   * `finalize` ({ summary, last_outcome }) is a completed parent whose retry this is: a budget or
   * balance refusal commits the parent's final row and outcome with the pause, and marks the
   * thrown error `finalized`.
   */
  async start(args, rearm = true, finalize = null) {
    assert(this.env.COST_SAFETY_HARD_STOP !== 'true', 'cost_brake', 'Runs are paused by the operator', 503);
    if (this.env.SAFETY && (await rpc(this.env.SAFETY, 'global', 'status')).brake) {
      const prior = await this.storage.get('settings');
      if (prior) {
        const settings = { ...prior, paused: 'cost_brake' }; delete settings.resume_at;
        // Keep the due schedule retryable until the account sees the pause.
        // Otherwise a failed publication/alarm could hide it until recovery.
        await this.publish(settings);
        if (JSON.stringify(settings) !== JSON.stringify(prior)) await this.storage.put('settings', settings);
        await this.arm();
      }
      assert(false, 'cost_brake', 'Runs are paused pending cost reconciliation', 503);
    }
    const settings = await this.storage.get('settings'); assert(settings?.job, 'not_found', 'Job not found', 404);
    const prior = await this.readRun(args.id); if (prior) return { run: prior, duplicate: true, cost_microdollars: 0 };
    let reservation;
    try {
      reservation = await rpc(this.env.ACCOUNTS, settings.account, 'prepare-run', { ...args, name: settings.name, account: settings.account, test_action: settings.job.test_action });
    } catch (error) {
      const moneyRefusal = error.status === 402 && ['insufficient_balance', 'budget_day', 'budget_month'].includes(error.code);
      const creatorRefusal = error.details?.creator_bound && ((error.status === 401 && error.code === 'invalid_auth') || (error.status === 402 && ['key_budget_day', 'key_budget_month'].includes(error.code)));
      const scheduledInputRefusal = error.code === 'missing_input' && args.trigger === 'schedule';
      if (moneyRefusal || scheduledInputRefusal || creatorRefusal || error.code === 'job_creator_unknown') {
        if (finalize) settings.last_outcome = finalize.last_outcome;
        const prior = JSON.stringify(settings);
        const recheck = settings.paused === 'insufficient_balance' && settings.resume_at > Date.now() ? settings.resume_at : Date.now() + BALANCE_RECHECK_MS;
        settings.paused = error.code;
        delete settings.resume_at;
        if (['budget_day', 'key_budget_day'].includes(error.code)) settings.resume_at = Date.parse(new Date(Date.now() + DAY).toISOString().slice(0, 10));
        if (['budget_month', 'key_budget_month'].includes(error.code)) { const date = new Date(); settings.resume_at = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1); }
        // Money is added in tally, which does not tell cronly. A schedule refused for funds looks
        // again hourly (one lease request to tally), and the user can resume it at once.
        if (error.code === 'insufficient_balance') settings.resume_at = recheck; // repeated refusals keep the first deadline
        // Publish before committing the pause: a failed publication must leave
        // the due schedule available for alarm redelivery, even without a hold.
        await this.publish(settings);
        // One durable log records each transition. An input-dependent schedule
        // cannot supply its own input, so it must not keep retrying unpaid.
        if (JSON.stringify(settings) !== prior) {
          const pausedRun = { id: args.id, status: 'paused', reason: error.code, created_at: Date.now(), cost_microdollars: 0, job: settings.name };
          await this.history(pausedRun, false, settings, undefined, finalize?.summary);
          if (finalize) error.finalized = true;
        }
        // The pause's transaction already committed its resumption wakeup. Callers passing
        // rearm=false (alarm, completion) arm once at the end of the same turn.
        if (rearm) await this.arm();
      }
      throw error;
    }
    if (reservation.duplicate && reservation.settled) return { id: args.id, duplicate: true, cost_microdollars: 0 };
    const run = { id: args.id, job: settings.name, status: 'queued', reserved_microdollars: reservation.amount, ...reservation.pending };
    if (isDbaKeyId(reservation.pending.key_id) && !args.dba) {
      try { await this.checkDbaCredential(reservation.pending.key_id); }
      catch (error) {
        // A status-provider outage is a failed, paid run (without customer HTTP or JS
        // activation). Terminal revocations release the hold and pause only its creator's
        // schedule: a separate run-only caller cannot disable somebody else's schedule.
        if (![401, 403].includes(error.status)) {
          await this.history(run, false, null, reservation.retry);
          const completed = await this.result({ id: run.id, result: { status: 'failure', error: 'Creating credential status could not be checked', charge_microdollars: price(args.trigger === 'webhook' ? 'hook' : 'run', {}, { dba: true, unattended: true }) } });
          return { run: completed, cost_microdollars: completed.cost_microdollars || 0 };
        }
        await rpc(this.env.ACCOUNTS, settings.account, 'settle', { id: args.id, actual: 0 });
        if (reservation.job?.creator_key_id === reservation.pending.key_id) {
          settings.paused = 'invalid_auth'; delete settings.resume_at;
          await this.publish(settings); await this.storage.put('settings', settings);
        }
        if (rearm) await this.arm();
        throw error;
      }
    }
    await this.history(run, false, null, reservation.retry);
    if (run.expires_at <= Date.now()) {
      const expired = await this.result({ id: run.id, result: { status: 'expired', error: 'Result was not received before the deadline' } });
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
  async result(args, recover = false) {
    const summary = await this.storage.get(`history:${args.id}`);
    // The compact completion is authoritative. Redelivery must not load the
    // retained body (up to 16 KB) merely to acknowledge an already finished run.
    if (['success', 'failure', 'expired'].includes(summary?.status)) return this.completed(args.id, summary);
    const run = summary ? await this.record(summary) : await this.storage.get(`run:${args.id}`);
    if (recover && !run) return {};
    assert(run, 'not_found', 'Run not found', 404);
    if (['success', 'failure', 'expired'].includes(run.status)) return this.completed(args.id, summary);
    const staged = await this.storage.get(`run:${args.id}`);
    if (recover && !staged?.completion) return {};
    const outcome = staged?.completion || args.result;
    assert(outcome, 'missing_result', 'Run result is missing', 409);
    const settings = await this.storage.get('settings');
    // Persist the observed result before settlement can remove its execution hold.
    // Redelivery and the existing pending alarm can now finish the same outcome.
    if (!staged?.completion) await this.storage.put(`run:${args.id}`, { ...run, completion: outcome });
    // Keep new runs' retry input with the pending outbox: settlement removes the
    // account's execution snapshot before this object's completion can commit.
    const shouldRetry = run.trigger !== 'once' && outcome.status === 'failure' && run.attempt < (settings.job?.retries || 0);
    const retryData = shouldRetry ? (await this.storage.get(`history:${args.id}`))?.retry || await rpc(this.env.ACCOUNTS, settings.account, 'retry-data', { id: args.id }) : {};
    const receipt = await rpc(this.env.ACCOUNTS, settings.account, 'settle', { id: args.id, actual: outcome.charge_microdollars ?? run.reserved_microdollars, runtime: this.runtime({ ...settings, last_outcome: outcome.status }) });
    const result = { ...run, ...outcome, id: run.id, job: run.job, cost_microdollars: receipt.charged, subrequests: receipt.gateway_count ?? outcome.subrequests ?? 0, finished_at: Date.now() };
    delete result.input; delete result.key_id;
    const changed = settings.last_outcome !== result.status;
    settings.last_outcome = result.status;
    // S4: the retry is reserved before the parent finalizes, so no outbox row is written and
    // cleared. Until the final row commits the parent stays pending with its staged outcome
    // and retry input; redelivery settles idempotently and finds the deterministic retry id.
    const retry = shouldRetry ? { input: retryData.input || {}, key_id: run.key_id, attempt: run.attempt + 1, trigger: run.trigger, scheduled_at: run.scheduled_at } : null;
    if (!retry) await this.history(result, true, changed ? settings : null);
    else if (!await this.startRetry(args.id, retry, { summary: result, last_outcome: result.status })) {
      // Starting the retry awaited other objects, so finalize against current settings. A retry
      // that already finished (its reservation had expired) recorded the newer outcome.
      const latest = await this.storage.get('settings');
      const child = await this.storage.get(`history:${args.id}:retry`);
      const update = !['success', 'failure', 'expired'].includes(child?.status) && latest.last_outcome !== result.status;
      if (update) latest.last_outcome = result.status;
      await this.history(result, true, update ? latest : null);
    }
    await this.prune(); await this.arm(); return result;
  }
  async completed(id, summary) {
    // Older completions may still need publication. New completions publish
    // atomically with settlement, including when its response was lost.
    try { if (!summary?.settlement?.runtime_published) await this.publish(await this.storage.get('settings')); }
    finally { await this.dispatchRetry(id, summary); }
    return { duplicate: true };
  }
  /** Reserve a failed run's private retry, then clear its outbox; `rearm` is false when the caller arms afterwards. */
  async dispatchRetry(id, summary, rearm = true) {
    summary ||= await this.storage.get(`history:${id}`);
    if (!summary?.retry?.dispatch) return;
    const { retry: { dispatch: _dispatch, ...retry }, ...completed } = summary;
    await this.startRetry(id, retry, null, rearm);
    await this.storage.put(`history:${id}`, completed);
    if (this.historyCache) this.historyCache = this.historyCache.map(r => r.id === id ? completed : r);
  }
  /**
   * Start a failed run's retry; returns true when a refusal pause also committed `finalize`.
   * Revoked/expired keys, newly required input and budget/balance refusals cannot authorize
   * this retry later either, so they end it rather than wake an unpaid loop. Infrastructure
   * failures throw, keeping the parent recoverable for funded redelivery.
   */
  async startRetry(id, retry, finalize = null, rearm = false) {
    try {
      if (isDbaKeyId(retry.key_id)) {
        // A known revocation refuses the retry before any hold. A status outage (bounded by the
        // DBA fetch timeout) no longer throws for unpaid redelivery: the retry reserves, and its
        // prepaid post-hold check settles the outage as a paid failure (DBA B11 J5 retry-cost audit).
        try { await this.checkDbaCredential(retry.key_id); }
        catch (error) { if ([401, 403].includes(error.status)) throw error; }
      }
      await this.start({ ...retry, id: `${id}:retry`, retry: true }, rearm, finalize);
    } catch (error) {
      if (![400, 401, 402, 403, 404, 409, 429].includes(error.status) && !['cost_brake', 'sandbox_acceptance_required'].includes(error.code)) throw error;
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
    const account = (await this.storage.get('settings'))?.account; if (!account) return;
    const key = await rpc(this.env.ACCOUNTS, account, 'dba-key-status', { credential_id: credentialId });
    // Missing, revoked and expired rows are already refused by the reservation itself.
    assert(key.found && !key.revoked && key.status && key.expires_at > Date.now(), 'invalid_auth', 'The creating credential needs reapproval', 401);
    if (await dbaStatusRevoked(this.env, key.status)) {
      await rpc(this.env.ACCOUNTS, account, 'dba-key-revoked', { credential_id: credentialId });
      assert(false, 'invalid_auth', 'The creating credential was revoked', 401);
    }
  }
  async summaries() {
    if (!this.historyCache) this.historyCache = [...(await this.storage.list({ prefix: 'history:' })).values()];
    return this.historyCache;
  }
  async readRun(id) {
    const summary = await this.storage.get(`history:${id}`);
    return summary ? this.record(summary) : this.storage.get(`run:${id}`);
  }
  async record(summary) {
    const { pending, retry: _retry, settlement, ...publicSummary } = summary;
    // Older pending records kept their full metadata in a separate run row.
    if (pending) return { ...publicSummary, ...pending };
    const { completion, ...body } = (await this.storage.get(`run:${summary.id}`)) || publicSummary;
    // Finalization commits only the compact index. The immutable staged body is
    // already durable before billing; overlay the committed settlement metadata.
    if (settlement && completion) {
      const { input: _input, key_id: _key, ...result } = { ...body, ...completion, ...publicSummary, ...settlement };
      delete result.runtime_published;
      return result;
    }
    return body;
  }
  /** Index a run; `parent` is a completed run finalized in the same transaction (a refused retry's). */
  async history(run, finalized = false, settings = null, retry, parent) {
    const summary = this.summarize(run, finalized, retry);
    const wake = summary.pending && !summary.pending.enqueued;
    const final = parent ? this.summarize(parent, true) : null;
    if (finalized || wake || settings || final) await this.storage.transaction(async tx => {
      await tx.put(`history:${summary.id}`, summary);
      if (final) await tx.put(`history:${final.id}`, final);
      if (settings) await tx.put('settings', settings);
      // Pending outboxes and budget pauses commit with their wakeups, so a failed
      // enqueue or restart cannot strand dispatch or the next budget window.
      const next = wake ? Date.now() + 1000 : settings?.resume_at;
      if (next) {
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > next) await tx.setAlarm(next);
      }
    });
    else await this.storage.put(`history:${summary.id}`, summary);
    if (this.historyCache) this.historyCache = [summary, ...(final ? [final] : []), ...this.historyCache.filter(r => r.id !== summary.id && r.id !== final?.id)];
  }
  summarize(run, finalized = false, retry) {
    const { id, job, status, created_at, trigger, scheduled_at, finished_at, cost_microdollars, http_status, reason } = run;
    const summary = { id, job, status, created_at, trigger, scheduled_at, finished_at, cost_microdollars, http_status, reason };
    if (retry) summary.retry = retry;
    if (finalized) summary.settlement = { subrequests: run.subrequests, runtime_published: true };
    // Pending metadata fits in the compact index; only completed logs need a body row.
    if (status === 'queued' || status === 'running') {
      const { expires_at, reserved_microdollars, attempt, key_id, enqueued } = run;
      summary.pending = { expires_at, reserved_microdollars, attempt, key_id, enqueued };
    }
    return summary;
  }
  async publish(settings) {
    await rpc(this.env.ACCOUNTS, settings.account, 'job-runtime', { name: settings.name, runtime: this.runtime(settings) });
  }
  runtime(settings) { return { next_fire: settings.next_fire, paused: settings.paused, last_outcome: settings.last_outcome || null }; }
  async prune() {
    const records = (await this.summaries()).map(r => [`history:${r.id}`, r]).sort(([, a], [, b]) => b.created_at - a.created_at);
    for (const [index, [key, run]] of records.entries()) {
      // These rows are also recovery outboxes. Retention must not discard paid
      // work or a retry that has not yet been reserved, even after a long outage.
      if (['queued', 'running'].includes(run.status) || run.retry?.dispatch) continue;
      if (index < 1000 && run.created_at >= Date.now() - 30 * DAY) continue;
      await this.storage.transaction(async tx => {
        await tx.delete(`run:${run.id}`); await tx.delete(key);
      });
      this.historyCache = this.historyCache.filter(r => r.id !== run.id);
    }
  }
  async alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      let settings = await this.storage.get('settings'); if (!settings) return;
      await dispatchOneShots(this);
      const pending = await Promise.all((await this.summaries()).filter(r => ['queued', 'running'].includes(r.status)).map(r => this.record(r)));
      for (const run of pending.filter(Boolean)) {
        if (!['queued', 'running'].includes(run.status)) continue;
        if (run.expires_at <= Date.now()) await this.result({ id: run.id, result: { status: 'expired', error: 'Result was not received before the deadline' } });
        else if (!run.enqueued) await this.send(run, settings);
      }
      for (const summary of await this.summaries()) if (summary.retry?.dispatch) await this.dispatchRetry(summary.id, null, false);
      // Expiry reporting can update the outcome or pause a refused retry.
      settings = await this.storage.get('settings');
      if (settings.resume_at && settings.resume_at <= Date.now()) {
        // Publish first: a failed cross-object update must leave the deadline
        // durable so alarm redelivery can retry the transition.
        const resumed = { ...settings, paused: null, resume_at: null };
        await this.publish(resumed); await this.storage.put('settings', resumed); settings = resumed;
      }
      const due = settings.next_fire;
      if (!settings.paused && settings.job?.enabled && due && due <= Date.now()) {
        // Persist advancement after reserving/enqueuing; deterministic IDs survive alarm retries.
        const late = Date.now() - due > 60000;
        let started = null;
        if (!late || settings.job.missed === 'run_once') {
          try { started = await this.start({ id: `${settings.account}:${settings.name}:${due}`, trigger: 'schedule', scheduled_at: new Date(due).toISOString(), input: {} }, false); }
          catch (error) { if (![402, 409, 429, 503].includes(error.status) && error.code !== 'missing_input') throw error; }
        }
        settings = await this.storage.get('settings');
        // Refusal handling already committed and published any pause. Otherwise
        // publish before advancing durably: the old due time makes a failed
        // publication retryable, including skipped runs with no pending outbox.
        if (!settings.paused) {
          settings.next_fire = Date.parse(nextFires(settings.job.cron, settings.job.timezone, 1)[0]);
          // S4: a run this turn freshly queued settles with runtime read from these settings, so
          // its settlement publishes the advancement (one runtime write and request fewer). If
          // the write below fails, the alarm retry finds a duplicate and publishes here instead.
          const settles = started && !started.duplicate && started.run?.status === 'queued';
          if (!settles) await this.publish(settings);
          await this.storage.put('settings', settings);
        }
      }
      await this.prune(); await this.arm();
    });
  }
}
