import { assert } from '../utils/errors.js';
import { rpc } from '../utils/rpc.js';
import { RPC_OPERATION_NAMES } from './operation-names.js';

const operations = new Map(Object.entries(RPC_OPERATION_NAMES)
  .map(([binding, names]) => [binding, new Set(names)]));

/** Check the generated wire contract before sending an internal JSON RPC. */
export async function doRpc(env, binding, id, op, args) {
  const names = operations.get(binding);
  assert(names, 'unknown_binding', 'Unknown Durable Object RPC binding', 500);
  assert(names.has(op), 'unknown_operation', 'Unknown internal operation', 404);
  return rpc(env[binding], id, op, args);
}
