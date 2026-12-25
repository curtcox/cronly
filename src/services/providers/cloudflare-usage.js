import { COST_POLICY as C } from '../../utils/cost-policy.js';
import { assert } from '../../utils/errors.js';
// Ported from hashbin's monitor: query total CPU, never percentiles; reject missing
// or truncated datasets. Namespace filters are required in a shared Cloudflare account.
// cronly uses SQLite DOs. The legacy storage dataset groups namespace ID arrays;
// SQL storage exposes individual namespaces, which must stay separate before summing maxima.
export const USAGE_QUERY =
  `query Costs($account: string!, $start: Time!, $end: Time!, $scripts: [string!], $namespaces: [string!]) {
 viewer { accounts(filter: {accountTag: $account}) {
  workers: workersInvocationsAdaptive(limit: 10, filter: {datetime_geq: $start, datetime_lt: $end, scriptName_in: $scripts}) { sum { requests cpuTimeUs } }
` +
  '  invocations: durableObjectsInvocationsAdaptiveGroups(limit: 10, ' +
  'filter: {datetime_geq: $start, datetime_lt: $end, namespaceId_in: $namespaces}) { sum { requests } }\n' +
  '  periodic: durableObjectsPeriodicGroups(limit: 10, ' +
  'filter: {datetime_geq: $start, datetime_lt: $end, namespaceId_in: $namespaces}) ' +
  '{ sum { duration rowsRead rowsWritten } }\n' +
  '  storage: durableObjectsSqlStorageGroups(limit: 1000, ' +
  'filter: {datetime_geq: $start, datetime_lt: $end, namespaceId_in: $namespaces}) ' +
  `{ max { storedBytes } dimensions { namespaceId } }
 } }
}`;
/** Reject missing metrics rather than quietly substituting zero cost (hashbin convention). */
export function measuredCost(account) {
  const sum = (rows, field, group = 'sum') => {
    assert(Array.isArray(rows) && rows.length < (group === 'max' ? 1000 : 10), 'analytics_incomplete', 'Analytics dataset missing or truncated', 503);
    return rows.reduce((total, row) => {
      const value = row[group]?.[field];
      assert(Number.isFinite(value) && value >= 0, 'analytics_incomplete', 'Billing metric is unavailable', 503);
      return total + value;
    }, 0);
  };
  return Math.ceil(
    sum(account.workers, 'requests') * C.workerRequest +
      (sum(account.workers, 'cpuTimeUs') / 1000) * C.workerCpuMs +
      sum(account.invocations, 'requests') * C.doRequest +
      sum(account.periodic, 'duration') * C.doSecond * 8 +
      sum(account.periodic, 'rowsRead') * C.rowRead +
      sum(account.periodic, 'rowsWritten') * C.rowWritten +
      ((sum(account.storage, 'storedBytes', 'max') / 1000) * C.storageKBMonth) / 30
  );
}
/**
 * What the provider measured cronly using yesterday, in µ$ at our rates. The cost monitor needs only
 * this function, so an instance on another platform replaces this file (PRINCIPLES.md §3.3.2).
 * @param {Record<string, any>} env
 * @param {number} now
 * @returns {Promise<number>}
 */
export async function observedCost(env, now) {
  assert(
    env.CLOUDFLARE_ANALYTICS_TOKEN && env.CLOUDFLARE_ACCOUNT_ID && env.COST_SAFETY_DO_NAMESPACES,
    'analytics_unconfigured',
    'Analytics token, account and cronly namespace IDs are required',
    503
  );
  const midnight = Date.parse(new Date(now).toISOString().slice(0, 10));
  const end = new Date(midnight).toISOString();
  const start = new Date(midnight - 86400000).toISOString();
  const response = await (env.ANALYTICS_FETCH || fetch)('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CLOUDFLARE_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: USAGE_QUERY,
      variables: {
        account: env.CLOUDFLARE_ACCOUNT_ID,
        start,
        end,
        scripts: ['cronly'],
        namespaces: env.COST_SAFETY_DO_NAMESPACES.split(',')
      }
    }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json();
  assert(
    response.ok && !data.errors?.length && data.data?.viewer?.accounts?.[0],
    'analytics_unavailable',
    'Cloudflare analytics unavailable',
    503
  );
  return measuredCost(data.data.viewer.accounts[0]);
}
