import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import worker from '../src/index.js';
import { OPERATIONS } from '../src/utils/operation-registry.js';
import { priceList } from '../src/utils/price-list.js';
import { MARGIN_CEILING, ceilingPrice, floorPrice, margin, marginAt, price } from '../src/utils/pricing.js';

it('matches the checked-in pricing/prices.json (npm run prices:generate)', () => {
  const actual = readFileSync(new URL('../pricing/prices.json', import.meta.url), 'utf8');
  expect(actual).toBe(`${JSON.stringify(priceList(), null, 2)}\n`);
});

it('generates a floor-to-50%-ceiling band for every registered operation', () => {
  const { skus } = priceList();
  const ops = Object.keys(OPERATIONS).sort();
  expect(Object.keys(skus).sort()).toEqual(ops);
  for (const op of ops) {
    const sku = skus[op];
    expect(sku.floor_microdollars, op).toBe(floorPrice(op));
    expect(sku.ceiling_microdollars, op).toBe(ceilingPrice(op));
    expect(sku.ceiling_microdollars, op).toBeGreaterThanOrEqual(sku.floor_microdollars);
    expect(sku.price_microdollars, op).toBe(price(op));
    expect(sku.price_microdollars, op).toBeGreaterThanOrEqual(sku.floor_microdollars);
    expect(marginAt(op, ceilingPrice(op)), op).toBeLessThanOrEqual(MARGIN_CEILING);
    expect(marginAt(op, ceilingPrice(op) + 1), op).toBeGreaterThan(MARGIN_CEILING);
    expect(sku.margin, op).toBeCloseTo(margin(op), 3);
    expect(sku.status, op).toBe('in effect');
  }
});

it('serves GET /api/prices labeled with operator and platform (§4.1.6)', async () => {
  const defaultResponse = await worker.fetch(new Request('https://cronly.org/api/prices'), { ENVIRONMENT: 'local' });
  expect(defaultResponse.status).toBe(200);
  const body = await defaultResponse.json();
  expect(body).toMatchObject({
    operator: 'cronly.org',
    platform: 'cloudflare-workers',
    version: 1,
    currency: 'USD',
    unit: 'microdollars'
  });
  expect(body.skus.run).toMatchObject({ price_microdollars: price('run'), status: 'in effect' });

  const customResponse = await worker.fetch(new Request('https://cronly.org/api/prices'), {
    ENVIRONMENT: 'local',
    PRICES_OPERATOR: 'example.org',
    PRICES_PLATFORM: 'self-hosted'
  });
  expect(await customResponse.json()).toMatchObject({
    operator: 'example.org',
    platform: 'self-hosted'
  });
});
