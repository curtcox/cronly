import { accountOperations } from './account-operations.js';
import { DBA_LINK_OPERATIONS } from './dba-link-do.js';
import { DBA_REVOCATION_OPERATIONS } from './dba-revocations-do.js';
import { jobOperations } from './job-operations.js';
import { SAFETY_OPERATIONS } from './safety-do.js';
import { operationHandler } from '../utils/do-operation.js';
import { assert } from '../utils/errors.js';
import { rpc } from '../utils/rpc.js';

const bindings = Object.freeze({
  ACCOUNTS: () => accountOperations(),
  DBA_LINKS: () => DBA_LINK_OPERATIONS,
  DBA_REVOCATIONS: () => DBA_REVOCATION_OPERATIONS,
  JOBS: () => jobOperations(),
  SAFETY: () => SAFETY_OPERATIONS
});

/** Return the same operations the binding's server dispatches. */
export function operationsForBinding(binding) {
  return typeof binding === 'string' && Object.hasOwn(bindings, binding) ? bindings[binding]() : undefined;
}

/** Check the binding and operation before sending an internal JSON RPC. */
export async function doRpc(env, binding, id, op, args) {
  const operations = operationsForBinding(binding);
  assert(operations, 'unknown_binding', 'Unknown Durable Object RPC binding', 500);
  operationHandler(operations, op);
  return rpc(env[binding], id, op, args);
}
