/**
 * Monthly aggregate totals behind GET /api/books (src/services/books.js), kept by SafetyDO
 * beside the daily cost reports. Totals only: no account, credential or payment id reaches it.
 */
const monthKey = period => `books:${period}`;

async function updateMonth(tx, period, apply) {
  const row = (await tx.get(monthKey(period))) ?? { revenue_microdollars: 0, cost_days: {} };
  apply(row);
  await tx.put(monthKey(period), row);
}

/** Add one tally settlement's accepted amount to the UTC month it settled in. */
export async function addBooksRevenue(tx, { amount }, now = Date.now()) {
  if (!Number.isSafeInteger(amount) || amount <= 0) return {};
  const period = new Date(now).toISOString().slice(0, 7);
  await updateMonth(tx, period, row => {
    row.revenue_microdollars += amount;
  });
  return {};
}

/**
 * Record one UTC day's measured infrastructure cost; re-measuring replaces that day.
 * @param {any} tx
 * @param {{ day?: string, observed_microdollars?: number }} [report]
 */
export async function addBooksDay(tx, { day = '', observed_microdollars: cost = NaN } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(cost) || cost < 0) return;
  await updateMonth(tx, day.slice(0, 7), row => {
    row.cost_days[day.slice(8)] = cost;
  });
}

/** Return the newest `limit` monthly rows, sorted oldest first. */
export async function listBooks(tx, { limit = 12 } = {}) {
  const bounded = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 24) : 12;
  const rows = await tx.list({ prefix: 'books:', reverse: true, limit: bounded });
  const months = [...rows]
    .map(([key, row]) => {
      const days = Object.values(row.cost_days || {});
      return {
        period: key.slice('books:'.length),
        revenue_microdollars: row.revenue_microdollars || 0,
        metered_costs_microdollars: days.reduce((sum, value) => sum + value, 0),
        days_measured: days.length
      };
    })
    .sort((a, b) => a.period.localeCompare(b.period));
  return { months };
}
