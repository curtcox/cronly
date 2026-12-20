import { assert } from './errors.js';

/** Resolve only own, explicitly declared JSON RPC operations. */
export function operationHandler(operations, name, message = 'Unknown internal operation', status = 404) {
  assert(typeof name === 'string' && Object.hasOwn(operations, name), 'unknown_operation', message, status);
  return operations[name];
}

/** Compose and freeze groups on first use, after cross-object modules have loaded. */
export function lazyOperationMap(compose) {
  let operations;
  return () => operations ??= Object.freeze(compose());
}
