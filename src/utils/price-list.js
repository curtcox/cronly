import { COST_POLICY, dbaUnattendedCheckCost, worstCaseCost } from './cost-policy.js';
import { OPERATIONS } from './operation-registry.js';
import { MARGIN_CEILING, PRICES, ceilingPrice, floorPrice, margin, price } from './pricing.js';

/**
 * Generated price list from the cost model (PRINCIPLES.md §4.1.6, §4.2.3, §4.2.4).
 * For each operation: worst-case cost, the floor-to-50%-ceiling band, and the published price.
 * Checked in at `pricing/prices.json` via `npm run prices:generate` and served at `GET /api/prices`.
 */
export function priceList() {
  /** @type {Record<string, any>} */
  const skus = {};
  const ops = /** @type {Array<import('./operation-registry.js').OperationName>} */ (
    Object.keys(OPERATIONS).sort()
  );
  for (const op of ops) {
    skus[op] = {
      price_microdollars: price(op),
      worst_case_cost_microdollars: Math.ceil(worstCaseCost(op)),
      floor_microdollars: floorPrice(op),
      ceiling_microdollars: ceilingPrice(op),
      margin: Math.round(margin(op) * 1000) / 1000,
      status: 'in effect'
    };
  }
  return {
    version: 1,
    currency: 'USD',
    unit: 'microdollars',
    generated_from: [
      'src/utils/cost-policy.js',
      'src/utils/operation-registry.js',
      'src/utils/pricing.js'
    ],
    rules: {
      revenue_kept: COST_POLICY.revenueKept,
      minimum_margin_multiple: COST_POLICY.minimumMargin,
      ledger_share_per_10000: COST_POLICY.tallySettlement,
      margin_ceiling: MARGIN_CEILING
    },
    skus,
    surcharges: {
      read_per_job: {
        price_microdollars: PRICES.readJob,
        worst_case_cost_microdollars: COST_POLICY.readPerJob
      },
      dba_request: {
        price_microdollars: PRICES.dbaRequest,
        worst_case_cost_microdollars: COST_POLICY.dbaVerification
      },
      dba_unattended_check: {
        price_microdollars: PRICES.dbaUnattendedCheck,
        worst_case_cost_microdollars: dbaUnattendedCheckCost(COST_POLICY)
      },
      js_activation: {
        price_microdollars: PRICES.jsActivation,
        worst_case_cost_microdollars: COST_POLICY.dynamicWorkerDay
      },
      js_cpu_ms: {
        price_microdollars: PRICES.jsCpuMs,
        worst_case_cost_microdollars: COST_POLICY.workerCpuMs
      },
      js_cpu_overrun: {
        price_microdollars: PRICES.jsCpuOverrun,
        worst_case_cost_microdollars: COST_POLICY.jsCpuOverrunMs * COST_POLICY.workerCpuMs
      },
      js_subrequest: {
        price_microdollars: PRICES.jsSubrequest,
        worst_case_cost_microdollars: COST_POLICY.jsSubrequest
      }
    }
  };
}

/**
 * Live price list labeled with who operates this instance and on what platform (§4.1.6).
 * @param {Record<string, any>} [env]
 */
export function labeledPriceList(env = {}) {
  return {
    operator: env.PRICES_OPERATOR || 'cronly.org',
    platform: env.PRICES_PLATFORM || 'cloudflare-workers',
    ...priceList()
  };
}
