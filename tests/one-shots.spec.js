import { test, expect, login, apply } from './helpers.js';
import { PRICES } from '../src/utils/pricing.js';

async function setup(page, name) {
  await login(page);
  const user = await page.evaluate(() => sessionStorage.getItem('cronly-local-user'));
  const headers = { Authorization: `LocalDev ${user}` };
  expect((await page.request.post('/api/dev/deposit', { headers, data: { amount_microdollars: 1000000 } })).ok()).toBe(true);
  expect((await page.request.put('/api/actions/ping', { headers, data: { url: 'https://example.com' } })).ok()).toBe(true);
  expect((await page.request.put(`/api/jobs/${name}`, { headers, data: { action: 'ping', cron: null } })).ok()).toBe(true);
  return headers;
}

test('one-shot UI reviews both prices and cancellation before applying', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const headers = await setup(page, 'once-ui');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.locator('#one-shot-form'); await expect(form).toBeVisible();
  const at = new Date(Date.now() + 600000);
  // The browser drops seconds that are zero, and Playwright then calls the value malformed.
  at.setSeconds(at.getSeconds() || 1);
  const local = new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  await form.locator('[name=at]').fill(local);
  await form.locator('[name=input]').fill('{}');
  await form.getByRole('button', { name: 'Review one-shot', exact: true }).click();
  await expect(page.locator('#review-price')).toContainText(`${PRICES.oneShot} µ$`);
  await expect(page.locator('#review-detail')).toContainText('execution_limit_microdollars');
  expect((await (await page.request.get('/api/jobs/once-ui/once', { headers })).json()).items).toEqual([]);
  await apply(page);
  await expect(page.locator('#one-shots')).toContainText('scheduled');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Review cancellation', exact: true }).click();
  await expect(page.locator('#review-price')).toContainText(`${PRICES.oneShot} µ$`); await apply(page);
  await expect(page.locator('#one-shots')).toContainText('cancelled');
});

test('a real local Worker alarm dispatches one queued attempt and cancellation prevents another', async ({ page }) => {
  const headers = await setup(page, 'once-alarm');
  const at = new Date(Date.now() + 8000).toISOString();
  expect((await page.request.put('/api/jobs/once-cancel', { headers, data: { action: 'ping', cron: null } })).ok()).toBe(true);
  const cancelPath = '/api/jobs/once-cancel/once';
  const cancelQuote = await (await page.request.post(`${cancelPath}?dry_run=1`, { headers, data: { at } })).json();
  const cancelled = await (await page.request.post(cancelPath, { headers: { ...headers, 'Idempotency-Key': 'cancel-me' }, data: { at, definition_hash: cancelQuote.definition_hash, execution_limit_microdollars: cancelQuote.execution_quote_microdollars } })).json();
  expect((await page.request.delete(`${cancelPath}/${cancelled.once.id}`, { headers })).ok()).toBe(true);
  const path = '/api/jobs/once-alarm/once';
  const quote = await (await page.request.post(`${path}?dry_run=1`, { headers, data: { at } })).json();
  const response = await page.request.post(path, { headers: { ...headers, 'Idempotency-Key': 'alarm' }, data: { at, definition_hash: quote.definition_hash, execution_limit_microdollars: quote.execution_quote_microdollars } });
  expect(response.ok()).toBe(true); const { once } = await response.json();
  await expect.poll(async () => (await (await page.request.get(`${path}/${once.id}`, { headers })).json()).once.state, { timeout: 20000, intervals: [1000] }).toBe('dispatched');
  const meta = (await (await page.request.get(`${path}/${once.id}`, { headers })).json()).once;
  await expect.poll(async () => (await (await page.request.get(`/api/runs/${encodeURIComponent(meta.run_id)}`, { headers })).json()).result.status, { timeout: 20000, intervals: [1000] }).toMatch(/^(success|failure|expired)$/);
  const run = (await (await page.request.get(`/api/runs/${encodeURIComponent(meta.run_id)}`, { headers })).json()).result;
  expect(run.created_at).toBeGreaterThanOrEqual(Date.parse(at));
  expect((await (await page.request.get('/api/runs?job=once-alarm', { headers })).json()).items).toHaveLength(1);
  expect((await (await page.request.get('/api/runs?job=once-cancel', { headers })).json()).items).toHaveLength(0);
  expect((await (await page.request.get(`${cancelPath}/${cancelled.once.id}`, { headers })).json()).once.state).toBe('cancelled');
});
