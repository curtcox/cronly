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

test('waits for ledger fulfillment after Stripe and refreshes balance and transactions', async ({ page }) => {
  await login(page);
  const user = await page.evaluate(() => sessionStorage.getItem('cronly-local-user'));
  let checks = 0;
  await page.route('**/api/payments/checkout/cs_test_paid', async route => {
    checks++;
    if (checks === 1) return route.fulfill({ json: { credited: false, credit_microdollars: 0 } });
    await page.request.post('/api/dev/deposit', { headers: { Authorization: `LocalDev ${user}` }, data: { amount_microdollars: 5000000 } });
    await route.fulfill({ json: { credited: true, credit_microdollars: 5000000 } });
  });
  await page.goto('/app.html?checkout_session=cs_test_paid#account');
  await expect(page.getByRole('status')).toContainText('Waiting for payment confirmation');
  await expect(page.getByRole('status')).toContainText('$5.00 credit confirmed');
  await expect(page.locator('#account-strip')).toContainText('Balance $5.00');
  await expect(page.locator('#transaction-history')).toContainText('deposit');
  await expect(page.locator('#transaction-history')).toContainText('$5.00');
  await expect(page).toHaveURL(/\/app\.html#account$/);
  expect(checks).toBe(2);
});

test('a return URL cannot grant credit and a failed status check can be retried', async ({ page }) => {
  await login(page);
  let checks = 0;
  await page.route('**/api/payments/checkout/cs_test_unconfirmed', async route => {
    checks++;
    if (checks === 1) return route.fulfill({ status: 503, json: { error: 'Unavailable', code: 'unavailable' } });
    await route.fulfill({ json: { credited: false, credit_microdollars: 0 } });
  });
  await page.goto('/app.html?checkout_session=cs_test_unconfirmed#account');
  await expect(page.getByRole('status')).toContainText('Unable to check payment confirmation');
  await expect(page.locator('#account-strip')).toContainText('Balance $0.00');
  await page.getByRole('button', { name: 'Check payment status' }).click();
  await expect(page.getByRole('status')).toContainText('Waiting for payment confirmation');
  await expect(page.getByRole('status')).toContainText('Payment is not confirmed yet', { timeout: 25000 });
  await expect(page.getByRole('status')).not.toContainText('credit confirmed');
  await expect(page.getByRole('button', { name: 'Check payment status' })).toBeVisible();
  expect(checks).toBe(11);
  await expect(page.locator('#account-strip')).toContainText('Balance $0.00');
});

test('stops pending payment checks after leaving the account page', async ({ page }) => {
  await login(page);
  let release; let checks = 0;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/payments/checkout/cs_test_pending', async route => {
    checks++; await pending;
    await route.fulfill({ json: { credited: true, credit_microdollars: 5000000 } });
  });
  await page.goto('/app.html?checkout_session=cs_test_pending#account');
  await expect(page.getByRole('status')).toContainText('Waiting for payment confirmation');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  const response = page.waitForResponse('**/api/payments/checkout/cs_test_pending'); release(); await response;
  await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
  await expect(page.locator('#account-strip')).toContainText('Balance $0.00');
  expect(new URL(page.url()).searchParams.get('checkout_session')).toBe('cs_test_pending');
  expect(checks).toBe(1);
});

test('retains confirmed credit if refreshing the workspace fails', async ({ page }) => {
  await login(page);
  let confirmed = false;
  await page.route('**/api/payments/checkout/cs_test_confirmed', async route => {
    confirmed = true;
    await route.fulfill({ json: { credited: true, credit_microdollars: 5000000 } });
  });
  await page.route('**/api/transactions', route => confirmed ? route.fulfill({ status: 503, json: { error: 'Unavailable', code: 'unavailable' } }) : route.continue());
  await page.goto('/app.html?checkout_session=cs_test_confirmed#account');
  await expect(page.getByRole('status')).toContainText('$5.00 credit confirmed');
  await expect(page.getByRole('status')).toContainText('Refresh the page to update your balance');
  await expect(page.getByRole('status')).not.toContainText('Unable to check payment');
});

test('explains cancelled Checkout and rejects malformed return identifiers', async ({ page }) => {
  await login(page);
  await page.goto('/app.html?checkout_cancelled=1#account');
  await expect(page.getByRole('status')).toContainText('Checkout cancelled');
  await expect(page).toHaveURL(/\/app\.html#account$/);
  const requests = [];
  await page.route('**/api/payments/checkout/**', route => { requests.push(route.request().url()); return route.abort(); });
  await page.goto('/app.html?checkout_session=%3Cimg%20src=x%3E#account');
  await expect(page.getByRole('status')).toContainText('Invalid payment return');
  await expect(page.locator('#account-strip')).toContainText('Balance $0.00');
  expect(requests).toEqual([]);
  await expect(page).toHaveURL(/\/app\.html#account$/);
});
