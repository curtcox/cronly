import { stopJobBroker, syncJobSchedule } from './job-schedule.js';
import { hasJobAuthority } from './job-authority.js';
import { COLLECTIONS, jobDefinition, normalize, validateConfig, validateName } from '../services/definitions.js';
import { assert } from '../utils/errors.js';
import { encryptSecret, secretMetadata } from '../services/secrets.js';
import { digest } from '../utils/crypto.js';
import { funds } from './ledger.js';
import { metered } from './metered.js';
import { price } from '../utils/pricing.js';
import { configDiff } from '../services/config.js';
import { dbaKeyBudget } from './dba-account.js';
import { isDbaKeyId } from '../services/dba-account-policy.js';
/** Assemble the bounded account graph from individually stored definitions. */
export async function loadConfig(tx, { publicView = false, includeRunPrices = false } = {}) {
  const config = {};
  for (const kind of COLLECTIONS) {
    config[kind] = Object.fromEntries(
      [...(await tx.list({ prefix: `def:${kind}:` }))].map(([key, value]) => [
        key.slice(`def:${kind}:`.length),
        kind === 'secrets' && publicView ? secretMetadata(value) : value
      ])
    );
  }
  // Quotes follow current prices even when a definition predates a price change.
  // Queued executions keep their already-reserved amount in the hold instead.
  for (const [name, job] of Object.entries(config.jobs)) {
    config.jobs[name] = includeRunPrices
      ? { ...job, max_run_microdollars: price('run', config.actions[job.action], { dba: isDbaKeyId(job.creator_key_id), unattended: true }) }
      : jobDefinition(job);
  }
  return config;
}
/** Apply the same budget restrictions to every operation delegated through a key. */
export async function keyBudget(tx, id) {
  if (!id) return {};
  // A devicebasedauth.org credential id (crd_…) carries its grant's monthly cap instead.
  if (isDbaKeyId(id)) return dbaKeyBudget(tx, id);
  const key = await tx.get(`key:${id}`);
  assert(key && !key.revoked && key.expires_at > Date.now(), 'invalid_auth', 'API key revoked or expired', 401);
  return { key_id: id, key_budget: key.daily_spend_microdollars === null ? {} : { day: key.daily_spend_microdollars } };
}
/** Bind imports to the submitted document, never a diff recomputed on retry. */
export async function putConfig(tx, args, env) {
  const requestHash = await digest(JSON.stringify(args.config));
  const receiptKey = `config-import:${args.key_id || 'session'}:${args.id}`;
  if (!args.dry_run) {
    const prior = await tx.get(receiptKey);
    if (prior) {
      assert(prior.request_hash === requestHash, 'idempotency_conflict', 'Idempotency key used for a different import', 409);
      return prior.response;
    }
  }
  const operations = configDiff(await loadConfig(tx, { publicView: true }), args.config);
  if (operations.some(op => op.kind === 'secrets')) assert(args.can_delete_secrets, 'insufficient_scope', 'secrets:write is required to remove secrets', 403);
  // Use the existing mutation receipt for paid imports: this keeps the ordinary
  // write allowance and commits the original response with billing and settings.
  if (operations.length) return mutate(tx, { ...args, operations }, env, { requestHash, receiptKey, chargeId: receiptKey });
  const response = { changes: [], quote_microdollars: 0, cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars };
  // An empty import must also be final; replay must not remove definitions that
  // someone created later. Quotes never consume the caller's idempotency key.
  if (!args.dry_run) await tx.put(receiptKey, { request_hash: requestHash, response });
  return response;
}
/** Toggle only enabled, preserving settings edited before this transaction. */
export async function toggleJob(tx, args, env) {
  const requestHash = await digest(JSON.stringify({ name: args.name, enabled: args.enabled }));
  const receiptKey = `job-toggle:${args.key_id || 'session'}:${args.id}`;
  if (!args.dry_run) {
    const prior = await tx.get(receiptKey);
    if (prior) {
      assert(prior.request_hash === requestHash, 'idempotency_conflict', 'Idempotency key used for a different job toggle', 409);
      return prior.response;
    }
  }
  const job = await tx.get(`def:jobs:${args.name}`);
  assert(job, 'not_found', 'Job not found', 404);
  return mutate(tx, { ...args, operations: [{ kind: 'jobs', name: args.name, value: { ...job, enabled: args.enabled } }] }, env, {
    requestHash,
    receiptKey,
    chargeId: receiptKey
  });
}
function assignJobCreator(normalized, previous, name, keyId, adoptJob) {
  // The creator of this saved definition authorizes its unattended work. A caller
  // cannot forge/clear this readonly field; only an account-session adoption can.
  if (adoptJob === name) normalized.creator_key_id = null;
  else if (keyId) normalized.creator_key_id = keyId;
  else if (!previous) normalized.creator_key_id = null;
  else if (hasJobAuthority(previous)) normalized.creator_key_id = previous.creator_key_id;
  // An ordinary owner edit cannot silently adopt an unclassified legacy job.
}

async function stageDefinitionBatch(config, args, env, receipt) {
  const changes = [];
  for (const operation of args.operations) {
    const { kind, name, delete: deleting, value } = operation;
    assert(COLLECTIONS.includes(kind), 'invalid_kind', 'Unknown definition kind');
    validateName(name);
    if (deleting) {
      assert(Object.hasOwn(config[kind], name), 'not_found', `${kind}/${name} not found`, 404);
      delete config[kind][name];
    } else {
      const normalized = normalize(kind, value);
      if (kind === 'jobs') assignJobCreator(normalized, config.jobs[name], name, args.key_id, receipt.adoptJob);
      config[kind][name] = kind === 'secrets' ? await encryptSecret(env, args.account, name, normalized) : normalized;
    }
    changes.push({ kind, name, operation: deleting ? 'delete' : 'put' });
  }
  for (const kind of COLLECTIONS) {
    assert(Object.keys(config[kind]).length <= 100, 'definition_limit', `Maximum 100 ${kind}`);
  }
  return changes;
}

async function persistDefinitionBatch(tx, config, args) {
  for (const operation of args.operations) {
    const { kind, name } = operation;
    if (kind === 'jobs') await tx.put(`job-index:${name}`, { name, account: args.account, updated_at: Date.now() });
    if (operation.delete) await tx.delete(`def:${kind}:${name}`);
    else await tx.put(`def:${kind}:${name}`, config[kind][name]);
    // Only explicit job edits change scheduling state. Reservations load the
    // current action, and public reads derive its quote without rewriting jobs.
    if (kind === 'jobs') {
      await tx.put(`sync:${name}`, { name, account: args.account, version: crypto.randomUUID() });
      if (operation.delete) await stopJobBroker(tx, args.account, name);
      else await syncJobSchedule(tx, name, await tx.get(`dba-job:${name}`));
    }
  }
}

async function replayMutationReceipt(tx, receiptKey, requestHash, dryRun) {
  if (dryRun) return null;
  const prior = await tx.get(receiptKey);
  if (!prior) return null;
  assert(
    prior.request_hash === requestHash,
    'idempotency_conflict',
    'Idempotency key used for a different request',
    409
  );
  return prior.response;
}

async function armJobSyncAlarm(tx, changes) {
  if (!changes.some(change => change.kind === 'jobs')) return;
  const next = Date.now() + 1000;
  const alarm = await tx.getAlarm();
  // Non-job definitions have no scheduling outbox. Explicit job edits need a
  // wakeup, but must not postpone an earlier prepaid hold's expiry.
  if (alarm === null || alarm > next) await tx.setAlarm(next);
}

/** Validate, quote and atomically bill a definition batch; dry runs write nothing. */
export async function mutate(tx, args, env, receipt = {}) {
  assert(
    Array.isArray(args.operations) && args.operations.length > 0 && args.operations.length <= 400,
    'invalid_changes',
    'Expected 1–400 changes'
  );
  const requestHash = receipt.requestHash || (await digest(JSON.stringify(args.operations)));
  const receiptKey = receipt.receiptKey || `idempotency:${args.key_id || 'session'}:${args.id}`;
  const replayed = await replayMutationReceipt(tx, receiptKey, requestHash, args.dry_run);
  if (replayed) return replayed;
  const config = await loadConfig(tx);
  if (args.expected_config_hash) {
    const currentHash = await digest(JSON.stringify(await loadConfig(tx, { publicView: true, includeRunPrices: true })));
    assert(
      currentHash === args.expected_config_hash,
      'config_conflict',
      'Configuration changed while preparing the import; retry its quote',
      409
    );
  }
  const changes = await stageDefinitionBatch(config, args, env, receipt);
  validateConfig(config, await tx.get('profile'));
  const { balance_microdollars } = await funds(tx);
  const chargeId = receipt.chargeId || `change:${args.id}:${args.key_id || 'session'}`;
  const billing = await metered(tx, 'change', {
    id: chargeId,
    dry_run: args.dry_run,
    units: changes.length,
    prepare: () => keyBudget(tx, args.key_id)
  });
  if (args.dry_run) return { changes, ...billing, balance_microdollars };
  const quote = billing.amount;
  await persistDefinitionBatch(tx, config, args);
  const auditId = receipt.chargeId || args.id;
  await tx.put(`audit:${Date.now()}:${auditId}`, {
    id: auditId,
    changes,
    created_at: Date.now(),
    key_id: args.key_id || null,
    ...(args.via ? { via: args.via } : {})
  });
  const result = {
    changes,
    quote_microdollars: quote,
    cost_microdollars: quote,
    balance_microdollars: balance_microdollars - quote
  };
  await tx.put(receiptKey, { request_hash: requestHash, response: result });
  await armJobSyncAlarm(tx, changes);
  return result;
}

/** An account session explicitly takes over a delegated job's future billing and authority. */
export async function adoptJob(tx, args, env) {
  const job = await tx.get(`def:jobs:${args.name}`);
  assert(job, 'not_found', 'Job not found', 404);
  return mutate(tx, { ...args, operations: [{ kind: 'jobs', name: args.name, value: job }] }, env, {
    adoptJob: args.name, requestHash: await digest(JSON.stringify({ adopt: args.name })),
    receiptKey: `job-adopt:${args.name}:${args.id}`, chargeId: `job-adopt:${args.name}:${args.id}`
  });
}
