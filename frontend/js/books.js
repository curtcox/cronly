/** Public books page: renders monthly totals and operating reserve target from /api/books. */
import { escapeHtml as e, dollars as usd } from './api.js';

const percent = share => (share === null || share === undefined ? '—' : `${Math.round(share * 100)}%`);

function renderTable(headers, rows) {
  const head = headers.map(h => `<th>${e(h)}</th>`).join('');
  const body = rows.map(cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('');
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

async function main() {
  const monthsTarget = /** @type {HTMLElement} */ (document.querySelector('#months'));
  const reserveTarget = /** @type {HTMLElement} */ (document.querySelector('#reserve'));
  let books;
  try {
    const response = await fetch('/api/books');
    if (!response.ok) throw new Error(`the service answered ${response.status}`);
    books = await response.json();
  } catch (error) {
    monthsTarget.innerHTML = `<p class="notice error">The books could not be loaded: ${e(error.message)}</p>`;
    return;
  }

  if (books.months.length) {
    const rows = [...books.months].reverse().map(month => [
      e(month.period),
      e(usd(month.revenue_microdollars)),
      e(usd(month.revenue_kept_microdollars)),
      e(usd(month.metered_costs_microdollars)),
      e(String(month.days_measured)),
      e(usd(month.fixed_costs_microdollars)),
      e(usd(month.surplus_microdollars)),
      e(percent(month.margin))
    ]);
    monthsTarget.innerHTML = renderTable(
      ['Month', 'Revenue', 'Kept after refunds', 'Measured costs', 'Days measured', 'Fixed costs', 'Surplus', 'Margin'],
      rows
    );
  } else {
    monthsTarget.innerHTML = '<p class="muted">Nothing recorded yet.</p>';
  }

  const { reserve } = books;
  const heldText = reserve.held
    ? `${usd(reserve.held.microdollars)}, confirmed ${reserve.held.confirmed_on}`
    : 'Not confirmed yet';
  reserveTarget.innerHTML = renderTable(
    ['Part', 'Amount'],
    [
      ['Twelve months of own fixed costs (domain)', e(usd(reserve.fixed_costs_12_months_microdollars))],
      ['Prepaid obligations (upper bound from revenue)', e(usd(reserve.prepaid_obligations_microdollars))],
      ['Chargebacks (kept in tally)', e(usd(reserve.chargeback_buffer_microdollars))],
      ['Incidents and bill spikes (one year’s loss budget)', e(usd(reserve.incident_buffer_microdollars))],
      ['<strong>Target</strong>', `<strong>${e(usd(reserve.target_microdollars))}</strong>`],
      ['Held', e(heldText)]
    ]
  );
}

main();
