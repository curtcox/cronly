import { test, expect, login, apply } from './helpers.js';

test('sends production users to tally to add money and keeps development credit local', async ({ page }) => {
  await login(page);
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  // Local mode: development credit goes through the (fake) local tally and shows as allowance.
  await page.getByRole('button', { name: 'Review deposit' }).click(); await apply(page);
  await expect(page.locator('#account-strip')).toContainText('Balance $5.00');
  await expect(page.locator('#content')).toContainText('cronly allowance: $5.00');
  // A production deployment has no deposit form: money is added in tally.
  await page.evaluate(async () => { const { state, render } = await import('/js/workspace.js'); state.deployment.local = false; await render(); });
  await expect(page.locator('#deposit-form')).toHaveCount(0);
  const tally = page.getByRole('link', { name: 'Add money in tally' });
  await expect(tally).toHaveAttribute('href', /\?service=cronly$/);
  await expect(page.getByRole('link', { name: 'tally statement' })).toHaveAttribute('href', /\?service=cronly$/);
});
