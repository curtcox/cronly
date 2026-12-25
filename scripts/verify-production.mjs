import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const PUBLIC_PATHS = [
  '/',
  '/app.html',
  '/pricing.html',
  '/docs/index.html',
  '/docs/agents.html',
  '/llms.txt',
  '/sdk/v1/cronly.js',
  '/sdk/v1.0.0/cronly.js',
  '/terms.html',
  '/privacy.html'
];
const DEFAULTS = {
  /** @type {typeof fetch} */
  fetchImpl: (input, init) => fetch(input, init),
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
  attempts: 6,
  delay: 2000,
  passes: 1
};
const between = (value, low, high) => value >= low && value <= high;

/** An HTTPS origin and nothing more: no credentials, path, query or fragment. */
function productionOrigin(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  assert(
    url?.protocol === 'https:' && [url.origin, `${url.origin}/`].includes(url.href),
    'CRONLY_ORIGIN must be an HTTPS origin.'
  );
  return url;
}

function assertRetryLimits({ attempts, delay, passes }) {
  assert(
    Number.isInteger(attempts) &&
      between(attempts, 1, 10) &&
      Number.isFinite(delay) &&
      between(delay, 0, 10000) &&
      Number.isInteger(passes) &&
      between(passes, 1, attempts),
    'Invalid verification retry limits.'
  );
}

/**
 * Wait for the public release, then make at most one optional billed account read. For most of a
 * minute after a deploy, Cloudflare may answer some requests from the old release and some from the
 * new one, so `passes` clean rounds in a row are needed before the release counts as live.
 */
export async function verifyProduction(
  env = process.env,
  options = {}
) {
  const { fetchImpl, wait, attempts, delay, passes } = { ...DEFAULTS, ...options };
  const origin = productionOrigin(env.CRONLY_ORIGIN || 'https://cronly.org');
  assertRetryLimits({ attempts, delay, passes });
  if (env.EXPECTED_GIT_SHA)
    assert(/^[a-f0-9]{40}$/.test(env.EXPECTED_GIT_SHA), 'EXPECTED_GIT_SHA must be a full release SHA.');

  async function request(path, authorization, status = 200, json = false) {
    let response;
    try {
      response = await fetchImpl(new URL(path, origin).href, {
        signal: AbortSignal.timeout(15000),
        redirect: 'manual',
        cache: 'no-store',
        headers: authorization ? { Authorization: authorization } : {}
      });
    } catch {
      assert(false, `${path}: request failed`);
    }
    if (response.status !== status) {
      await response.body?.cancel().catch(() => {});
      assert(false, `${path}: HTTP ${response.status}, expected ${status}`);
    }
    if (json) {
      try {
        return await response.json();
      } catch {
        assert(false, `${path}: invalid JSON`);
      }
    }
    await response.body?.cancel().catch(() => {});
  }
  const requestJson = (path, authorization) => request(path, authorization, 200, true);

  async function publicChecks() {
    const health = await requestJson('/health');
    assert(health?.environment === 'production', '/health: expected production environment');
    assert(/^[a-f0-9]{40}$/.test(health.git_sha), '/health: missing release SHA');
    if (env.EXPECTED_GIT_SHA) assert(health.git_sha === env.EXPECTED_GIT_SHA, '/health: release has not propagated');
    const configuration = await requestJson('/api/public/config');
    assert(
      configuration?.local === false && /^pk_live_/.test(configuration.clerk_publishable_key),
      '/api/public/config: live Clerk configuration has not propagated'
    );
    if (env.EXPECTED_GIT_SHA)
      assert(configuration.git_sha === env.EXPECTED_GIT_SHA, '/api/public/config: release has not propagated');
    const contract = await requestJson('/openapi.json');
    assert(contract?.openapi === '3.1.0', '/openapi.json: expected OpenAPI 3.1.0');
    for (const path of PUBLIC_PATHS) await request(path);
    await request('/api/account', undefined, 401);
    await request('/api/account', 'LocalDev production-check', 401);
  }

  let clean = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      await publicChecks();
      if (++clean >= passes) break;
      assert(attempt < attempts, 'The release did not settle: old and new answers are still mixed.');
    } catch (error) {
      if (attempt >= attempts) throw error;
      clean = 0;
    }
    await wait(delay);
  }
  // A lost response may already have incurred a charge. Public propagation retries
  // must never replay this read, and redirects must never forward its credential.
  if (env.CRONLY_API_KEY) {
    const balance = await requestJson('/api/account', `ApiKey ${env.CRONLY_API_KEY}`);
    assert(
      Number.isSafeInteger(balance?.balance_microdollars) && balance.balance_microdollars >= 0,
      '/api/account: invalid balance'
    );
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await verifyProduction(process.env, { attempts: 10, delay: 8000, passes: 3 });
    console.log(
      'Production read-only verification passed. Real payment, signed webhooks, live JS CPU limit and prose eval remain separate acceptance steps.'
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
