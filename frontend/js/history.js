/** Upcoming windows, run history and its export, and historical costs. */
import { api, escapeHtml as e, dollars as usd } from './api.js';
import {
  $,
  content,
  state,
  currentPage,
  date,
  notify,
  clearNotice,
  empty,
  table,
  runRows,
  upcomingTable,
  download
} from './workspace.js';

const RUN_STATUSES = ['success', 'failure', 'paused', 'expired', 'queued'];

function upcomingResults(result, from, to) {
  const items = result.items.length
    ? upcomingTable(result.items)
    : empty('No scheduled starts in this window.');
  const truncated = result.truncated
    ? ' · First 100 starts shown. The window maximum includes all starts; narrow the window to see more detail.'
    : '';
  return `<p class="note">${e(date(from))} to ${e(date(to))} (end excluded).</p>
    ${items}
    <p class="note">Window maximum ${e(usd(result.window_total_microdollars))} · Shown subtotal ${e(usd(result.subtotal_microdollars))}${truncated}</p>`;
}

function localDateTime(time) {
  const value = new Date(time);
  const pad = n => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

export async function upcomingPage() {
  const version = state.renderVersion;
  const from = Math.floor(Date.now() / 60000) * 60000;
  const to = from + 86400000;
  const query = new URLSearchParams({
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    limit: '100'
  });
  const result = await api(`/api/upcoming?${query}`);
  if (version !== state.renderVersion || currentPage() !== 'upcoming') return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  content.innerHTML = `<h1 class="app-title">Upcoming</h1>
    <p class="muted">Scheduled starts and maximum prices. Budgets may pause a job before it fires. Times use ${e(zone)}. Choose a window of at most 31 days.</p>
    <form id="upcoming-filter" class="inline">
      <label>From<input name="from" type="datetime-local" value="${e(localDateTime(from))}" required></label>
      <label>To<input name="to" type="datetime-local" value="${e(localDateTime(to))}" required></label>
      <button>Show window</button>
    </form>
    <section class="panel" id="upcoming-results" aria-live="polite">${upcomingResults(result, from, to)}</section>`;
}

export async function filterUpcoming(form, data) {
  const results = $('#upcoming-results');
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  clearNotice();
  try {
    const from = new Date(data.get('from')).getTime();
    const to = new Date(data.get('to')).getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 31 * 86400000) {
      throw new Error('Choose an end after the start and a window of at most 31 days.');
    }
    const query = new URLSearchParams({
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      limit: '100'
    });
    const result = await api(`/api/upcoming?${query}`);
    if (results.isConnected) results.innerHTML = upcomingResults(result, from, to);
  } catch (error) {
    if (results.isConnected) throw error;
  } finally {
    button.disabled = false;
  }
}

export async function runsPage(query = '') {
  state.runsQuery = query;
  const filters = new URLSearchParams(query);
  const result = await api(`/api/runs${query}`).catch(error => {
    if (!filters.get('job') && /insufficient_balance|dba_link_required/.test(error.message)) {
      return {
        items: [],
        summary: true,
        note: 'Unfiltered cross-job run scans are metered. Filter by a single job name above for a free read, or add money in tally.'
      };
    }
    throw error;
  });
  if (currentPage() !== 'runs') return;
  const statusOptions = RUN_STATUSES.map(
    s => `<option ${filters.get('status') === s ? 'selected' : ''}>${s}</option>`
  ).join('');
  const tableHtml = result.items.length
    ? table(['Job / time', 'Outcome', 'Charge'], runRows(result.items))
    : empty('No matching runs.');
  const olderButton = result.next_cursor
    ? `<button class="secondary" data-runs-cursor="${e(result.next_cursor)}">Older runs →</button>`
    : '';
  content.innerHTML = `<h1 class="app-title">Runs</h1>
    <p class="muted">30 days or 1,000 runs per job, whichever is fewer. Every excerpt is displayed as text. Date filters include the whole selected UTC day.</p>
    <form id="runs-filter" class="inline">
      <label>Job<input name="job" placeholder="Any job" value="${e(filters.get('job') || '')}"></label>
      <label>Outcome<select name="status"><option value="">Any outcome</option>${statusOptions}</select></label>
      <label>From<input name="from" type="date" value="${e((filters.get('from') || '').slice(0, 10))}"></label>
      <label>To<input name="to" type="date" value="${e((filters.get('to') || '').slice(0, 10))}"></label>
      <button>Filter</button>
      <button type="button" id="export-runs" class="secondary">${result.summary ? 'Export shown summaries' : 'Export job NDJSON'}</button>
    </form>
    <section class="panel">
      ${tableHtml}
      <p class="note">${result.summary ? e(result.note) : 'Full log page, at most 100 runs.'}</p>
      ${olderButton}
    </section>`;
}

function costTable(result) {
  const rows = result.items.map(
    item => `<tr><td>${e(item.name)}</td><td>${e(usd(item.cost_microdollars))}</td></tr>`
  );
  const tableHtml = result.items.length
    ? table([result.group, 'Spend'], rows)
    : empty('No spend in this date range.');
  return `<p class="note">${e(result.from)} through ${e(result.to)}, including both UTC days. Total ${e(usd(result.total_microdollars))}.</p>${tableHtml}`;
}

export async function costsPage() {
  const result = await api('/api/costs?group=day');
  if (currentPage() !== 'costs') return;
  const available = state.account.balance_microdollars - state.account.held_microdollars;
  const forecastRows = state.forecast.jobs.map(
    job =>
      `<tr><td>${e(job.job)}</td><td>${e(job.runs_30_days)}</td><td>${e(usd(job.daily_microdollars))}</td><td>${e(usd(job.monthly_microdollars))}</td></tr>`
  );
  content.innerHTML = `<h1 class="app-title">Costs</h1>
    <p class="muted">Integer micro-dollars. Forecasts use maximum configured prices.</p>
    <div class="cards">
      <div class="card"><p>Daily burn</p><div class="metric">${e(usd(state.forecast.daily_microdollars))}</div></div>
      <div class="card"><p>Next 30 days</p><div class="metric">${e(usd(state.forecast.monthly_microdollars))}</div></div>
      <div class="card"><p>Available credit</p><div class="metric">${e(usd(available))}</div></div>
    </div>
    <div class="grid">
      <section class="panel">
        <h2>Past spend</h2>
        <form id="costs-filter" class="inline">
          <label>Group<select name="group"><option>day</option><option>job</option><option>action</option></select></label>
          <label>From / UTC<input name="from" type="date" value="${e(result.from)}" required></label>
          <label>To / UTC<input name="to" type="date" value="${e(result.to)}" required></label>
          <button>Show spend</button>
        </form>
        <div id="costs-results">${costTable(result)}</div>
      </section>
      <section class="panel">
        <h2>Projection by job</h2>
        ${table(['Job', 'Runs / 30 days', 'Daily max', '30-day max'], forecastRows)}
        <p class="note">${e(state.forecast.estimate)}</p>
      </section>
    </div>`;
}

export async function filterCosts(form, data) {
  const results = $('#costs-results');
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  clearNotice();
  try {
    const result = await api(`/api/costs?${new URLSearchParams(data)}`);
    if (results.isConnected) results.innerHTML = costTable(result);
  } catch (error) {
    if (results.isConnected) throw error;
  } finally {
    button.disabled = false;
  }
}

export async function exportRuns(button) {
  button.disabled = true;
  try {
    const query = new URLSearchParams(state.runsQuery);
    // Export the matching job history from its beginning, even from an older
    // visible page. Global history remains an explicitly labelled summary.
    query.delete('cursor');
    query.delete('before');
    const lines = [];
    const cursors = new Set();
    let summary;
    for (;;) {
      const result = await api(`/api/runs?${query}`);
      lines.push(...result.items.map(run => JSON.stringify(run)));
      summary = result.summary;
      if (summary || !result.next_cursor) break;
      if (cursors.has(result.next_cursor)) {
        throw new Error('Export could not advance through run history. Please try again.');
      }
      cursors.add(result.next_cursor);
      query.set('cursor', result.next_cursor);
    }
    download('cronly-runs.ndjson', lines.length ? lines.join('\n') + '\n' : '', 'application/x-ndjson');
    notify(`Exported ${lines.length} ${summary ? 'run summaries' : 'runs'}.`);
  } finally {
    button.disabled = false;
  }
}
