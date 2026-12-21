import { beginJobAccess, finishJobAccess, renewJobAccess, rotateJobAccess, retireJobAccess } from '../executor/job-coordinator.js';
import { assert, readJson } from '../utils/errors.js';
import { validateName } from '../services/definitions.js';
import { doRpc } from '../rpc/rpc-client.js';

/** Public broker routes select fixed RPC inputs; private keys, tokens and payloads stay private. */
export async function jobAccess(route, request, env, auth) {
  if (route.handler === 'job-access-keys') {
    return doRpc(env, 'ACCOUNTS', auth.account, 'job-dba-key-plan', {
      cursor: new URL(request.url).searchParams.get('cursor')
    });
  }
  const name = validateName(route.params.name);
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  if (route.handler === 'job-access-status') return doRpc(env, 'ACCOUNTS', auth.account, 'job-dba-status', { name });
  if (route.handler === 'job-access-remove') return retireJobAccess(env, auth.account, name, { dry_run });
  const id = request.headers.get('Idempotency-Key') || (dry_run ? 'preview' : null);
  assert(id, 'invalid_idempotency_key', 'Send an Idempotency-Key header for paid job access');
  const options = { id, dry_run };
  const caller = { key_id: auth.key_id, ...(auth.dba ? { dba: auth.dba.verifications || true } : {}) };
  if (route.handler === 'job-access-start') {
    const body = await readJson(request, 8192);
    return beginJobAccess(env, auth.account, name, { ...options, access: body.access }, caller);
  }
  if (route.handler === 'job-access-finish') return finishJobAccess(env, auth.account, name, options, caller);
  if (route.handler === 'job-access-renew') return renewJobAccess(env, auth.account, name, options, caller);
  if (route.handler === 'job-access-rotate') return rotateJobAccess(env, auth.account, name, options, caller);
  assert(false, 'not_found', 'Unknown job access operation', 404);
}
