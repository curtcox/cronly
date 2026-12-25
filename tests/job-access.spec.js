import { test, expect, login, apply } from './helpers.js';
import { price } from '../src/utils/pricing.js';

for (const colorScheme of ['light', 'dark']) {
  test(`reviews job access, explicit approval checks and cleanup on mobile ${colorScheme}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme });
    await login(page);
    const action = { type: 'http', url: 'https://hashbin.org/api/content', method: 'GET', headers: { Authorization: '{{dba.hashbin.org}}' } };
    const job = { action: 'save', cron: null, timezone: 'UTC', enabled: true, overlap: 'skip', missed: 'skip', retries: 0, budget: {}, creator_key_id: 'crd_creator000000' };
    await page.route('**/api/config', route => route.fulfill({ json: { config: { actions: { save: action }, jobs: { saved: job }, variables: {}, secrets: {} } } }));
    await page.route('**/api/jobs/saved/triggers', route => route.fulfill({ json: { items: [] } }));
    let phase = 'off'; const requests = []; const expires = Date.now() + 3600000;
    await page.route('**/api/jobs/saved/dba**', async route => {
      const request = route.request(); const url = new URL(request.url()); const dry = url.searchParams.has('dry_run');
      requests.push({ method: request.method(), path: url.pathname, dry, body: request.postDataJSON(), id: request.headers()['idempotency-key'] });
      if (dry) return route.fulfill({ json: { quote_microdollars: request.method() === 'DELETE' ? 0 : 100, cost_microdollars: 0 } });
      if (request.method() === 'POST') phase = url.pathname.endsWith('/finish') ? 'active' : 'pending';
      if (request.method() === 'DELETE') phase = 'needs_attention';
      await route.fulfill({ json: { status: phase, ...(phase === 'pending' ? { approval_url: 'https://devicebasedauth.org/approve.html#enr_browser-test' } : {}),
        ...(phase === 'active' ? { audiences: ['hashbin.org'], expires_at: expires, renew_at: expires - 1000 } : {}), retained_until: expires, cost_microdollars: request.method() === 'POST' ? 100 : 0 } });
    });
    await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="saved"]').click();
    const panel = page.locator('#job-access');
    await expect(panel.getByRole('heading', { name: 'Job access', exact: true })).toBeVisible();
    await expect(page.locator('#job-run-price')).toContainText(`${price('run', action, { dba: true })} µ$`);
    await panel.getByLabel('hashbin.org', { exact: true }).check();
    await panel.getByLabel('Monthly budget for hashbin.org / µ$').fill('123456');
    await panel.getByLabel('Resources for hashbin.org (optional)').fill('content:app-*');
    await panel.getByLabel('Credential lifetime / hours').fill('24');
    await panel.screenshot({ path: `/tmp/cronly-job-access-${colorScheme}.png` });
    await panel.getByRole('button', { name: 'Review job access', exact: true }).click();
    const preview = requests.find(request => request.method === 'POST');
    expect(preview.dry).toBe(true); expect(preview.body).toEqual({ access: { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], resources: ['content:app-*'], limits: { spend_usd_per_month: 0.123456 } }], lifetime_seconds: 86400 } });
    expect(requests.filter(request => request.method === 'POST' && !request.dry)).toHaveLength(0);
    await expect(page.locator('#review-price')).toContainText('100 µ$'); await apply(page);
    await expect(panel.getByRole('link', { name: 'Open devicebasedauth.org approval' })).toHaveAttribute('href', 'https://devicebasedauth.org/approve.html#enr_browser-test');
    const count = requests.length; await page.clock.install(); await page.clock.fastForward(30000); expect(requests).toHaveLength(count);
    await panel.getByRole('button', { name: 'Review approval check' }).click(); await apply(page);
    await expect(panel).toContainText('Status: active'); await expect(panel).toContainText('two-thirds');
    await panel.getByRole('button', { name: 'Review removal / cleanup' }).click(); await apply(page);
    await expect(panel).toContainText('Status: needs attention'); await expect(panel).toContainText('upstream cleanup is not confirmed');
    await expect(panel).toContainText('A retained key remains until');
    for (const request of requests.filter(request => request.method !== 'GET')) expect(request.id).toBeTruthy();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('refuses unexpected approval links and escapes broker metadata', async ({ page }) => {
  await login(page);
  await page.route('**/api/config', route => route.fulfill({ json: { config: { actions: { ping: { type: 'http' } }, jobs: { saved: { action: 'ping', enabled: true, timezone: 'UTC', budget: {} } }, variables: {}, secrets: {} } } }));
  await page.route('**/api/jobs/saved/triggers', route => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/jobs/saved/dba', route => route.fulfill({ json: { status: 'pending', approval_url: 'javascript:alert(1)', audiences: ['<img src=x onerror=alert(1)>'] } }));
  await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="saved"]').click();
  const panel = page.locator('#job-access');
  await expect(panel).toContainText('Approval address refused'); await expect(panel).toContainText('<img src=x onerror=alert(1)>');
  await expect(panel.locator('a, img')).toHaveCount(0);
});

test('retries an interrupted paid setup with the same operation identity and reviewed grants', async ({ page }) => {
  await login(page);
  await page.route('**/api/config', route => route.fulfill({ json: { config: { actions: { ping: { type: 'http' } }, jobs: { saved: { action: 'ping', enabled: true, timezone: 'UTC', budget: {} } }, variables: {}, secrets: {} } } }));
  await page.route('**/api/jobs/saved/triggers', route => route.fulfill({ json: { items: [] } }));
  let phase = 'off'; const paid = [];
  await page.route('**/api/jobs/saved/dba**', async route => {
    const request = route.request();
    if (new URL(request.url()).searchParams.has('dry_run')) return route.fulfill({ json: { quote_microdollars: 100 } });
    if (request.method() === 'GET') return route.fulfill({ json: { status: phase, retained_until: Date.now() + 86400000 } });
    paid.push({ id: request.headers()['idempotency-key'], body: request.postDataJSON() });
    phase = paid.length === 1 ? 'starting' : 'pending';
    return route.fulfill({ status: paid.length === 1 ? 503 : 200, json: paid.length === 1 ? { code: 'job_issuer_unavailable', error: 'Issuer unavailable', cost_microdollars: 100 } : { status: phase, approval_url: 'https://devicebasedauth.org/approve.html#enr_retry' } });
  });
  await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="saved"]').click();
  const panel = page.locator('#job-access');
  await panel.getByLabel('hashbin.org', { exact: true }).check();
  await panel.getByRole('button', { name: 'Review job access', exact: true }).click(); await apply(page);
  await expect(panel.getByRole('button', { name: 'Review setup retry' })).toBeVisible();
  await panel.getByRole('button', { name: 'Review setup retry' }).click(); await apply(page);
  await expect(panel.getByRole('link', { name: 'Open devicebasedauth.org approval' })).toBeVisible();
  expect(paid).toHaveLength(2); expect(paid[1]).toEqual(paid[0]);
});

test('gives a job access to another registered site', async ({ page }) => {
  await login(page);
  await page.route('**/api/config', route => route.fulfill({ json: { config: { actions: { ping: { type: 'http' } }, jobs: { saved: { action: 'ping', enabled: true, timezone: 'UTC', budget: {} } }, variables: {}, secrets: {} } } }));
  await page.route('**/api/jobs/saved/triggers', route => route.fulfill({ json: { items: [] } }));
  let sent = null;
  await page.route('**/api/jobs/saved/dba**', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { status: 'off' } });
    sent = route.request().postDataJSON();
    return route.fulfill({ json: { quote_microdollars: 100 } });
  });
  await page.getByRole('link', { name: 'Jobs', exact: true }).click(); await page.locator('[data-edit="saved"]').click();
  const panel = page.locator('#job-access');
  await panel.getByLabel('Another site', { exact: true }).check();
  await panel.getByLabel('Site registered at devicebasedauth.org').fill('tasks.example.com');
  await panel.getByLabel('Actions for the other site').fill('todospace:system:run');
  await panel.getByLabel('Resources for the other site (optional)').fill('org:org_1');
  await panel.getByRole('button', { name: 'Review job access', exact: true }).click();
  await expect(page.locator('#review-price')).toContainText('100 µ$');
  expect(sent.access).toMatchObject({ aud: ['tasks.example.com'], grants: [{ actions: ['todospace:system:run'], resources: ['org:org_1'], limits: { spend_usd_per_month: 1 } }] });
});
