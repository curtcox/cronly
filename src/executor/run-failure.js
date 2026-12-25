import { ApiError } from '../utils/errors.js';

/**
 * What a run that threw may say about why (PRINCIPLES.md §8.3.4): cronly's own errors are public
 * and typed; anything else could carry customer data, so it is only classified.
 */
export function runFailure(error) {
  if (error instanceof ApiError) return { error: error.message, error_code: error.code };
  if (['AbortError', 'TimeoutError'].includes(error?.name)) {
    return { error: 'The action did not finish before its timeout', error_code: 'timeout' };
  }
  return { error: 'Action failed or exceeded its limits', error_code: 'action_failed' };
}
