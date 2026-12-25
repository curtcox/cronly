import { isDbaKeyId } from '../services/dba-account-policy.js';
import { quoteView } from '../auth/dba-online.js';
import { visibleJobs } from '../services/job-patterns.js';
import { authenticate } from '../auth/middleware.js';
import { assert } from '../utils/errors.js';
import { operationRule } from '../utils/operation-registry.js';
import { meterQuote } from '../utils/pricing.js';
import { doRpc } from '../rpc/rpc-client.js';

/** Quote an operation, applying the caller's job visibility when pricing saved work. */
export async function quote(_route, request, env) {
  const params = new URL(request.url).searchParams;
  const op = params.get('op') ?? '';
  const rule = operationRule(op);
  assert(rule?.quote, 'invalid_operation', 'Unknown operation');
  let action = {};
  let dba = false;
  let unattended = false;
  const job = params.get('job');
  if (rule.quote === 'read' && params.get('resource') === 'runs') {
    const caller = await authenticate(request, env);
    const view = quoteView(caller, ['read'], { job, prefix: params.get('prefix') || undefined });
    action.job_count = job ? 1 : visibleJobs((await doRpc(env, 'ACCOUNTS', caller.account, 'read-plan')).names, view).length;
  }
  if (job && rule.quote === 'job') {
    const caller = await authenticate(request, env);
    quoteView(caller, ['read', 'run'], { job });
    const config = await doRpc(env, 'ACCOUNTS', caller.account, 'config');
    assert(Object.hasOwn(config.jobs, job), 'not_found', 'Job not found', 404);
    const savedJob = config.jobs[job];
    action = config.actions[savedJob.action];
    // A foreground DBA run verifies in the Worker. Unattended runs check the saved creator in JobDO.
    const foreground = rule.foregroundDba && !!caller.dba;
    dba = foreground ? caller.dba.verifications || true : isDbaKeyId(caller.key_id || savedJob.creator_key_id);
    unattended = !foreground;
  }
  return meterQuote(/** @type {import('../utils/operation-registry.js').OperationName} */ (op), {
    action,
    dba,
    unattended
  });
}
