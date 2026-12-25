/** Dashboard, Ask and Account pages. */
import { api, getDevice, escapeHtml as e, dollars as usd } from './api.js';
import { $, content, state, currentPage, date, json, empty, table, runRows, upcomingTable, refreshHeader } from './workspace.js';
import { reviewed } from './review.js';
import { dbaLink, dbaSection } from './dba.js';
import { deviceSummary } from './device.js';
import { loadProseAccess } from './prose-access.js';

const KEY_SCOPES = ['account:read', 'read', 'run', 'change', 'prose', 'secrets:write'];
// What a device session (cronly:session) never reaches: ACCOUNT_SESSION routes.
const ACCOUNT_SESSION_NOTE =
  'Signed in with a device key: create and revoke API keys, and change the devicebasedauth.org link, from a regular sign-in.';

/** Without money the dashboard still opens; any other failure says what went wrong. */
function runsUnavailable(error) {
  return error.status === 402 || error.code === 'dba_link_required'
    ? { items: [], note: 'Unfiltered cross-job run scans are metered. Add money in tally or filter by a single job in Runs (free).' }
    : { items: [], note: `Run history could not be loaded: ${error.message}` };
}

export async function dashboard() {
  const hasJobs =
    Object.keys(state.config.jobs || {}).length > 0 || Object.keys(state.account.job_runtime || {}).length > 0;
  const [upcoming, runs] = await Promise.all([
    api('/api/upcoming?limit=10'),
    hasJobs ? api('/api/runs').catch(runsUnavailable) : Promise.resolve({ items: [] })
  ]);
  if (currentPage() !== 'dashboard') return;
  const pausedJobs = Object.entries(state.config.jobs)
    .filter(([name, job]) => !job.enabled || state.account.job_runtime?.[name]?.paused)
    .map(([name]) => `<p><span class="tag paused">${e(state.account.job_runtime?.[name]?.paused || 'disabled')}</span> ${e(name)}</p>`)
    .join('');
  const upcomingHtml = upcoming.items.length
    ? upcomingTable(upcoming.items)
    : empty('No scheduled jobs yet. Create an action, then give it a schedule.');
  const runsHtml = runs.items.length
    ? table(['Job / time', 'Outcome', 'Charge'], runRows(runs.items.slice(0, 10)))
    : empty(runs.note || 'Your run history will appear here.');
  content.innerHTML = `<div class="row-header">
      <div><p class="eyebrow">Your schedules, at a glance</p><h1 class="app-title">Dashboard</h1></div>
      <a href="#jobs" class="button">Create a job</a>
    </div>
    <div class="cards">
      <div class="card"><p class="note">Spent today</p><div class="metric">${e(usd(state.account.spent_today_microdollars))}</div></div>
      <div class="card"><p class="note">Spent this month</p><div class="metric">${e(usd(state.account.spent_month_microdollars))}</div></div>
      <div class="card"><p class="note">Projected / 30 days</p><div class="metric">${e(usd(state.forecast.monthly_microdollars))}</div></div>
    </div>
    <div class="grid">
      <section class="panel"><h2>Next on the schedule</h2>${upcomingHtml}<a href="#upcoming">See upcoming →</a></section>
      <section class="panel"><h2>Recent runs</h2>${runsHtml}<a href="#runs">All runs →</a></section>
    </div>
    <section class="section">
      <h2>Paused & disabled</h2>
      ${pausedJobs || '<p class="muted">No disabled jobs. Balance and budget refusals appear in run history.</p>'}
    </section>`;
}

export async function askPage() {
  content.innerHTML = `<h1 class="app-title">Ask cronly</h1>
    <p class="muted">Questions are read-only. Changes become a proposal for a separate, billed application.</p>
    <section class="panel">
      <form id="ask-form">
        <label>What would you like to do?<textarea name="text" rows="5" required maxlength="4096"
          placeholder="What runs tonight? Or: move the report to 7am weekdays."></textarea></label>
        <label>Mode<select name="mode">
          <option value="ask">Ask about this account</option>
          <option value="change">Propose changes</option>
          <option value="to-cron">Translate prose to cron</option>
        </select></label>
        <label>Time zone<input name="timezone" value="UTC"></label>
        <button>Review maximum price</button>
      </form>
      <div id="ask-result" aria-live="polite"></div>
    </section>
    <section class="panel" id="prose-access" aria-live="polite"><p class="muted">Loading prose access…</p></section>`;
  await loadProseAccess();
}

function proposalResult(result) {
  const value = definition => (definition === null ? '<p class="muted">Not present</p>' : `<pre>${json(definition)}</pre>`);
  const changes = result.diff
    ? result.diff
        .map(
          change => `<section class="proposal-change">
            <h3>${e(change.operation[0].toUpperCase() + change.operation.slice(1))} ${e(change.kind)}/${e(change.name)}</h3>
            ${table(['Before', 'After'], [`<tr><td>${value(change.before)}</td><td>${value(change.after)}</td></tr>`])}
          </section>`
        )
        .join('')
    : `<pre>${json(result.operations)}</pre>`;
  const expiry = result.expires_at
    ? `<p class="note">Expires ${e(date(result.expires_at))}. Any account configuration change requires a new proposal.</p>`
    : '';
  const proposal = JSON.stringify({ id: result.id, quote_microdollars: result.quote_microdollars });
  const applyButton = result.operations.length
    ? `<button id="apply-proposal" data-proposal="${e(proposal)}">Review application · ${e(usd(result.quote_microdollars))}</button>`
    : '';
  return `<h2>Proposed changes</h2>
    <p>${e(result.explanation)}</p>
    ${result.operations.length ? changes : empty('No changes proposed.')}
    <p class="note">Prose charged ${e(usd(result.cost_microdollars))}. Application is a separate charge of ${e(usd(result.quote_microdollars))}.</p>
    ${expiry}
    ${applyButton}`;
}

export async function ask(form, fields) {
  const target = $('#ask-result');
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  try {
    await reviewed(
      `/api/prose/${fields.mode}`,
      'POST',
      { text: fields.text, timezone: fields.timezone },
      async result => {
        // Paid responses can arrive after navigation, including another Ask visit.
        if (target.isConnected) {
          target.innerHTML = result.operations
            ? proposalResult(result)
            : `<h2>Response</h2><pre>${json(result.answer || result)}</pre><p class="note">Charged ${e(usd(result.cost_microdollars))}</p>`;
        }
        await refreshHeader();
      },
      () => form.isConnected
    );
  } catch (error) {
    if (form.isConnected) throw error;
  } finally {
    button.disabled = false;
  }
}

function keyRow(key, device) {
  const expiry = key.revoked ? 'revoked' : `expires ${e(date(key.expires_at))}`;
  const revoke = key.revoked || device ? '' : `<button class="secondary" data-revoke-key="${e(key.id)}">Revoke</button>`;
  return `<li>
    <div>
      <strong>${e(key.name || key.id)}</strong><br>
      <span class="small">${e(key.scopes.join(', '))} · ${expiry}</span>
    </div>
    ${revoke}
  </li>`;
}

function keyFormSection(device) {
  if (device) return `<p class="note">${ACCOUNT_SESSION_NOTE}</p>`;
  const options = KEY_SCOPES.map(s => `<option value="${s}" ${s === 'read' ? 'selected' : ''}>${s}</option>`).join('');
  return `<form id="key-form">
      <label>Name<input name="name" maxlength="64" required></label>
      <label>Scopes<select name="scopes" multiple size="6">${options}</select></label>
      <p class="note">account:read allows balance summaries and the MCP balance tool. read also opens jobs, runs and configuration.</p>
      <label>Daily spend cap / µ$<input name="daily_spend_microdollars" type="number" min="0" placeholder="No additional cap"></label>
      <button>Review new key</button>
    </form>
    <div id="new-key-result"></div>`;
}

export async function accountPage() {
  const device = getDevice();
  const [keys, dba] = await Promise.all([api('/api/keys'), dbaLink()]);
  if (currentPage() !== 'account') return;
  const topupUrl = state.account.topup_url || 'https://tally.devicebasedauth.org/';
  const available = state.account.balance_microdollars - (state.account.held_microdollars || 0);
  const localDeposit = state.deployment.local
    ? `<form id="deposit-form">
        <label>Credit / USD<input name="amount" type="number" min="1" max="1000" step="1" value="5" required></label>
        <button>Review deposit</button>
      </form>
      <p class="note">Local mode: this adds development credit in the local tally without a payment.</p>`
    : '';
  const linkNote = state.account.tally_account
    ? ''
    : '<p class="note">Link a devicebasedauth.org account below first: it is the identity that pays.</p>';
  const deviceSection = device
    ? `<section class="section" id="this-device">
        <h2>This device</h2>
        <p>${deviceSummary(device)}</p>
        <p class="note">Signing out deletes this browser's key. To stop it everywhere at once, revoke the device at devicebasedauth.org.</p>
      </section>`
    : '';
  content.innerHTML = `<h1 class="app-title">Account</h1>
    <p class="muted">${e(state.account.id)}</p>
    <div class="grid">
      <section class="panel">
        <h2>Money</h2>
        <p>Your money is held in tally, the ledger shared by devicebasedauth.org services. Add money there and
          set aside an allowance for cronly. cronly draws on that allowance as you use it, and you can withdraw
          what is unused at any time.</p>
        <p>cronly allowance: <strong>${e(usd(available))}</strong></p>
        <a class="button" href="${e(topupUrl)}" rel="noopener">Add money in tally</a>
        ${localDeposit}
        ${linkNote}
        <h2>Account as code</h2>
        <button id="export-config" class="secondary">Export config JSON</button>
        <form id="config-form">
          <label>Import config JSON<textarea name="config" rows="6" required placeholder="Paste an exported account configuration"></textarea></label>
          <button>Review import diff</button>
        </form>
      </section>
      <section class="panel">
        <h2>API keys</h2>
        <p class="note">Shown only when created. Never put an API key in a public web page; use a job trigger token.</p>
        <ul class="list">${keys.items.map(key => keyRow(key, device)).join('')}</ul>
        ${keyFormSection(device)}
      </section>
    </div>
    ${deviceSection}
    <section class="section" id="sign-ins">
      <h2>Sign-ins</h2>
      <p>Signing in with devicebasedauth.org keeps a browser signed in for up to 12 hours. Left one open somewhere?</p>
      <button id="sign-out-everywhere" class="secondary">End every sign-in</button>
      <p class="note">Ends every devicebasedauth.org sign-in to this account at once. API keys and device keys keep working until you revoke them.</p>
    </section>
    ${dbaSection(dba, { device: !!device })}
    <section class="section">
      <h2>Statement</h2>
      <p>Payments, refunds and cronly settlements are on your <a href="${e(topupUrl)}" rel="noopener">tally statement</a>.
        Each run's charge is in run history.</p>
    </section>`;
}
