import { assert } from '../utils/errors.js';
import { rpc } from './rpc.js';
import { RPC_OPERATION_NAMES } from './operation-names.js';

const operations = new Map(Object.entries(RPC_OPERATION_NAMES)
  .map(([binding, names]) => [binding, new Set(names)]));

/**
 * Check the generated wire contract before sending an internal JSON RPC.
 * @template {import('./operation-names.js').RpcBinding} B
 * @param {Record<string, any>} env
 * @param {B} binding
 * @param {string} id
 * @param {import('./operation-names.js').RpcOperation<B>} op
 * @param {Record<string, any>} [args]
 * @returns {Promise<any>}
 */
export async function doRpc(env, binding, id, op, args) {
  const names = operations.get(binding);
  assert(names, 'unknown_binding', 'Unknown Durable Object RPC binding', 500);
  assert(names.has(op), 'unknown_operation', 'Unknown internal operation', 404);
  return rpc(env[String(binding)], id, op, args);
}
