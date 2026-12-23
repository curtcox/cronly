import { dbaIssuer } from '../services/dba-issuer.js';
import { problemReportSettings } from '../services/problem-reports.js';
import { topupUrl } from '../services/tally-client.js';
import { worstCaseCost } from '../utils/cost-policy.js';
import { OPERATIONS } from '../utils/operation-registry.js';
import { labeledPriceList } from '../utils/price-list.js';
import { PRICES } from '../utils/pricing.js';

/** Expose the configuration and price schedule the public UI uses. */
export function publicConfig(_route, _request, env) {
  const costs = Object.fromEntries(
    Object.entries(OPERATIONS)
      .filter(([, rule]) => /** @type {any} */ (rule).publicCost)
      .map(([op]) => [op, Math.ceil(worstCaseCost(/** @type {import('../utils/operation-registry.js').OperationName} */ (op)))])
  );
  costs.dba_request = Math.ceil(worstCaseCost('read', {}, { dba: true }) - worstCaseCost('read'));
  return {
    local: env.ENVIRONMENT === 'local', clerk_publishable_key: env.CLERK_PUBLISHABLE_KEY || null,
    dba_issuer: dbaIssuer(env), prices: PRICES, costs,
    git_sha: env.GIT_SHA || 'local', problem_reports: problemReportSettings(env.PROBLEM_REPORTS)
  };
}

/** Advertise the canonical cronly service and its joined-account capabilities. */
export function siteDiscovery(_route, _request, env) {
  return {
    name: 'cronly.org', namespace: 'cronly', origin: 'https://cronly.org',
    summary_url: 'https://cronly.org/api/dba/summary', openapi_url: 'https://cronly.org/openapi.json',
    llms_url: 'https://cronly.org/llms.txt', mcp_url: 'https://cronly.org/mcp',
    link_url: 'https://cronly.org/app.html#account', deposit_url: topupUrl(env),
    events_jwks_url: 'https://cronly.org/.well-known/jwks.json', service_tokens: ['joined-view'],
    credential_spend_version: 1, credential_spend_covers_recurring: true
  };
}

/** Serve the generated price list labeled with operator and platform (§4.1.6, §4.2.4). */
export function prices(_route, _request, env) {
  return labeledPriceList(env);
}

/** Report the running build for deployment verification. */
export function health(_route, _request, env) {
  return { status: 'ok', environment: env.ENVIRONMENT, git_sha: env.GIT_SHA || 'local' };
}
