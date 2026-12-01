import { test, expect, login, apply } from './helpers.js';

test('explains legacy authority and requires a separate quoted account adoption', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await login(page);
  const job = { action: 'ping', enabled: true, cron: null, timezone: 'UTC', budget: {} };
  await page.route('**/api/config', route => route.fulfill({ json: { config: { actions: { ping: { type: 'http' } }, jobs: { old: job }, variables: {}, secrets: {} } } }));
  await page.route('**/api/jobs/old/triggers', route => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/jobs/old/dba', route => route.fulfill({ json: { status: 'off' } }));
  const writes = [];
  await page.route('**/api/jobs/old/adopt**', async route => {
    const request = route.request(); const dry = new URL(request.url()).searchParams.has('dry_run');
    writes.push({ dry, method: request.method(), id: request.headers()['idempotency-key'] });
    if (!dry) job.creator_key_id = null;
    await route.fulfill({ json: { quote_microdollars: 100, cost_microdollars: dry ? 0 : 100 } });
  });
  await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="old"]').click();
  await expect(page.locator('#content')).toContainText('no recorded authorizing credential');
  await page.getByRole('button', { name: 'Review account adoption' }).click();
  expect(writes).toHaveLength(1); expect(writes[0].dry).toBe(true);
  await expect(page.locator('#review-price')).toContainText('100 µ$'); await apply(page);
  expect(writes).toHaveLength(2); expect(writes[1]).toMatchObject({ dry: false, method: 'POST' }); expect(writes[1].id).toBeTruthy();
  await page.locator('[data-edit="old"]').click();
  await expect(page.getByRole('button', { name: 'Review account adoption' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
