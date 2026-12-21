import { expect, it } from 'vitest';
import { OPERATIONS } from '../src/utils/operation-registry.js';
import { MARGIN_CEILING, ceilingPrice, floorPrice, margin, marginAt } from '../src/utils/pricing.js';
import { aboveCeiling } from './check-price-ceiling.mjs';

it('measures margin after payment losses, tally share, and worst-case cost', () => {
  // Change at 100 µ$ against 43 (42 absorbed worst case + 1 tally) was ~53.3% (above 50% ceiling).
  expect(marginAt('change', 100)).toBeCloseTo(0.533, 3);
  for (const op of Object.keys(OPERATIONS)) {
    expect(margin(op), op).toBeLessThanOrEqual(1);
    expect(ceilingPrice(op), op).toBeGreaterThanOrEqual(floorPrice(op));
  }
});

it('lists exactly the prices above the 50% ceiling, highest margin first', () => {
  const rows = aboveCeiling();
  expect(rows.every(r => r.margin > MARGIN_CEILING)).toBe(true);
  expect(rows.map(r => r.margin)).toEqual([...rows.map(r => r.margin)].sort((a, b) => b - a));
  const listed = new Set(rows.map(r => r.op));
  for (const op of Object.keys(OPERATIONS)) {
    if (!listed.has(op)) expect(margin(op), op).toBeLessThanOrEqual(MARGIN_CEILING);
  }
});

it('only allows documented §4.2.2 owner exceptions above the 50% ceiling', () => {
  // Owner decision 2026-12-14 (AGENTS.md §4.2.2): prose stays at a flat 500 µ$ fee.
  expect(aboveCeiling().map(r => r.op)).toEqual(['prose']);
});
