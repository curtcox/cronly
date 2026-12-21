import { assert } from './errors.js';

/** Validate all money at the boundary; never use floating balances. */
export function money(value) {
  assert(Number.isSafeInteger(value) && value >= 0, 'invalid_money', 'Expected nonnegative integer micro-dollars');
  return value;
}
