import { dbaAudience, siteOrigin } from '../services/dba-issuer.js';
import { summaryCredentialIds } from '../services/summary-credentials.js';
import { assert } from '../utils/errors.js';
import { exportAccount } from './account-lifecycle.js';
import { accountMoney, accountMetric } from './account-money.js';
import { getHold } from './hold-storage.js';
import { funds } from './ledger.js';
import { runActivity } from './run-activity.js';
import { topupUrl } from '../services/tally-client.js';

async function currentAccountMetrics(tx) {
  const balance = await funds(tx);
  const state = await accountMoney(tx);
  const day = new Date().toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const daily = await accountMetric(tx, day, state);
  const monthly = await accountMetric(tx, month, state);
  return { balance, day, month, daily, monthly };
}

export const accountReadOperations = Object.freeze({
  async 'dba-summary'(object, tx, args) {
    const profile = await tx.get('profile');
    const { balance, month, daily, monthly } = await currentAccountMetrics(tx);
    const { balance_microdollars, held_microdollars } = balance;
    const spent = Object.fromEntries(
      await Promise.all(
        summaryCredentialIds(args.credentials).map(async cid => [
          cid,
          Object.hasOwn(monthly?.budget_spent?.key || {}, cid)
            ? monthly.budget_spent.key[cid]
            : (await tx.get(`spent:key:${cid}:${month}`)) || 0
        ])
      )
    );
    return {
      credential_spend_version: 1,
      credential_spend_month: month,
      spent_month_by_credential: spent,
      site: dbaAudience(object.env),
      account: profile.id,
      handle: null,
      status: profile.frozen ? 'frozen' : 'active',
      balance_microdollars,
      held_microdollars,
      spent_today_microdollars: daily?.spent_microdollars || 0,
      spent_month_microdollars: monthly?.spent_microdollars || 0,
      caps: { daily_microdollars: null, monthly_microdollars: null },
      refundable: false,
      ledger: 'tally',
      links: { dashboard: `${siteOrigin(object.env)}/app.html`, deposit: topupUrl(object.env) },
      as_of: new Date().toISOString()
    };
  },
  async account(object, tx, _args) {
    const { balance: { holds, ...balance }, daily, monthly } = await currentAccountMetrics(tx);
    return {
      ...(await tx.get('profile')),
      ...balance,
      topup_url: topupUrl(object.env),
      job_runtime: Object.fromEntries(
        [...(await tx.list({ prefix: 'runtime:' }))].map(([key, value]) => [key.slice('runtime:'.length), value])
      ),
      spend_by_job: monthly?.by_job || {},
      spend_today_by_job: daily?.by_job || {},
      spent_today_microdollars: daily?.spent_microdollars || 0,
      spent_month_microdollars: monthly?.spent_microdollars || 0,
      holds: holds.map(({ id, amount, expires_at }) => ({ id, amount, expires_at }))
    };
  },
  async metrics(_object, tx, args) {
    return (await accountMetric(tx, args.period)) || {};
  },
  async activity(_object, tx, _args) {
    const counts = Object.create(null);
    const state = await accountMoney(tx);
    for (let offset = 0; offset < 7; offset++) {
      const period = new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
      const metric = await accountMetric(tx, period, state);
      for (const [name, count] of Object.entries(metric?.run_count_by_job || {}))
        counts[name] = (counts[name] || 0) + count;
    }
    return { counts };
  },
  async 'read-plan'(_object, tx, _args) {
    return { names: (await runActivity(tx)).map(([name]) => name) };
  },
  async 'run-route'(_object, tx, args) {
    const hold = (await getHold(tx, args.id)) || (await tx.get(`receipt:${args.id}`));
    if (hold?.job) return { job: hold.job };
    const profile = await tx.get('profile');
    const prefix = `${profile.id}:`;
    assert(args.id.startsWith(prefix), 'not_found', 'Run not found', 404);
    const parts = args.id.slice(prefix.length).split(':');
    const name = parts[0] === '_test' ? parts.slice(0, 2).join(':') : parts[0];
    assert(await tx.get(`job-index:${name}`), 'not_found', 'Run not found', 404);
    return { job: name };
  },
  async list(_object, tx, args) {
    const entries = [
      ...(await tx.list({
        prefix: args.prefix,
        ...(args.cursor ? (args.reverse ? { end: args.cursor } : { startAfter: args.cursor }) : {}),
        limit: Math.min(args.limit || 1000, 1000),
        reverse: args.reverse || false
      }))
    ];
    return {
      items: entries.map(([, value]) => value),
      next_cursor: entries.length === Math.min(args.limit || 1000, 1000) ? entries.at(-1)[0] : null
    };
  },
  async costs(_object, tx, args) {
    const prefix = 'spent:account:self:';
    const from = args.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = args.to || new Date().toISOString().slice(0, 10);
    assert(
      /^\d{4}-\d{2}-\d{2}$/.test(from) &&
        /^\d{4}-\d{2}-\d{2}$/.test(to) &&
        Number.isFinite(Date.parse(from)) &&
        Number.isFinite(Date.parse(to)) &&
        Date.parse(to) >= Date.parse(from) &&
        Date.parse(to) - Date.parse(from) <= 366 * 86400000,
      'invalid_window',
      'Costs use UTC dates YYYY-MM-DD, at most 366 days'
    );
    const current = (await accountMoney(tx)).summaries.day;
    const rows = [
      ...(await tx.list({ prefix, start: `${prefix}${from}`, end: `${prefix}${to}~`, limit: 1000 })).values()
    ].filter(metric => metric.period?.length === 10 && metric.period !== current?.period);
    if (current && current.period >= from && current.period <= to) rows.push(current);
    return { items: rows.sort((a, b) => a.period.localeCompare(b.period)), from, to };
  },
  async get(_object, tx, args) {
    return (await tx.get(args.key)) || null;
  },
  async 'export-account'(_object, tx, _args) {
    return exportAccount(tx);
  }
});
