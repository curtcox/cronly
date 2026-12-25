import { assert } from '../utils/errors.js';
import { lazyOperationMap } from '../utils/do-operation.js';
import { doRpc } from '../rpc/rpc-client.js';
import { digest } from '../utils/crypto.js';
import { nextFires } from '../services/cron.js';
import { jobDefinition } from '../services/definitions.js';
import { compareRuns, runCursor, parseRunCursor } from '../services/run-pagination.js';
import { sameRecord } from '../utils/records.js';
import { revokeEvenUnfunded } from '../services/unfunded-revocation.js';
import { hasJobAuthority } from './job-authority.js';
import { ONE_SHOT_OPERATIONS } from './one-shots.js';

function triggerRequestHash(jobName, args) {
  const details = args.revoke
    ? {}
    : { rate: args.rate, ...(args.verify ? { verify: args.verify } : {}) };
  return digest(JSON.stringify({ job: jobName, id: args.id, revoke: !!args.revoke, ...details }));
}

function nextTriggerRecord(prior, args) {
  // Revocation must preserve the creation settings: a later create replay
  // returns its original token without restoring access or rewriting state.
  const verify = args.revoke ? prior.verify : args.verify;
  return {
    id: args.id,
    rate: args.revoke ? prior.rate : args.rate,
    revoked: args.revoke || prior?.revoked || false,
    ...(verify ? { verify } : {})
  };
}

/** The next fire of a saved job: an unchanged schedule keeps the occurrence it already waits for. */
function nextFire(job, prior) {
  if (!job?.enabled || !job.cron) return null;
  const unchanged = prior?.job?.cron === job.cron && prior.job.timezone === job.timezone;
  if (unchanged && prior.next_fire > Date.now()) return prior.next_fire;
  return Date.parse(nextFires(job.cron, job.timezone, 1)[0]);
}

/** Job RPCs execute under JobDO's orchestration lock. */
export const jobOperations = lazyOperationMap(() => ({
  ...ONE_SHOT_OPERATIONS,
  async 'configure'(object, args) {
    const prior = await object.storage.get('settings');
    /** @type {Record<string, any>} */
    const settings = {
      account: args.account,
      name: args.name,
      job: args.job ? jobDefinition(args.job) : args.job,
      paused: null,
      ...(prior?.last_outcome ? { last_outcome: prior.last_outcome } : {})
    };
    if (args.job && !args.job.test_action && !hasJobAuthority(args.job)) settings.paused = 'job_creator_unknown';
    settings.next_fire = nextFire(args.job, prior);
    if (!sameRecord(prior, settings)) await object.storage.put('settings', settings);
    await object.publish(settings);
    await object.arm();
    return settings;
  },
  async 'triggers'(object, _args) {
    const items = [...(await object.storage.list({ prefix: 'trigger:' })).values()].map(
      ({ id, rate, revoked, verify }) => ({ id, rate_per_minute: rate, revoked, ...(verify ? { verify } : {}) })
    );
    return { items };
  },
  async 'leaked-trigger'(object, args) {
    const trigger = await object.storage.get(`trigger:${args.id}`);
    if (!trigger) return { label: 'false_positive', revoked: false };
    if (!trigger.revoked) {
      await object.storage.put(`trigger:${args.id}`, { ...trigger, revoked: true, revoked_reason: 'leaked' });
    }
    return { label: 'true_positive', revoked: !trigger.revoked };
  },
  async 'change-trigger'(object, args) {
    const settings = await object.storage.get('settings');
    assert(settings?.job, 'not_found', 'Job not found', 404);
    const prior = await object.storage.get(`trigger:${args.id}`);
    if (args.revoke) assert(prior, 'not_found', 'Trigger not found', 404);
    else if (!args.dry_run) {
      assert(!prior || (prior.rate === args.rate && prior.verify === args.verify), 'idempotency_conflict', 'Trigger id already used', 409);
    }
    assert(prior || (await object.storage.list({ prefix: 'trigger:' })).size < 100, 'trigger_limit', 'Maximum 100 triggers per job');
    const request_hash = await triggerRequestHash(settings.name, args);
    const bill = waived => doRpc(object.env, 'ACCOUNTS', settings.account, 'bill-change', {
      id: `trigger:${settings.name}:${args.id}:${args.revoke ? 'revoke' : 'create'}`,
      request_hash,
      key_id: args.key_id,
      dry_run: args.dry_run,
      ...(waived ? { waived, repeated: !!prior?.revoked } : {})
    });
    // A trigger that is already revoked replays its receipt, or costs nothing.
    const result = await (args.revoke ? prior.revoked ? bill(true) : revokeEvenUnfunded(bill) : bill(false));
    const trigger = nextTriggerRecord(prior, args);
    if (!args.dry_run && !sameRecord(prior, trigger)) await object.storage.put(`trigger:${args.id}`, trigger);
    return { ...result, id: args.id };
  },
  async 'hook'(object, args) {
    const settings = await object.storage.get('settings');
    const trigger = await object.storage.get(`trigger:${args.token_id}`);
    assert(settings?.job && trigger && !trigger.revoked, 'invalid_trigger', 'Invalid trigger token', 401);
    // Verified triggers only run after their transport-specific signature check.
    assert((trigger.verify ?? null) === (args.verify ?? null), 'invalid_trigger', 'Invalid trigger token', 401);
    // Validate current definitions and input without consuming a token attempt
    // or replaying a prior run that used the caller's idempotency key.
    if (args.dry_run) {
      return doRpc(object.env, 'ACCOUNTS', settings.account, 'prepare-run', {
        id: 'preview',
        name: settings.name,
        input: args.input,
        trigger: 'webhook',
        dry_run: true
      });
    }
    let bucket = await object.storage.get(`trigger-rate:${args.token_id}`);
    const now = Date.now();
    if (!bucket || bucket.reset <= now) bucket = { count: 0, reset: now + 60000 };
    const operation = await digest(args.id);
    // A lost reservation reply or pending write must remain recoverable at
    // the token limit. Remember at most the configured 60 distinct attempts
    // in this same bounded row; known retries need no additional rate write.
    if (!bucket.ids?.includes(operation)) {
      assert(bucket.count < trigger.rate, 'rate_limited', 'Trigger rate exceeded', 429);
      bucket = { ...bucket, count: bucket.count + 1, ids: [...(bucket.ids || []), operation] };
      await object.storage.put(`trigger-rate:${args.token_id}`, bucket);
    }
    return object.start({ ...args, trigger: 'webhook', scheduled_at: new Date().toISOString() });
  },
  async 'status'(object, _args) {
    return await object.storage.get('settings') || {};
  },
  async 'test-action'(object, args) {
    // Test setup and reservation share one orchestration turn/request. Keep
    // the same durable configure/start steps so either can recover alone.
    await object.dispatch({
      op: 'configure',
      account: args.account,
      name: `_test:${args.test_action}`,
      job: { action: args.test_action, test_action: args.test_action, enabled: true, cron: null, retries: 0 }
    });
    return object.start(args);
  },
  async 'start'(object, args) {
    return object.start(args);
  },
  async 'result'(object, args) {
    return object.result(args);
  },
  async 'recover-result'(object, args) {
    return object.result(args, true);
  },
  async 'wake'(object, args) {
    const settings = await object.storage.get('settings');
    if (!settings?.job) return {};
    if (settings.paused === (args.reason || 'insufficient_balance') || args.force) {
      await object.reconcile();
    } else {
      await object.publish(settings);
      await object.arm();
    }
    return {};
  },
  async 'runs'(object, args) {
    const limit = Math.min(args.limit || 100, 100);
    const before = args.before || Infinity;
    const cursor = parseRunCursor(args.cursor);
    const entries = (await object.summaries())
      .filter(
        r =>
          r.created_at < before &&
          (!cursor || compareRuns(r, cursor) > 0) &&
          (!args.status || r.status === args.status) &&
          (!args.from || r.created_at >= args.from) &&
          (!args.to || r.created_at <= args.to)
      )
      .sort(compareRuns);
    const page = entries.slice(0, limit);
    const items = args.summary
      ? page.map(({ pending: _pending, retry: _retry, settlement: _settlement, ...summary }) => summary)
      : await Promise.all(page.map(r => object.record(r)));
    return {
      items: items.filter(Boolean),
      next_before: entries.length > limit ? page.at(-1).created_at : null,
      next_cursor: entries.length > limit ? runCursor(page.at(-1)) : null
    };
  },
  async 'run'(object, args) {
    return (await object.readRun(args.id)) || {};
  }
}));
