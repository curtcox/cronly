import { DBA_NAMESPACE, dbaAudience, dbaIssuer, siteOrigin } from '../services/dba-issuer.js';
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
    dba_issuer: dbaIssuer(env), dba_audience: dbaAudience(env), prices: PRICES, costs,
    git_sha: env.GIT_SHA || 'local', problem_reports: problemReportSettings(env.PROBLEM_REPORTS)
  };
}

/** Advertise this cronly instance and its joined-account capabilities. */
export function siteDiscovery(_route, _request, env) {
  const origin = siteOrigin(env);
  return {
    name: dbaAudience(env), namespace: DBA_NAMESPACE, origin,
    summary_url: `${origin}/api/dba/summary`, openapi_url: `${origin}/openapi.json`,
    llms_url: `${origin}/llms.txt`, mcp_url: `${origin}/mcp`,
    link_url: `${origin}/app.html#account`, deposit_url: topupUrl(env),
    events_jwks_url: `${origin}/.well-known/jwks.json`, service_tokens: ['joined-view'],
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
