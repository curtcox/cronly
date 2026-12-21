#!/usr/bin/env node
// Warn (never fail) for every price whose margin exceeds the PRINCIPLES.md §4.2.2 ceiling.
// The floor is enforced by src/utils/pricing.test.js; this is the "CI SHOULD warn" half of
// §4.2.3. In GitHub Actions each warning is an annotation; elsewhere a plain line.
import { fileURLToPath } from 'node:url';
import { OPERATIONS } from '../src/utils/operation-registry.js';
import { MARGIN_CEILING, ceilingPrice, floorPrice, margin, price } from '../src/utils/pricing.js';

/**
 * Operations whose published margin exceeds the 50% §4.2.2 ceiling, highest margin first.
 */
export function aboveCeiling() {
  const ops = /** @type {Array<import('../src/utils/operation-registry.js').OperationName>} */ (
    Object.keys(OPERATIONS)
  );
  return ops
    .map(op => ({
      op,
      price: price(op),
      floor: floorPrice(op),
      ceiling: ceilingPrice(op),
      margin: margin(op)
    }))
    .filter(row => row.margin > MARGIN_CEILING)
    .sort((a, b) => b.margin - a.margin);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const rows = aboveCeiling();
  const prefix = process.env.GITHUB_ACTIONS
    ? '::warning file=src/utils/pricing.js,title=Price above the 50% margin ceiling::'
    : 'warning: ';
  for (const r of rows) {
    console.log(
      `${prefix}${r.op} is ${r.price} µ$ with a ${(r.margin * 100).toFixed(1)}% margin ` +
        `(band ${r.floor}–${r.ceiling} µ$); lower it toward the floor or list its reason (PRINCIPLES.md §4.2.2)`
    );
  }
  console.log(
    `${rows.length} of ${Object.keys(OPERATIONS).length} prices above the ${MARGIN_CEILING * 100}% margin ceiling.`
  );
}
