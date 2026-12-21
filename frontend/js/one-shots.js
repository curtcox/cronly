/** Future single runs: explicit price/time review, no background polling or implicit apply. */
import { api, escapeHtml as e, dollars as usd } from './api.js';
import { $, date, notify, render, state } from './workspace.js';
import { review, reviewed } from './review.js';

function oneShotRow(row) {
  const reason = row.reason ? ` · ${e(row.reason)}` : '';
  const cancelButton =
    row.state === 'scheduled'
      ? `<button type="button" class="secondary" data-cancel-once="${e(row.id)}">Review cancellation</button>`
      : '';
  const detailButton = row.run_id
    ? `<button type="button" class="secondary" data-run-detail="${e(row.run_id)}">Run detail</button>`
    : '';
  return `<li>
    <div>
      <strong>${e(date(row.at))}</strong><br>
      <span class="small">${e(row.state)}${reason}<br>${e(row.id)}</span>
    </div>
    <div>${cancelButton}${detailButton}</div>
  </li>`;
}

export async function loadOneShots(name) {
  const target = $('#one-shots');
  if (!target) return;
  const result = await api(`/api/jobs/${encodeURIComponent(name)}/once`);
  if (!target.isConnected || state.editing !== name) return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const listHtml = result.items.length
    ? `<ul class="list">${result.items.map(oneShotRow).join('')}</ul>`
    : '<p>No retained one-shots.</p>';
  const fee = state.deployment.prices.oneShot;
  target.innerHTML = `<h3>Run once later</h3>
    <p>Choose a future time within 30 days. Scheduling and cancellation each cost ${e(fee)} µ$;
      execution is separately prepaid when due, capped at the quote you review. Editing the job or action refuses
      the run. Normal budgets and rate limits apply.</p>
    <form id="one-shot-form">
      <label>Time in your browser’s time zone (${e(zone)})<input name="at" type="datetime-local" step="1" required></label>
      <label>Input / JSON<textarea name="input" rows="3">{}</textarea></label>
      <p class="note">Do not include secrets. Use the saved action’s secret references. A one-shot has no automatic action retries.</p>
      <button type="submit">Review one-shot</button>
    </form>
    <h4>Pending and retained one-shots</h4>
    ${listHtml}
    <p class="note">Dispatching means it may already run. A failed cancellation is not confirmation it stopped. Refresh this job to read current state.</p>`;
}

export async function scheduleOneShot(form) {
  const name = state.editing;
  const at = new Date(form.elements.at.value);
  if (!Number.isFinite(at.getTime())) throw new Error('Choose a valid time.');
  const input = JSON.parse(form.elements.input.value);
  const body = { at: at.toISOString(), input };
  const path = `/api/jobs/${encodeURIComponent(name)}/once`;
  const quote = await api(`${path}?dry_run=1`, 'POST', body);
  if (!form.isConnected || state.editing !== name) return;
  const idempotency = crypto.randomUUID();
  review(
    'Review one-shot',
    quote.quote_microdollars,
    {
      local_time: at.toLocaleString(),
      utc: body.at,
      execution_limit_microdollars: quote.execution_quote_microdollars,
      note: 'Execution is separately prepaid when due. Cancellation may be too late once dispatch starts.',
      input
    },
    async () => {
      const payload = {
        ...body,
        definition_hash: quote.definition_hash,
        execution_limit_microdollars: quote.execution_quote_microdollars
      };
      const result = await api(path, 'POST', payload, idempotency);
      await render();
      notify(`One-shot scheduled. Charged ${usd(result.cost_microdollars)}. Execution is separate.`);
    },
    'Schedule once'
  );
}

export async function cancelOneShot(button) {
  const name = state.editing;
  await reviewed(
    `/api/jobs/${encodeURIComponent(name)}/once/${encodeURIComponent(button.dataset.cancelOnce)}`,
    'DELETE',
    {},
    async () => {
      await render();
      notify('One-shot cancelled.');
    },
    () => button.isConnected && state.editing === name
  );
}
