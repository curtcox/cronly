/**
 * Shared workspace state and helpers for the workspace modules. Values that pages read and
 * replace (the loaded config, account, forecast and deployment settings, the definition being
 * edited) live on one exported object, because importers cannot reassign a module's `let`.
 */
import { api, escapeHtml as e, dollars as usd } from './api.js';

export const $ = selector => document.querySelector(selector);
export const content = $('#content');
/**
 * What the workspace knows. The first four are set while signing in, before any page renders.
 * @type {{
 *   config: any, account: any, forecast: any, deployment: any,
 *   editing: any, runsQuery: string, renderVersion: number, [extra: string]: any
 * }}
 */
export const state = {
  config: undefined,
  account: undefined,
  forecast: undefined,
  deployment: undefined,
  editing: null,
  runsQuery: '',
  renderVersion: 0
};
export const currentPage = () => location.hash.slice(1) || 'dashboard';
let renderer = async () => {};
/** Registers the page renderer, so modules can re-render without importing app.js (no cycle). */
export function setRenderer(fn) {
  renderer = fn;
}
/** Re-renders the current workspace page. */
export const render = () => renderer();
export const date = value => (value ? new Date(value).toLocaleString() : '—');
export const json = value => e(JSON.stringify(value, null, 2));

export function notify(message, error = false) {
  $('#notice').hidden = false;
  $('#notice').className = `notice${error ? ' error' : ''}`;
  $('#notice').textContent = message;
}

export function clearNotice() {
  $('#notice').hidden = true;
}

export function empty(message) {
  return `<p class="empty">${e(message)}</p>`;
}

export function table(headers, rows) {
  const head = headers.map(h => `<th>${e(h)}</th>`).join('');
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

export function runRows(runs) {
  return runs.map(
    run => `<tr>
      <td><button class="secondary" data-run-detail="${e(run.id)}">${e(run.job)}</button><br><span class="small muted">${e(date(run.created_at))}</span></td>
      <td><span class="tag ${e(run.status)}">${e(run.status)}</span></td>
      <td>${e(usd(run.cost_microdollars || 0))}</td>
    </tr>`
  );
}

export function upcomingTable(items) {
  const rows = items.map(
    item =>
      `<tr><td>${e(item.job)}</td><td>${e(date(item.scheduled_at))}</td><td>${e(usd(item.price_microdollars))}</td></tr>`
  );
  return table(['Job', 'Scheduled for', 'Maximum price'], rows);
}

/** Formats a validated devicebasedauth.org enrollment approval link, or a refusal note. */
export function approvalLink(value, fallback = 'Approval address refused. Reload this page before continuing.') {
  try {
    const url = new URL(value);
    const issuer = new URL(state.deployment.dba_issuer);
    const local =
      state.deployment.local &&
      issuer.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname);
    if (
      url.origin === issuer.origin &&
      !url.username &&
      !url.password &&
      (issuer.protocol === 'https:' || local) &&
      url.pathname === '/approve.html' &&
      url.hash.startsWith('#enr_')
    ) {
      return `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">Open devicebasedauth.org approval</a>`;
    }
  } catch {
    /* An unexpected address never becomes a clickable link. */
  }
  return fallback;
}

export async function refreshHeader() {
  [state.account, state.forecast, { config: state.config }] = await Promise.all([
    api('/api/account'),
    api('/api/projection'),
    api('/api/config')
  ]);
  const days = state.forecast.runway_days;
  const balancePaused = Object.values(state.account.job_runtime || {}).some(j => j.paused === 'insufficient_balance');
  const runway = !state.forecast.daily_microdollars
    ? 'No scheduled spend at the current settings'
    : state.forecast.more_than_a_year
      ? 'Actions run for more than a year'
      : `Actions run until ${new Date(state.forecast.runs_until).toLocaleDateString()}`;
  const stripClass =
    balancePaused || (days !== null && days < 1) ? ' red' : days !== null && days < 7 ? ' amber' : '';
  $('#account-strip').hidden = false;
  $('#account-strip').className = `account-strip${stripClass}`;
  $('#account-strip').innerHTML =
    `<strong>Balance ${e(usd(state.account.balance_microdollars))}</strong>` +
    `<span>${e(runway)}${balancePaused ? ' · A job is paused for balance' : ''}</span>` +
    `<span class="small">Held ${e(usd(state.account.held_microdollars))}</span>` +
    '<a href="#account">Add credit →</a>';
}

export function download(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
