import { test, expect, login } from './helpers.js';
import { grossUp } from '../src/utils/cost-policy.js';

/** Exercise the production deposit UI while keeping sign-in and money local. */
async function cardAccount(page) {
  await login(page);
  await page.evaluate(async () => { (await import('/js/workspace.js')).state.deployment.local = false; });
  await page.getByRole('link', { name: 'Account', exact: true }).click();
  await expect(page.locator('#deposit-form')).toBeVisible();
}

test('reviews itemized card credit, fee and total before opening Stripe', async ({ page }) => {
  const checkouts = [];
  await page.route('**/api/payments/checkout', async route => {
    checkouts.push({ body: route.request().postDataJSON(), key: route.request().headers()['idempotency-key'] });
    await route.fulfill({ json: { url: 'https://checkout.stripe.com/c/pay/test' } });
  });
  await page.route('https://checkout.stripe.com/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Card payment</h1>' }));
  await cardAccount(page);
  await page.getByRole('button', { name: 'Review deposit' }).click();
  await expect(page.locator('#review-title')).toHaveText('Review card payment');
  await expect(page.locator('#review-price')).toContainText(`$${(grossUp(500) / 100).toFixed(2)}`);
  await expect(page.locator('#review-detail')).toHaveText(`Prepaid credit: $5.00\nCard payment cost (non-refundable): $${((grossUp(500) - 500) / 100).toFixed(2)}\nTotal charged to your card: $${(grossUp(500) / 100).toFixed(2)}\n\nYour cronly balance receives the full $5.00 credit after payment is confirmed.`);
  expect(checkouts).toEqual([]);
  await page.locator('#review-cancel').click();
  expect(checkouts).toEqual([]);
  await page.getByLabel('Credit / USD').fill('10');
  await page.getByRole('button', { name: 'Review deposit' }).click();
  await expect(page.locator('#review-detail')).toContainText('Prepaid credit: $10.00');
  await page.getByRole('button', { name: 'Continue to Stripe' }).click();
  await expect(page.getByRole('heading', { name: 'Card payment' })).toBeVisible();
  expect(checkouts).toHaveLength(1);
  expect(checkouts[0].body).toEqual({ credit_cents: 1000 });
  expect(checkouts[0].key).toBeTruthy();
});

test('keeps deposit cap errors in the account page before contacting Stripe', async ({ page }) => {
  const checkouts = [];
  await page.route('**/api/payments/checkout', async route => { checkouts.push(route.request().postDataJSON()); await route.abort(); });
  await cardAccount(page);
  await page.getByLabel('Credit / USD').fill('21');
  await page.getByRole('button', { name: 'Review deposit' }).click();
  await expect(page.locator('#notice')).toContainText('deposit_cap');
  await expect(page.locator('#review')).not.toBeVisible();
  await expect(page.getByRole('button', { name: 'Review deposit' })).toBeEnabled();
  expect(checkouts).toEqual([]);
});

test('ignores a late deposit quote after leaving the account page', async ({ page }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/payments/checkout?dry_run=1', async route => {
    await pending;
    await route.fulfill({ json: { credit_cents: 500, card_cost_cents: grossUp(500) - 500, total_cents: grossUp(500) } });
  });
  await cardAccount(page);
  const quote = page.waitForRequest('**/api/payments/checkout?dry_run=1');
  await page.getByRole('button', { name: 'Review deposit' }).click(); await quote;
  await expect(page.getByRole('button', { name: 'Review deposit' })).toBeDisabled();
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
  const response = page.waitForResponse('**/api/payments/checkout?dry_run=1'); release(); await response;
  await expect(page.locator('#review')).not.toBeVisible();
});
