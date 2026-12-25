import { expect, it } from 'vitest';
import { CRON_OPTIONS as BROWSER_OPTIONS } from '../../frontend/js/cron-options.js';
import { CRON_OPTIONS, nextFires } from './cron.js';
import { countFires } from './reporting.js';

// These pin when paid runs fire, so an upgrade of croner cannot move them unnoticed.
const NY = 'America/New_York';
const fires = (expression, zone, from, count) => nextFires(expression, zone, count, new Date(from)).map(time => time.slice(0, 16));
const during = (expression, zone, from, to) => fires(expression, zone, from, 320).filter(time => time < to);

it('previews in the browser with the options that fire the run', () => {
  expect(BROWSER_OPTIONS).toEqual(CRON_OPTIONS);
});

it('keeps accepting steps without a range, which saved jobs may use', () => {
  expect(fires('5/15 * * * *', 'UTC', '2026-06-10T00:00Z', 5)).toEqual([
    '2026-06-10T00:05', '2026-06-10T00:20', '2026-06-10T00:35', '2026-06-10T00:50', '2026-06-10T01:05'
  ]);
  expect(fires('/15 * * * *', 'UTC', '2026-06-10T00:00Z', 2)).toEqual(['2026-06-10T00:15', '2026-06-10T00:30']);
});

it('fires on the last weekday or day of the month only', () => {
  expect(fires('0 0 * * 5L', 'UTC', '2026-06-01T00:00Z', 2)).toEqual(['2026-06-26T00:00', '2026-07-31T00:00']);
  expect(fires('0 0 L * *', 'UTC', '2026-06-01T00:00Z', 2)).toEqual(['2026-06-30T00:00', '2026-07-31T00:00']);
});

it('does not skip the 2nd when the month before has no 31st', () => {
  expect(fires('0 12 2,31 * *', 'UTC', '2027-02-20T00:00Z', 2)).toEqual(['2027-03-02T12:00', '2027-03-31T12:00']);
});

it('runs a fixed time once, and an interval in both hours, when the clocks go back', () => {
  const day = expression => during(expression, NY, '2026-11-01T03:59Z', '2026-11-02T05:00');
  expect(day('30 1 * * *')).toEqual(['2026-11-01T05:30']);
  expect(day('0,30 1 * * *')).toEqual(['2026-11-01T05:00', '2026-11-01T05:30']);
  expect(day('0 1-3 * * *')).toEqual(['2026-11-01T05:00', '2026-11-01T07:00', '2026-11-01T08:00']);
  expect(day('0 * * * *')).toHaveLength(25);
});

it('runs a time the clocks skip right after the gap, and an interval not at all', () => {
  const day = expression => during(expression, NY, '2026-03-08T04:59Z', '2026-03-09T04:00');
  expect(day('30 2 * * *')).toEqual(['2026-03-08T07:00']);
  expect(day('15 2,14 * * *')).toEqual(['2026-03-08T07:00', '2026-03-08T18:15']);
  expect(day('0 * * * *')).toHaveLength(23);
});

it('forecasts exactly the runs that will fire, across clock changes', () => {
  // Each zone around its own changes: forward, back, by half an hour, at midnight, and never.
  const windows = [
    [NY, '2026-03-07T00:00Z'], [NY, '2026-10-31T00:00Z'], ['Europe/Paris', '2026-03-28T00:00Z'], ['Europe/Paris', '2026-10-24T00:00Z'],
    ['Australia/Lord_Howe', '2026-04-03T00:00Z'], ['Australia/Lord_Howe', '2026-10-02T00:00Z'],
    ['America/Santiago', '2026-04-04T00:00Z'], ['America/Santiago', '2026-09-05T00:00Z'],
    ['Asia/Kolkata', '2026-10-31T00:00Z'], ['UTC', '2027-02-27T00:00Z']
  ];
  const expressions = [
    '5/15 * * * *', '/20 3 * * *', '0,30 1 * * *', '30 2 * * *', '0 */2 * * *', '0 1-3 * * *',
    '0 9 1 * 1', '0 9 */9 * 1-5', '15 2,14 2,31 * *', '0 0 * * 7', '0 12 1/10 * *'
  ];
  for (const [zone, start] of windows) {
    const from = Date.parse(start);
    const to = from + 3 * 86400000;
    for (const expression of expressions) {
      const actual = during(expression, zone, from - 1, new Date(to).toISOString().slice(0, 16)).length;
      expect(countFires(expression, zone, from, to), `${expression} ${zone} ${start}`).toBe(actual);
    }
  }
});
