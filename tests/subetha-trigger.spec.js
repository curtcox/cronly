import { test, expect, login, apply } from './helpers.js';
import { PRICES } from '../src/utils/pricing.js';

test('reviews a Subetha trigger and shows its setup only after the paid apply', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await login(page);
  const owner = await page.evaluate(() => sessionStorage.getItem('cronly-local-user'));
  const headers = { Authorization: `LocalDev ${owner}` };
  expect((await page.request.post('/api/dev/deposit', { headers, data: { amount_microdollars: 10000 } })).ok()).toBe(true);
  expect((await page.request.put('/api/actions/ping', { headers, data: { url: 'https://example.com' } })).ok()).toBe(true);
  expect((await page.request.put('/api/jobs/relay', { headers, data: { action: 'ping', cron: null } })).ok()).toBe(true);
  await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="relay"]').click();
  await page.getByLabel('Trigger source').selectOption('subetha');
  await page.getByRole('button', { name: 'Review new trigger' }).click();
  await expect(page.locator('#review-detail')).toContainText('subetha');
  await expect(page.locator('#review-price')).toContainText(`${PRICES.change} µ$`);
  const before = await (await page.request.get('/api/jobs/relay/triggers', { headers })).json(); expect(before.items).toHaveLength(0);
  await apply(page); await expect(page.locator('#review-title')).toContainText('Trigger setup');
  await expect(page.locator('#review-detail')).toContainText('ses_cronly_');
  await expect(page.locator('#review-detail')).toContainText('"endpoint_format": "cronly"');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('#triggers')).toContainText('subetha'); await expect(page.locator('#triggers')).not.toContainText('ses_cronly_');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
