import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const origin = new URL(process.env.CRONLY_ORIGIN || 'https://cronly.org');
assert(
  origin.protocol === 'https:' &&
    !origin.username &&
    !origin.password &&
    origin.pathname === '/' &&
    !origin.search &&
    !origin.hash,
  'CRONLY_ORIGIN must be an HTTPS origin.'
);
const output = process.env.CRONLY_BROWSER_OUTPUT_DIR || '/tmp/cronly-production-browser';
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(30000);
// Why a page did not work, printed only when the check fails. Addresses go without their query.
const trouble = [];
const address = url => url.split(/[?#]/)[0];
page.on('pageerror', error => trouble.push(`page error: ${error.message}`));
page.on('requestfailed', request =>
  trouble.push(`failed: ${address(request.url())} (${request.failure()?.errorText})`)
);
page.on('response', response => {
  if (response.status() >= 400) trouble.push(`HTTP ${response.status()}: ${address(response.url())}`);
});
await page.addInitScript(() => {
  const violations = [];
  Object.assign(window, { cronlyCspViolations: violations });
  document.addEventListener('securitypolicyviolation', event => violations.push(event.effectiveDirective));
});
let stage = 'home page';
try {
  const home = await page.goto(origin.href, { waitUntil: 'domcontentloaded' });
  assert(home?.status() === 200, 'Home page did not return HTTP 200.');
  await page.getByRole('heading', { name: 'Small actions. Right on time.', exact: true }).waitFor();
  await page.screenshot({ path: join(output, 'home.png'), fullPage: true });

  stage = 'workspace sign-in';
  const workspace = await page.goto(new URL('/app.html', origin).href, { waitUntil: 'domcontentloaded' });
  assert(workspace?.status() === 200, 'Workspace did not return HTTP 200.');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // A fresh browser has no account/session. Opening this form neither sends an
  // email nor submits credentials, creates an account or performs billed work.
  await page.locator('input[name="identifier"], input[autocomplete="email"]').first().waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /google/i }).waitFor({ state: 'visible' });
  assert.deepEqual(
    await page.evaluate(() => /** @type {any} */ (window).cronlyCspViolations),
    [],
    'Sign-in resources were blocked by the content security policy.'
  );
  await page.screenshot({ path: join(output, 'sign-in.png'), fullPage: true });
  console.log(
    'Production browser verification passed: home, workspace and Clerk email/Google sign-in form. No sign-in or paid operation was performed.'
  );
} catch (error) {
  await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {});
  console.error(`Production browser verification failed at ${stage}. Inspect the signed-out screenshots.`);
  console.error([error.message.split('\n')[0], ...trouble.slice(0, 20)].join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
