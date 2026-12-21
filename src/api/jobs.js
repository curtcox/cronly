import { doRpc } from '../rpc/rpc-client.js';
import { assert, readJson } from '../utils/errors.js';
import { validateName } from '../services/definitions.js';
import { validateRunInput } from '../services/run-input.js';
import { explainCron } from '../services/cron.js';

/** Describe a cron expression without invoking a provider or billing the caller. */
export async function cronExplain(_route, request) {
  const body = await readJson(request);
  return { ...explainCron(body.cron, body.timezone), cost_microdollars: 0 };
}

// A devicebasedauth.org caller's first attempt also pays for verifying its credential (pricing.js).
// The verifications a DBA request paid for: 1, or more after answering timed challenges.
const dbaRun = auth => auth.dba ? { dba: auth.dba.verifications || true } : {};
/** On-demand runs use the same JobDO reservation path as scheduled runs. */
export async function runJob(route, request, env, auth) {
  const name = route.params.name; const config = await doRpc(env, 'ACCOUNTS', auth.account, 'config');
  assert(Object.hasOwn(config.jobs, name), 'not_found', 'Job not found', 404);
  const body = await readJson(request, 8192);
  const input = validateRunInput(body.input === undefined ? {} : body.input);
  if (new URL(request.url).searchParams.get('dry_run') === '1') return doRpc(env, 'ACCOUNTS', auth.account, 'prepare-run', { id: 'preview', name, dry_run: true, input, key_id: auth.key_id, trigger: 'manual', ...dbaRun(auth) });
  const id = `${auth.account}:${name}:manual:${auth.key_id || 'session'}:${request.headers.get('Idempotency-Key') || crypto.randomUUID()}`;
  return doRpc(env, 'JOBS', `${auth.account}:${name}`, 'start', { id, trigger: 'manual', scheduled_at: new Date().toISOString(), input, key_id: auth.key_id, ...dbaRun(auth) });
}

/** Pause/resume are ordinary quoted and billed definition changes. */
export async function toggleJob(route, request, env, auth) {
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  const result = await doRpc(env, 'ACCOUNTS', auth.account, 'toggle-job', {
    account: auth.account, key_id: auth.key_id, via: auth.via, id: request.headers.get('Idempotency-Key') || crypto.randomUUID(),
    name: route.params.name, enabled: route.handler === 'resume-job', dry_run
  });
  if (!dry_run) {
    try { await doRpc(env, 'ACCOUNTS', auth.account, 'sync-jobs'); } catch { /* Durable outbox retries. */ }
  }
  return result;
}

/** Test a saved action without requiring a customer-created job or a definition change. */
export async function testAction(route, request, env, auth) {
  const config = await doRpc(env, 'ACCOUNTS', auth.account, 'config');
  assert(Object.hasOwn(config.actions, route.params.name), 'not_found', 'Action not found', 404);
  const name = `_test:${route.params.name}`; const body = await readJson(request, 8192);
  const input = validateRunInput(body.input === undefined ? {} : body.input);
  if (new URL(request.url).searchParams.get('dry_run') === '1') return doRpc(env, 'ACCOUNTS', auth.account, 'prepare-run', { id: 'preview', name, test_action: route.params.name, dry_run: true, input, key_id: auth.key_id, trigger: 'manual', ...dbaRun(auth) });
  return doRpc(env, 'JOBS', `${auth.account}:${name}`, 'test-action', {
    account: auth.account,
    test_action: route.params.name,
    id: `${auth.account}:${name}:${auth.key_id || 'session'}:${request.headers.get('Idempotency-Key') || crypto.randomUUID()}`,
    input,
    trigger: 'manual',
    scheduled_at: new Date().toISOString(),
    key_id: auth.key_id,
    ...dbaRun(auth)
  });
}

/** Explicit account-session takeover; device sessions cannot create authority that outlives them. */
export async function adoptJob(route, request, env, auth) {
  const name = validateName(route.params.name);
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  const result = await doRpc(env, 'ACCOUNTS', auth.account, 'adopt-job', { account: auth.account, name, id: request.headers.get('Idempotency-Key') || crypto.randomUUID(), dry_run });
  if (!dry_run) { try { await doRpc(env, 'ACCOUNTS', auth.account, 'sync-jobs'); } catch { /* Durable outbox retries. */ } }
  return result;
}
