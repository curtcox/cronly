/**
 * Public aggregate books and reserve model (PRINCIPLES.md §4.3.3, §4.3.4; task ^reserve-model).
 * Mirrors devicebasedauth.org's model: 12 months of own fixed costs, prepaid obligations,
 * zero chargeback buffer (kept in tally), and one year's loss budget. Never counts user balances.
 */
import { COST_POLICY } from '../utils/cost-policy.js';
import { doRpc } from '../rpc/rpc-client.js';

export const BOOKS_FORMAT = 'cronly-books/1';
const MONTHS = 12;
const CACHE_SECONDS = 3600;

/**
 * Operator's cash reserve as last confirmed by the owner at a quarterly review
 * (docs/business/reviews.md): `{ microdollars, confirmed_on }`, or null until confirmed.
 */
export const RESERVE_HELD = null;

/**
 * Compute the target operating reserve in integer micro-dollars (excluding user balances).
 * Every price covers at least `minimumMargin` × worst-case cost after `revenueKept`, so
 * prepaid obligations across the window are bounded by `ceil(revenue * revenueKept / minimumMargin)`.
 * @param {number} revenue
 */
export function reserveTarget(revenue = 0) {
  const safeRevenue = Number.isSafeInteger(revenue) && revenue > 0 ? revenue : 0;
  const parts = {
    fixed_costs_12_months_microdollars: COST_POLICY.fixedAnnualMicrodollars,
    prepaid_obligations_microdollars: Math.ceil(
      (safeRevenue * COST_POLICY.revenueKept) / COST_POLICY.minimumMargin
    ),
    chargeback_buffer_microdollars: 0,
    incident_buffer_microdollars: COST_POLICY.lossBudgetCentsPerYear * 10000
  };
  const target_microdollars = Object.values(parts).reduce((sum, part) => sum + part, 0);
  return { target_microdollars, ...parts };
}

/**
 * Assemble the public `cronly-books/1` document from SafetyDO monthly totals.
 * @param {Array<{ period: string, revenue_microdollars: number, metered_costs_microdollars: number, days_measured: number }>} months
 * @param {Record<string, any>} [env]
 * @param {number} [now]
 */
export function buildBooks(months, env = {}, now = Date.now()) {
  const fixed = COST_POLICY.fixedMonthlyMicrodollars;
  const rows = months.map(
    ({ period, revenue_microdollars: revenue, metered_costs_microdollars: metered, days_measured }) => {
      const kept = Math.floor(revenue * COST_POLICY.revenueKept);
      const surplus = kept - metered - fixed;
      return {
        period,
        revenue_microdollars: revenue,
        revenue_kept_microdollars: kept,
        metered_costs_microdollars: metered,
        days_measured,
        fixed_costs_microdollars: fixed,
        surplus_microdollars: surplus,
        margin: kept > 0 ? Math.round((surplus / kept) * 100) / 100 : null
      };
    }
  );
  const totalRevenue = rows.reduce((sum, row) => sum + row.revenue_microdollars, 0);
  return {
    format: BOOKS_FORMAT,
    operator: env.PRICES_OPERATOR || 'cronly.org',
    generated_at: new Date(now).toISOString(),
    currency: 'USD',
    unit: 'microdollars',
    revenue_kept_share: COST_POLICY.revenueKept,
    prices_url: '/api/public/config',
    months: rows,
    reserve: { ...reserveTarget(totalRevenue), held: RESERVE_HELD },
    notes: [
      'revenue_microdollars is what tally settled for cronly in the UTC month. ' +
        'Accounts settle in batches, so late-month charges may appear in the next month; tally is the authority.',
      'revenue_kept_microdollars is the share expected to be kept after payment losses and disputes.',
      'metered_costs_microdollars sums the daily Cloudflare Worker and Durable Object usage measured at list prices ' +
        '(not an invoice). Missing days are excluded from days_measured.',
      'fixed_costs_microdollars is cronly’s own fixed cost estimate (its domain, $11.20/year). ' +
        'Shared infrastructure plans belong to tally.',
      'Users’ unspent balances live in tally and are never part of the reserve.',
      'reserve.held stays null until confirmed by the owner at a quarterly review.'
    ]
  };
}

/** Public `GET /api/books` handler: cached for one hour at each edge. */
export async function booksResponse(request, env) {
  const cache = typeof caches === 'undefined' ? null : /** @type {any} */ (caches).default;
  const key = new Request(new URL('/api/books', request.url));
  const cached = await cache?.match(key);
  if (cached) return cached;
  const { months = [] } = env.SAFETY ? await doRpc(env, 'SAFETY', 'global', 'books', { limit: MONTHS }) : {};
  const response = Response.json(buildBooks(months, env), {
    headers: {
      'Cache-Control': `public, max-age=${CACHE_SECONDS}`,
      'Access-Control-Allow-Origin': '*'
    }
  });
  await cache?.put(key, response.clone());
  return response;
}
