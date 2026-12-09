import { test, expect, login, apply } from './helpers.js';
import { PRICES } from '../src/utils/pricing.js';

test('creates a balance-only key from Account and uses MCP without job access', async ({ page }) => {
  await login(page);
  const owner = await page.evaluate(() => sessionStorage.getItem('cronly-local-user'));
  const funded = await page.request.post('/api/dev/deposit', { headers: { Authorization: `LocalDev ${owner}` }, data: { amount_microdollars: 10000 } }); expect(funded.ok()).toBe(true);
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  await page.locator('#key-form').getByLabel('Name', { exact: true }).fill('Balance only');
  await page.getByRole('listbox', { name: 'Scopes', exact: true }).selectOption(['account:read']);
  await page.getByRole('button', { name: 'Review new key' }).click();
  await expect(page.locator('#review-detail')).toContainText('account:read'); await apply(page);
  const token = (await page.locator('#new-key-result pre').textContent()).trim();
  if (!token.startsWith('crk_')) throw new Error('Key was not created');
  const headers = { Authorization: `ApiKey ${token}` };
  const balance = await page.request.post('/mcp', { headers, data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'balance', arguments: {} } } });
  const result = (await balance.json()).result; expect(result.isError).toBe(false);
  expect(JSON.parse(result.content[0].text)).toMatchObject({ id: owner, account: owner });
  expect(balance.headers()['x-cost-microdollars']).toBe(String(PRICES.read));
  const forbidden = await page.request.get('/api/config', { headers }); expect(forbidden.status()).toBe(403);
  const quote = await page.request.get('/api/dba/summary?dry_run=1', { headers }); expect(quote.ok()).toBe(true);
  const preview = await quote.json(); expect(preview.cost_microdollars).toBe(0); expect(preview).not.toHaveProperty('balance_microdollars');
});
