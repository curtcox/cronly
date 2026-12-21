import { describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { SafetyDO } from '../durable-objects/safety-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeTally, fundAccount } from '../../test-utils/fake-tally.js';
import { doRpc } from '../rpc/rpc-client.js';
import { COST_POLICY } from '../utils/cost-policy.js';
import { PRICES } from '../utils/pricing.js';
import { BOOKS_FORMAT, buildBooks, reserveTarget } from './books.js';
import { runCostMonitor } from './cost-monitor.js';

describe('reserve target and public books', () => {
  it('computes the owner-approved reserve target excluding user balances', () => {
    const empty = reserveTarget(0);
    expect(empty).toEqual({
      target_microdollars: 311200000,
      fixed_costs_12_months_microdollars: 11200000,
      prepaid_obligations_microdollars: 0,
      chargeback_buffer_microdollars: 0,
      incident_buffer_microdollars: 300000000
    });
    expect(empty.fixed_costs_12_months_microdollars).toBe(COST_POLICY.fixedAnnualMicrodollars);
    expect(empty.incident_buffer_microdollars).toBe(COST_POLICY.lossBudgetCentsPerYear * 10000);

    const withRevenue = reserveTarget(1500000);
    expect(withRevenue.prepaid_obligations_microdollars).toBe(
      Math.ceil((1500000 * COST_POLICY.revenueKept) / COST_POLICY.minimumMargin)
    );
    expect(withRevenue.target_microdollars).toBe(
      311200000 + withRevenue.prepaid_obligations_microdollars
    );
  });

  it('builds cronly-books/1 documents with kept revenue, surplus, margin, and unconfirmed held reserve', () => {
    const doc = buildBooks(
      [{ period: '2026-12', revenue_microdollars: 2000000, metered_costs_microdollars: 500000, days_measured: 20 }],
      {},
      Date.parse('2026-12-20T12:00:00Z')
    );
    expect(doc.format).toBe(BOOKS_FORMAT);
    expect(doc.operator).toBe('cronly.org');
    expect(doc.reserve.held).toBeNull();
    expect(doc.months).toEqual([
      {
        period: '2026-12',
        revenue_microdollars: 2000000,
        revenue_kept_microdollars: 1840000,
        metered_costs_microdollars: 500000,
        days_measured: 20,
        fixed_costs_microdollars: COST_POLICY.fixedMonthlyMicrodollars,
        surplus_microdollars: 1840000 - 500000 - COST_POLICY.fixedMonthlyMicrodollars,
        margin: Math.round(((1840000 - 500000 - COST_POLICY.fixedMonthlyMicrodollars) / 1840000) * 100) / 100
      }
    ]);
  });

  it('serves GET /api/books publicly and records settlements and measured daily costs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    try {
      const tally = fakeTally({
        policy: { settle_count: 1, settle_amount_microdollars: 1, settle_max_age_ms: 0 }
      });
      const env = {
        ENVIRONMENT: 'production',
        TALLY_KEY: 'tly_cronly_test',
        TALLY: tally,
        CLOUDFLARE_ANALYTICS_TOKEN: 'test',
        CLOUDFLARE_ACCOUNT_ID: 'acct',
        COST_SAFETY_DO_NAMESPACES: 'accounts,jobs,safety',
        ANALYTICS_FETCH: async () =>
          Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    workers: [],
                    invocations: [],
                    periodic: [{ sum: { duration: 0, rowsRead: 0, rowsWritten: 4000 } }],
                    storage: []
                  }
                ]
              }
            }
          })
      };
      env.SAFETY = namespace(SafetyDO, env);
      env.ACCOUNTS = namespace(AccountDO, env);

      const initial = await worker.fetch(new Request('https://cronly.org/api/books'), env);
      expect(initial.status).toBe(200);
      expect(initial.headers.get('Cache-Control')).toContain('max-age=3600');
      expect(initial.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await initial.json()).toMatchObject({
        format: BOOKS_FORMAT,
        months: [],
        reserve: { target_microdollars: 311200000, held: null }
      });

      // Record a measured day through the cost monitor and settle a real tally charge.
      await runCostMonitor(env);
      await doRpc(env, 'ACCOUNTS', 'alice', 'init', { account: 'alice' });
      await fundAccount(env.ACCOUNTS.get('alice'), env, { id: 'fund', amount: 5000000 });
      await doRpc(env, 'ACCOUNTS', 'alice', 'bill-change', { id: 'chg-1' });
      const flushed = await env.ACCOUNTS.get('alice').meter().flush();
      expect(flushed.sent).toBe(1);

      const updated = await (await worker.fetch(new Request('https://cronly.org/api/books'), env)).json();
      expect(updated.months).toHaveLength(1);
      expect(updated.months[0]).toMatchObject({
        period: '2026-12',
        revenue_microdollars: PRICES.change,
        metered_costs_microdollars: 4000,
        days_measured: 1
      });
      expect(updated.reserve.prepaid_obligations_microdollars).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never fails or delays a tally settlement when SafetyDO books are unavailable', async () => {
    const tally = fakeTally({
      policy: { settle_count: 1, settle_amount_microdollars: 1, settle_max_age_ms: 0 }
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const env = {
        ENVIRONMENT: 'production',
        TALLY_KEY: 'tly_cronly_test',
        TALLY: tally,
        SAFETY: {
          idFromName: id => id,
          get: () => ({
            fetch: async request => {
              const { op } = await request.json();
              if (op === 'books-revenue') throw new Error('SafetyDO offline');
              return Response.json({});
            }
          })
        }
      };
      env.ACCOUNTS = namespace(AccountDO, env);
      await doRpc(env, 'ACCOUNTS', 'alice', 'init', { account: 'alice' });
      await fundAccount(env.ACCOUNTS.get('alice'), env, { id: 'fund', amount: 5000000 });
      await doRpc(env, 'ACCOUNTS', 'alice', 'bill-change', { id: 'chg-1' });
      const flushed = await env.ACCOUNTS.get('alice').meter().flush();
      expect(flushed.sent).toBe(1);
      expect(flushed.failed).toBe(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});
