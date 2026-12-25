import { Cron } from 'croner';
import cronstrue from 'cronstrue';
import { assert } from '../utils/errors.js';
/**
 * How croner reads a schedule. `sloppyRanges` keeps `5/15` and `/15` valid, which jobs were saved with
 * before croner 11. `no-wildcard` runs a listed time such as `0,30 1 * * *` once, not twice, when the
 * clocks go back: each fire is a paid run. The browser preview uses the same values
 * (frontend/js/cron-options.js).
 */
export const CRON_OPTIONS = Object.freeze({ paused: true, sloppyRanges: true, fixedTimeRule: 'no-wildcard' });
/** Validate standard minute cron and IANA time zone without registering a timer. */
export function cron(expression, timezone = 'UTC') {
  assert(
    typeof expression === 'string' &&
      expression.length <= 256 &&
      typeof timezone === 'string' &&
      !/^[-+]/.test(timezone) &&
      expression.trim().split(/\s+/).length === 5,
    'invalid_cron',
    'Use a five-field cron expression (minimum interval one minute)'
  );
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return new Cron(expression, { ...CRON_OPTIONS, timezone });
  } catch {
    assert(false, 'invalid_cron', 'Invalid cron expression or time zone');
  }
}
/** Compute deterministic future fires with a bounded count. */
export function nextFires(expression, timezone = 'UTC', count = 5, from = new Date()) {
  return cron(expression, timezone)
    .nextRuns(count, from)
    .map(date => date.toISOString());
}
/** Describe cron deterministically, never using an LLM. */
export function explainCron(expression, timezone = 'UTC', from = new Date()) {
  cron(expression, timezone);
  return { cron: expression, timezone, explanation: cronstrue.toString(expression), next_fires: nextFires(expression, timezone, 5, from) };
}
