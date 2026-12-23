import { test, expect, login } from './helpers.js';
import { fakeReportsRelay } from '../test-utils/reports-relay.js';

/** Serves the page a deployment with reports turned on, and a relay that opens what it is sent. */
async function withReports(page, { settings, deployment = {} } = {}) {
  const relay = await fakeReportsRelay();
  const sent = [];
  await page.route('**/api/public/config', async route => {
    const json = await (await route.fetch()).json();
    await route.fulfill({ json: { ...json, ...deployment, problem_reports: settings === undefined ? relay.settings : settings } });
  });
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
  await page.route('https://subetha.us/**', async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    sent.push(route.request());
    return route.fulfill({ status: 201, headers, json: await relay.accept(route.request().postData()) });
  });
  return { relay, sent };
}
const reportButton = page => page.getByRole('button', { name: 'Report a problem' });
const dialogOf = page => page.locator('[data-subetha-report=dialog]');
const offerOf = page => page.locator('[data-subetha-report=offer]');

test('shows no button and makes no offer without a topic', async ({ page }) => {
  const { sent } = await withReports(page, { settings: null });
  await page.goto('/app.html');
  await expect(page.getByLabel('Local account name')).toBeVisible();
  await page.evaluate(() => setTimeout(() => { throw new TypeError('broken'); }));
  await page.waitForTimeout(300);
  await expect(reportButton(page)).toHaveCount(0);
  await expect(offerOf(page)).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('reports a problem signed out, and only what the person saw', async ({ page }) => {
  const { relay, sent } = await withReports(page);
  await page.goto('/app.html');
  await reportButton(page).click();
  const dialog = dialogOf(page);
  await expect(dialog).toContainText('Nothing has been sent yet');
  await expect(dialog).toContainText('deleted after 14 days');
  await dialog.getByLabel('What went wrong? (optional)').fill('The sign-in button does nothing');
  const shown = await dialog.getByLabel('What will be sent', { exact: true }).textContent();
  expect(sent).toEqual([]);
  await dialog.getByRole('button', { name: 'Send report' }).click();
  await expect(dialog).toContainText('The report number is R-');
  expect(relay.reports.map(report => report.text)).toEqual([shown]);
  expect(JSON.parse(shown)).toMatchObject({ app: 'cronly', page: '/app.html', note: 'The sign-in button does nothing' });
  expect(sent[0].headers().authorization).toBeUndefined();
});

test('offers a report when sign-in fails, and closing it sends nothing', async ({ page }) => {
  const { relay, sent } = await withReports(page);
  await page.addInitScript(() => {
    sessionStorage.setItem('cronly-dba-signin-ticket', 'plain-ticket-words');
    sessionStorage.setItem('cronly-dba-callback', JSON.stringify({ code: 'plain-code-words', state: 'plain-state-words', error: null }));
  });
  await page.route('**/api/auth/dba/finish', route => route.fulfill({
    status: 503, headers: { 'cf-ray': '9a1b2c3d4e5f6789-ORD' }, json: { error: 'No sign-in for plain-ticket-words', code: 'sign_in_unavailable' }
  }));
  await page.goto('/app.html');
  await offerOf(page).getByRole('button', { name: 'Report it…' }).click();
  await dialogOf(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(dialogOf(page)).toHaveCount(0);
  expect(sent).toEqual([]);
  await reportButton(page).click();
  await dialogOf(page).getByRole('button', { name: 'Send report' }).click();
  await expect(dialogOf(page)).toContainText('Report sent');
  const [{ text }] = relay.reports;
  expect(JSON.parse(text).requests).toContainEqual(expect.objectContaining({
    path: '/api/auth/dba/finish', status: 503, code: 'sign_in_unavailable', request_id: '9a1b2c3d4e5f6789-ORD'
  }));
  expect(text).not.toMatch(/plain-(ticket|code|state)-words/);
});

test('leaves names, secrets, variables, inputs and outputs out, and keeps a failed run’s time', async ({ page }) => {
  const { relay } = await withReports(page);
  await login(page);
  const user = await page.evaluate(() => sessionStorage.getItem('cronly-local-user'));
  const run = {
    id: `${user}:planted-job:1766448000000`, job: 'planted-job', status: 'failure', http_status: 500, trigger: 'schedule', cost_microdollars: 79,
    input: { message: 'planted input' }, response_excerpt: 'planted output', error: 'planted error', reason: 'planted reason'
  };
  await page.route('**/api/runs', route => route.fulfill({ json: { items: [run] } }));
  await page.route('**/api/runs/*', route => route.fulfill({ json: { run } }));
  await page.goto('/app.html#runs');
  await page.locator('[data-run-detail]').click();
  await expect(page.locator('#review-detail')).toContainText('planted output');
  await page.locator('#review-cancel').click();

  await page.goto('/app.html#secrets');
  await page.getByLabel('Name').fill('planted-secret-name');
  await page.locator('[name=value]').fill('planted secret value');
  await page.route('**/api/secrets/*', route => route.fulfill({ status: 500, json: { error: 'planted secret value', code: 'internal_error' } }));
  await page.locator('#definition-form button:not([type=button])').first().click();
  await expect(offerOf(page).getByRole('button', { name: 'Not now' })).toBeVisible();
  await page.evaluate(() => {
    location.hash = '#planted-fragment';
    setTimeout(() => { throw new Error('planted thrown message crk_plantedkey123'); });
    Promise.reject('planted rejection');
    try { JSON.parse('planted typed text'); } catch (error) { setTimeout(() => { throw error; }); }
  });
  await page.waitForTimeout(200);
  await offerOf(page).getByRole('button', { name: 'Report it…' }).click();
  await dialogOf(page).getByRole('button', { name: 'Send report' }).click();
  await expect(dialogOf(page)).toContainText('Report sent');
  const [{ text }] = relay.reports;
  expect(text).not.toContain('planted');
  expect(text).not.toContain(user);
  const report = JSON.parse(text);
  expect(report.errors).toContainEqual(expect.objectContaining({ name: 'FailedRun', message: 'HTTP 500', request_id: '2025-12-23T00:00:00.000Z' }));
  expect(report.errors.map(error => error.name)).toContain('SyntaxError');
  expect(report.requests).toContainEqual(expect.objectContaining({ method: 'PUT', path: '/api/secrets/*', status: 500, code: 'internal_error' }));
  expect(report.steps).toContainEqual(expect.objectContaining({ what: 'submitted', detail: { form: 'definition-form' } }));
});
