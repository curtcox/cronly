/**
 * How croner reads a schedule. The same values as CRON_OPTIONS in src/services/cron.js, which fires
 * the runs this page previews; src/services/cron.test.js compares the two.
 */
export const CRON_OPTIONS = Object.freeze({ paused: true, sloppyRanges: true, fixedTimeRule: 'no-wildcard' });
