/** Prose access (devicebasedauth.org B13): the one credential prose uses to call DBA's Claude broker. */
import { api, escapeHtml as e } from './api.js';
import { $, state, date, notify, refreshHeader } from './workspace.js';
import { review } from './review.js';

function approvalLink(value) {
  try {
    const url = new URL(value); const issuer = new URL(state.deployment.dba_issuer);
    const local = state.deployment.local && issuer.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(issuer.hostname);
    if (url.origin === issuer.origin && !url.username && !url.password && (issuer.protocol === 'https:' || local) && url.pathname === '/approve.html' && url.hash.startsWith('#enr_')) return `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">Open devicebasedauth.org approval</a>`;
  } catch { /* An unexpected address never becomes a clickable link. */ }
  return 'Approval address refused. Reload this page before continuing.';
}
const setupForm = () => `<form id="prose-access-form"><label>Monthly budget on devicebasedauth.org / USD<input name="budget" type="number" min="0.01" max="100" step="0.01" value="1" required></label><label>Who pays the model<select name="payers"><option value="link">My own provider link (Anthropic, Vertex AI or Foundry)</option><option value="link,balance">My link, else my devicebasedauth.org balance</option><option value="balance">My devicebasedauth.org balance</option></select></label><button>Review prose setup</button></form>`;

function show(target, value) {
  if (!target?.isConnected) return;
  const p = state.deployment.prices;
  const off = ['off', 'denied', 'expired', 'needs_reapproval'].includes(value.status);
  target.innerHTML = `<h2>Prose access</h2><p class="note">Prose runs through devicebasedauth.org's Claude broker with a credential you approve there, limited to the prose model, its read-only tools and a monthly budget. Cronly holds no model key: each prose request costs a flat ${e(p.proseBase)} µ$ here, and the model and devicebasedauth.org's broker fee are paid by your link or devicebasedauth.org balance. Setup, the approval check and renewal cost ${e(p.dbaJob)} µ$ each.</p><p>Status: <strong>${e(value.status.replaceAll('_', ' '))}</strong></p>${value.expires_at ? `<p>Expires: ${e(date(value.expires_at))}<br>Renew after: ${e(date(value.renew_at))}</p>` : ''}${off ? setupForm() : `${value.approval_url ? `<p>${approvalLink(value.approval_url)}</p>` : ''}<div class="form-actions">${value.status === 'pending' ? '<button data-prose-access="finish">Review approval check</button>' : ''}${value.status === 'active' ? '<button data-prose-access="renew">Review renewal</button>' : ''}<button class="secondary" data-prose-access="remove">Remove prose access</button></div>`}`;
}

/** Read once when the Ask page opens; approval is never polled in the background. */
export async function loadProseAccess(target = $('#prose-access')) {
  try { show(target, await api('/api/prose/access')); }
  catch (error) { if (target?.isConnected) target.textContent = `Prose access: ${error.message}`; }
}

async function request(operation, body) {
  const target = $('#prose-access');
  const path = operation === 'start' || operation === 'remove' ? '/api/prose/access' : `/api/prose/access/${operation}`;
  const method = operation === 'remove' ? 'DELETE' : 'POST';
  const id = crypto.randomUUID();
  const run = async () => {
    const result = await api(path, method, body, id);
    show(target, result);
    if (operation === 'start' && result.approval_url) notify('Approve prose access on devicebasedauth.org, then check the approval here.');
    if (operation === 'remove') notify(result.revoked ? 'Prose access removed and its credential revoked.' : 'Prose access removed.');
    await refreshHeader();
  };
  if (operation === 'remove') return run();
  const quote = await api(`${path}?dry_run=1`, method, body);
  if (target?.isConnected) review('Review prose access', quote.quote_microdollars || 0, body || quote, run);
}

/** Handles prose-access buttons; true when the click was one of them. */
export async function proseAccessClick(button) {
  const operation = button.dataset.proseAccess;
  if (!operation) return false;
  await request(operation);
  return true;
}

export async function submitProseAccess(form) {
  const fields = Object.fromEntries(new FormData(form));
  await request('start', { budget_usd_per_month: Number(fields.budget), payers: fields.payers.split(',') });
}
