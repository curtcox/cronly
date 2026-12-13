import { test, expect, login } from './helpers.js';

test('reviews first-link billing and sends the selected 96-hour approval window', async ({ page }) => {
  await login(page);
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  await expect(page.getByLabel('Link approval window')).toHaveValue('900');
  await page.getByLabel('Link approval window').selectOption('345600');
  const starts = [];
  await page.route('**/api/dba/link/start*', route => {
    starts.push({ quote: route.request().url().includes('dry_run=1'), body: route.request().postDataJSON() });
    return route.fulfill({ json: starts.at(-1).quote ? { quote_microdollars: 100, cost_microdollars: 0 }
      : { url: 'https://dba.example.test/oauth/authorize', cost_microdollars: 0, charge_on_completion: true } });
  });
  await page.route('https://dba.example.test/oauth/authorize', route => route.fulfill({ body: 'DBA approval would be shown here.' }));
  await page.getByRole('button', { name: 'Link devicebasedauth.org', exact: true }).click();
  await expect(page.locator('#review-price')).toContainText('100 µ$');
  await expect(page.locator('#review-detail')).toContainText('before activation');
  await expect(page.locator('#review-detail')).toContainText('failed or abandoned first link is free');
  expect(starts).toEqual([{ quote: true, body: { approval_timeout_seconds: 345600 } }]);
  await page.getByRole('button', { name: 'Continue to devicebasedauth.org', exact: true }).click();
  await expect(page).toHaveURL('https://dba.example.test/oauth/authorize');
  expect(starts).toEqual([{ quote: true, body: { approval_timeout_seconds: 345600 } }, { quote: false, body: { approval_timeout_seconds: 345600 } }]);
});
