import { jobAudience } from '../utils/job-templates.js';
import { requireJobAuthority } from './job-authority.js';
import { isDbaKeyId } from '../services/dba-account-policy.js';
import { javascriptVersion } from '../services/javascript-package.js';
import { PRICES } from '../utils/pricing.js';
import { assert } from '../utils/errors.js';
import { metered } from './metered.js';
import { keyBudget } from './definitions.js';
import { references, templateFields } from '../services/templates.js';
import { COST_POLICY, dbaVerifications } from '../utils/cost-policy.js';
import { getHold, listHolds, putHold } from './hold-storage.js';
import { runActivity, lastRun } from './run-activity.js';
import { validateRunInput } from '../services/run-input.js';
import { jobDefinition } from '../services/definitions.js';
import { canonicalJson } from '../utils/records.js';
import { digest } from '../utils/crypto.js';

// Recovery must use the original reservation, even if a response or JobDO write
// was lost. Return only orchestration data, never the frozen credentials/code.
function prepared(hold) {
  const execution = hold.execution;
  return {
    id: hold.id, amount: hold.amount, settled: hold.settled, job: execution?.job,
    pending: {
      created_at: hold.created_at,
      expires_at: hold.expires_at,
      key_id: hold.key_id,
      trigger: execution?.trigger,
      scheduled_at: execution?.scheduled_at,
      attempt: execution?.attempt || 0
    },
    retry: execution?.job.retries ? { input: execution.input || {} } : undefined
  };
}
async function loadActiveJobBroker(tx, args, action) {
  const audience = jobAudience(action);
  if (!audience) return undefined;
  const broker = await tx.get(`dba-job:${args.name}`);
  assert(
    !args.test_action &&
      broker?.phase === 'active' &&
      !broker.upstream_revoked &&
      broker.meta.exp * 1000 > Date.now() &&
      broker.meta.aud.includes(audience),
    'job_access_unavailable',
    'Give this job approved access before running it',
    409
  );
  return broker;
}

/**
 * The fingerprint a one-shot's review pins (docs/one-shot-runs.md). Clients compute it from the job
 * and action they read, so it leaves out the maximum price that reads add to a job.
 */
const hashDefinition = (job, action) => digest(canonicalJson({ job: jobDefinition(job), action }));

/** Jobs saved before 2026-12-20 store that price, and one-shots scheduled on them until 2026-12-24 hashed it. */
const hashStoredDefinition = (job, action) => digest(canonicalJson({ job, action }));

async function loadRunDefinitions(tx, args, env) {
  const job = args.test_action
    ? { action: args.test_action, enabled: true, overlap: 'allow', retries: 0, budget: {}, cron: null }
    : await tx.get(`def:jobs:${args.name}`);
  assert(job, 'not_found', 'Job not found', 404);
  assert(job.enabled, 'job_disabled', 'Job is disabled', 409);
  if (!args.test_action && (args.trigger !== 'manual' || args.retry)) requireJobAuthority(job);
  const action = await tx.get(`def:actions:${job.action}`);
  assert(action, 'unknown_action', 'Action missing', 409);
  const definitionHash = args.expected_definition || args.freeze_definition ? await hashDefinition(job, action) : null;
  if (args.expected_definition) {
    assert(
      definitionHash === args.expected_definition || (await hashStoredDefinition(job, action)) === args.expected_definition,
      'definition_changed',
      'Job or action changed after this one-shot was scheduled',
      409
    );
  }
  if (action.type === 'javascript' && env.ENVIRONMENT === 'production') {
    assert(
      env.JS_LIVE_ACCEPTED === 'true' || (await tx.get('profile')).id === env.JS_ACCEPTANCE_ACCOUNT,
      'sandbox_acceptance_required',
      'JavaScript requires live sandbox acceptance',
      503
    );
  }
  const broker = await loadActiveJobBroker(tx, args, action);
  return { job, action, definitionHash, broker };
}

/** The time a scheduled run or its retry was due; undefined for every other trigger. */
function dueTime(args) {
  return args.trigger === 'schedule' ? Date.parse(args.scheduled_at) || undefined : undefined;
}

async function enforceRunLimits(tx, args, job, now) {
  const holds = await listHolds(tx);
  assert(
    holds.filter(h => h.kind === 'run').length < COST_POLICY.concurrency,
    'concurrency_limit',
    'Maximum concurrent account runs reached',
    429
  );
  if (job.overlap === 'skip') assert(!holds.some(h => h.job === args.name), 'overlap', 'Previous run is unfinished', 409);
  const activity = await runActivity(tx);
  const last = await lastRun(tx, args.name, activity);
  // Each alarm fires a different few milliseconds late, so start times cannot tell whether two
  // scheduled runs are a minute apart. Every other pair of runs is limited by when they start.
  const due = dueTime(args);
  const nextOccurrence = due && last?.due && due - last.due >= 60000;
  if (!args.retry) assert(!last || nextOccurrence || now - last.started >= 60000, 'run_rate_limit', 'Maximum one run per minute per job', 429);
  return activity;
}

async function collectActionContext(tx, action, input) {
  const vars = {};
  const secrets = {};
  if (action.type === 'javascript') {
    for (const [key, value] of await tx.list({ prefix: 'def:variables:' })) vars[key.slice('def:variables:'.length)] = value;
    for (const [key, value] of await tx.list({ prefix: 'def:secrets:' })) secrets[key.slice('def:secrets:'.length)] = value;
    return { vars, secrets };
  }
  for (const { type, name } of references(templateFields(action))) {
    if (type === 'var') vars[name] = await tx.get(`def:variables:${name}`);
    if (type === 'secret') secrets[name] = await tx.get(`def:secrets:${name}`);
    if (type === 'input') assert(Object.hasOwn(input, name), 'missing_input', `Missing webhook input: ${name}`);
  }
  return { vars, secrets };
}

/** Freeze the action and only the referenced credentials inside the prepaid hold. */
export async function prepareRun(tx, args, env = {}) {
  validateRunInput(args.input);
  const prior = (await getHold(tx, args.id)) || (await tx.get(`receipt:${args.id}`));
  if (prior) return { ...prepared(prior), duplicate: true };
  const { job, action, definitionHash, broker } = await loadRunDefinitions(tx, args, env);
  const now = Date.now();
  const activity = await enforceRunLimits(tx, args, job, now);
  const { vars, secrets } = await collectActionContext(tx, action, args.input);
  // Foreground proofs pay for their verifications; unattended work checks its saved DBA
  // creator again. Both use the normal DBA verification fee, including later attempts.
  const keyId = args.key_id || job.creator_key_id;
  const foreground = dbaVerifications(args.dba) && !args.retry && args.trigger === 'manual';
  const dba = foreground ? args.dba : isDbaKeyId(keyId);
  // Unattended creator checks wait inside JobDO (bounded status fetches); foreground ones in the Worker.
  try {
    const result = await metered(
      tx,
      args.trigger === 'webhook' ? 'hook' : 'run',
      {
        id: args.id,
        dry_run: args.dry_run,
        action,
        dba,
        unattended: !foreground,
        max_price: args.max_price,
        now,
        activity: { name: args.name, now, due: dueTime(args), items: activity },
        prepare: async () => ({
          job: args.name,
          action: job.action,
          budget: job.budget,
          ...(await keyBudget(tx, keyId)),
          execution: {
            ...(broker ? { broker_jkt: broker.identity.jkt } : {}),
            version: action.type === 'javascript' ? await javascriptVersion(action) : null,
            action,
            vars,
            secrets,
            job,
            input: args.input,
            trigger: args.trigger,
            scheduled_at: args.scheduled_at,
            attempt: args.attempt || 0
          },
          ttl_ms: 120000
        })
      },
      async hold => {
        // The index routes retained test logs even after action deletion.
        if (args.test_action && !(await tx.get(`job-index:${args.name}`))) {
          await tx.put(`job-index:${args.name}`, { name: args.name, account: args.account, updated_at: now });
        }
        return prepared(hold);
      }
    );
    return args.dry_run && args.freeze_definition ? { ...result, definition_hash: definitionHash } : result;
  } catch (error) {
    if (error.code !== 'price_changed' && keyId && keyId === job.creator_key_id) {
      error.details = { ...error.details, creator_bound: true };
    }
    throw error;
  }
}
/** A queue redelivery cannot re-execute an already claimed external request. */
export async function claimRun(tx, id) {
  const hold = await getHold(tx, id);
  assert(hold && hold.expires_at > Date.now(), 'expired_run', 'Run hold expired', 409);
  if (hold.claimed) return { duplicate: true };
  let actual_price = hold.amount;
  let activation_day;
  if (hold.execution.action.type === 'javascript') {
    // Queue delay can cross UTC midnight. Budgets keep the reservation period,
    // while activation follows execution and only recognizes settled payments.
    activation_day = new Date().toISOString().slice(0, 10);
    const activationKey = `activation:${hold.execution.version}:${activation_day}`;
    if (await tx.get(activationKey)) actual_price -= PRICES.jsActivation;
  }
  await putHold(tx, { ...hold, claimed: true, actual_price, ...(activation_day ? { activation_day } : {}) });
  return { ...hold.execution, amount: hold.amount, actual_price };
}
