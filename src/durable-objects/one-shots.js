/** B5: bounded once-at-UTC scheduling. JobDO serializes dispatch with cancellation.
 * Claiming dispatch makes cancellation too late, even if a cross-object reply is lost.
 * Existing execution holds and the Queue claim prevent duplicate external side effects.
 */
import { assert } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { canonicalJson } from '../utils/records.js';
import { digest } from '../utils/crypto.js';
import { validateRunInput } from '../services/run-input.js';
import { meterQuote } from '../utils/pricing.js';

const DAY = 86400000;
export const ONE_SHOT_LIMITS = Object.freeze({ count: 100, horizon: 30 * DAY, retention: 30 * DAY, inputBytes: 8192, attempts: 5 });
const key = id => `once:${id}`;
const pending = row => ['scheduled', 'dispatching'].includes(row.state);
const publicRow = row =>
  Object.fromEntries(
    [
      'id',
      'at',
      'state',
      'run_id',
      'created_at',
      'finished_at',
      'reason',
      'execution_limit_microdollars',
      'definition_hash'
    ]
      .filter(k => row[k] !== undefined)
      .map(k => [k, row[k]])
  );

async function onceContext(object, args) {
  const settings = await object.storage.get('settings');
  assert(settings?.account, 'not_found', 'Job not found', 404);
  assert(typeof args.id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(args.id), 'invalid_once_id', 'Invalid one-shot id');
  const prior = await object.storage.get(key(args.id));
  return { settings, prior };
}

/** One-shot RPCs share JobDO's lock. Reads expose metadata only. */
export const ONE_SHOT_OPERATIONS = Object.freeze({
  async 'once-list'(object) {
    return { items: [...(await object.storage.list({ prefix: 'once:' })).values()].map(publicRow) };
  },
  async 'once-read'(object, args) {
    const { prior } = await onceContext(object, args);
    assert(prior, 'not_found', 'One-shot not found', 404);
    return { once: publicRow(prior) };
  },
  async 'once-cancel'(object, args) {
    const { settings, prior } = await onceContext(object, args);
    assert(prior, 'not_found', 'One-shot not found', 404);
    assert(prior.state === 'scheduled' || prior.state === 'cancelled', 'already_dispatched', 'Dispatch has started; this run may already execute', 409);
    if (args.dry_run) return meterQuote('one_shot', { units: prior.state === 'cancelled' ? 0 : 1, dba: args.dba });
    if (prior.state === 'cancelled') return { once: publicRow(prior), cost_microdollars: 0 };
    const receipt = await doRpc(object.env, 'ACCOUNTS', settings.account, 'bill-change', {
      operation: 'one_shot',
      id: `once-cancel:${settings.name}:${args.id}`,
      request_hash: prior.request_hash,
      key_id: args.key_id,
      dba: args.dba
    });
    // JobDO's orchestration lock covers the charge and state change. A lost charge reply
    // retries its receipt; a failed row write cannot pretend cancellation succeeded.
    const row = { ...publicRow(prior), state: 'cancelled', finished_at: Date.now(), request_hash: prior.request_hash, intent_hash: prior.intent_hash };
    await storeAndArm(object, row);
    return { once: publicRow(row), ...receipt };
  },
  async 'once-create'(object, args) {
    const { settings, prior } = await onceContext(object, args);
    const input = validateRunInput(args.input);
    assert(new TextEncoder().encode(JSON.stringify(input)).length <= ONE_SHOT_LIMITS.inputBytes, 'invalid_input', 'One-shot input must fit in 8 KiB');
    const intentHash = await digest(canonicalJson({ at: args.at, input, key_id: args.key_id || null }));
    if (prior) {
      return replayCreate(object, args, prior, intentHash);
    }
    const now = Date.now();
    assert(
      Number.isSafeInteger(args.at) && args.at > now && args.at <= now + ONE_SHOT_LIMITS.horizon,
      'invalid_once_time',
      'Choose a future UTC instant within 30 days'
    );
    assert(settings.job?.enabled, 'job_disabled', 'Job is disabled', 409);
    assert((await object.storage.list({ prefix: 'once:' })).size < ONE_SHOT_LIMITS.count, 'once_limit', 'At most 100 retained one-shots per job', 409);
    const quote = await doRpc(object.env, 'ACCOUNTS', settings.account, 'prepare-run', {
      id: 'preview',
      name: settings.name,
      input,
      key_id: args.key_id,
      trigger: 'once',
      dry_run: true,
      freeze_definition: true
    });
    if (args.dry_run) {
      return {
        ...meterQuote('one_shot', { dba: args.dba }),
        execution_quote_microdollars: quote.quote_microdollars,
        definition_hash: quote.definition_hash
      };
    }
    assert(
      args.approved_definition === quote.definition_hash &&
        Number.isSafeInteger(args.execution_limit) &&
        args.execution_limit >= quote.quote_microdollars,
      'quote_changed',
      'Review a dry-run quote and send its definition hash and execution price limit',
      409
    );
    const requestHash = await digest(
      canonicalJson({
        intent_hash: intentHash,
        definition_hash: args.approved_definition,
        execution_limit: args.execution_limit
      })
    );
    const receipt = await doRpc(object.env, 'ACCOUNTS', settings.account, 'bill-change', {
      operation: 'one_shot',
      id: `once-create:${settings.name}:${args.id}`,
      request_hash: requestHash,
      key_id: args.key_id,
      dba: args.dba
    });
    const row = {
      id: args.id,
      at: args.at,
      state: 'scheduled',
      created_at: now,
      input,
      key_id: args.key_id || null,
      request_hash: requestHash,
      intent_hash: intentHash,
      definition_hash: quote.definition_hash,
      execution_limit_microdollars: args.execution_limit
    };
    await storeAndArm(object, row);
    return { once: publicRow(row), execution_quote_microdollars: quote.quote_microdollars, ...receipt };
  }
});

/** The same id again returns its row, unless anything the caller chose differs. */
async function replayCreate(object, args, prior, intentHash) {
  assert(
    prior.intent_hash === intentHash &&
      (args.approved_definition === undefined || args.approved_definition === prior.definition_hash) &&
      (args.execution_limit === undefined || args.execution_limit === prior.execution_limit_microdollars),
    'idempotency_conflict',
    'One-shot id reused with different settings',
    409
  );
  if (!args.dry_run) await object.arm(); // Repairs an alarm write lost after a successful create.
  return {
    once: publicRow(prior),
    cost_microdollars: 0,
    ...(args.dry_run
      ? {
          quote_microdollars: 0,
          execution_quote_microdollars: prior.execution_limit_microdollars,
          definition_hash: prior.definition_hash
        }
      : {})
  };
}

async function storeAndArm(object, row) {
  await object.storage.transaction(async tx => {
    await tx.put(key(row.id), row);
    const when = pending(row) ? row.next_attempt_at || row.at : row.finished_at + ONE_SHOT_LIMITS.retention;
    const alarm = await tx.getAlarm();
    if (alarm === null || alarm > when) await tx.setAlarm(Math.max(Date.now() + 1000, when));
  });
}

/** Deadline and retention alarms are prepaid by creation/cancellation. Never wake early to poll. */
export async function oneShotTimers(object) {
  return [...(await object.storage.list({ prefix: 'once:' })).values()].map(row => pending(row)
    ? row.next_attempt_at || row.at : row.finished_at + ONE_SHOT_LIMITS.retention);
}

async function dispatchOneShotRow(object, row, now) {
  const settings = await object.storage.get('settings');
  const runId = `${settings.account}:${settings.name}:once:${row.id}`;
  // Commit this with a watchdog: a crash before reservation must not strand the claim.
  const claimed = {
    ...row,
    state: 'dispatching',
    run_id: runId,
    attempts: (row.attempts || 0) + 1,
    next_attempt_at: now + 60000
  };
  await storeAndArm(object, claimed);
  try {
    await object.start(
      {
        id: runId,
        trigger: 'once',
        input: row.input,
        key_id: row.key_id || undefined,
        expected_definition: row.definition_hash,
        max_price: row.execution_limit_microdollars,
        scheduled_at: new Date(row.at).toISOString()
      },
      false
    );
    await storeAndArm(object, {
      ...publicRow(claimed),
      state: 'dispatched',
      finished_at: now,
      request_hash: row.request_hash,
      intent_hash: row.intent_hash
    });
  } catch (error) {
    // User/policy refusals are terminal. Uncertain infrastructure failures may already
    // have reserved a run; the deterministic run id recovers its prepaid outbox.
    const refused = (error.status && error.status < 500) || error.code === 'cost_brake';
    if (refused || claimed.attempts >= ONE_SHOT_LIMITS.attempts) {
      await storeAndArm(object, {
        ...publicRow(claimed),
        state: refused ? 'refused' : 'needs_attention',
        reason: typeof error.code === 'string' ? error.code.slice(0, 80) : 'dispatch_unknown',
        finished_at: now,
        request_hash: row.request_hash,
        intent_hash: row.intent_hash
      });
    }
    // Otherwise the claim and one-minute watchdog remain for the next bounded attempt.
  }
}

/** A durable dispatch claim wins against cancellation. Infrastructure recovery is bounded. */
export async function dispatchOneShots(object) {
  const now = Date.now();
  for (const [storageKey, row] of await object.storage.list({ prefix: 'once:' })) {
    if (!pending(row)) {
      if (row.finished_at + ONE_SHOT_LIMITS.retention <= now) await object.storage.delete(storageKey);
      continue;
    }
    if (row.at > now || (row.next_attempt_at || 0) > now) continue;
    await dispatchOneShotRow(object, row, now);
  }
}
