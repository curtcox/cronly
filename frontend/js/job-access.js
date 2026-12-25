/** Explicit, quoted server-as-device enrollment for one saved job. */
import { api, escapeHtml as e } from './api.js';
import { $, state, date, notify, refreshHeader, approvalLink } from './workspace.js';
import { review } from './review.js';

const retries = new Map();
// devicebasedauth.org: only model calls through the owner's provider links (ai actions).
const sites = [
  { aud: 'hashbin.org', action: 'hashbin:content:write' },
  { aud: 'subetha.us', action: 'subetha:publish' },
  { aud: 'devicebasedauth.org', action: 'dba:models:invoke', resources: 'claude/claude-haiku-*' }
];
// Any other site registered at devicebasedauth.org; the owner names it.
const OTHER = sites.length;
const ATTENTION_STATUSES = ['starting', 'denied', 'expired', 'needs_reapproval', 'retiring', 'needs_attention'];
const APPROVAL_FALLBACK = 'Approval address refused. Reload the job status before continuing.';
const base = name => `/api/jobs/${encodeURIComponent(name)}/dba`;

function siteFieldset({ aud, action, resources }, index) {
  return `<fieldset>
    <legend><label class="check"><input type="checkbox" name="site" value="${index}">${aud}</label></legend>
    <label>Actions for ${aud}<input name="actions_${index}" value="${action}" placeholder="Comma-separated explicit actions"></label>
    <label>Resources for ${aud} (optional)<input name="resources_${index}" value="${e(resources || '')}"
      placeholder="Comma-separated resources; blank allows any for these actions"></label>
    <label>Monthly budget for ${aud} / µ$<input name="budget_${index}" type="number" min="0" step="1" max="9007199254740991" value="1000000" required></label>
  </fieldset>`;
}

function otherFieldset() {
  return `<fieldset>
    <legend><label class="check"><input type="checkbox" name="site" value="${OTHER}">Another site</label></legend>
    <label>Site registered at devicebasedauth.org<input name="aud_${OTHER}" placeholder="tasks.example.com" maxlength="253"
      autocapitalize="none" spellcheck="false"></label>
    <label>Actions for the other site<input name="actions_${OTHER}" placeholder="Comma-separated explicit actions"></label>
    <label>Resources for the other site (optional)<input name="resources_${OTHER}"
      placeholder="Comma-separated resources; blank allows any for these actions"></label>
    <label>Monthly budget for the other site / µ$<input name="budget_${OTHER}" type="number" min="0" step="1"
      max="9007199254740991" value="1000000" required></label>
  </fieldset>`;
}

function form() {
  return `<form id="job-access-form">
    <p>Give this job access to selected sites. Approve its device key on devicebasedauth.org after reviewing these limits.</p>
    ${sites.map(siteFieldset).join('')}
    ${otherFieldset()}
    <label>Credential lifetime / hours<input name="hours" type="number" min="1" max="720" step="1" value="720" required></label>
    <button>Review job access</button>
  </form>`;
}

function activeControls(name, value) {
  const pending = value.status === 'pending' || value.status === 'approved';
  const needsRenew = value.status === 'active' && (value.maintenance_paused || value.renew_at <= Date.now());
  const canRetryStart = value.status === 'starting' && retries.has(`${name}:start`);
  const attention = ATTENTION_STATUSES.includes(value.status)
    ? `<p class="note">Access may need reapproval or cleanup. A retained key remains until ${e(date(value.retained_until))} ` +
      'unless upstream revocation is confirmed. Removal stops local access first; needs attention means upstream cleanup is not confirmed.</p>'
    : '';
  return `<p class="note">Enabled jobs renew automatically at two-thirds of the credential lifetime, within the job and
      authorizing credential budgets. Disabling stops renewal; deletion or unlinking stops access and schedules cleanup.</p>
    ${value.approval_url ? `<p>${approvalLink(value.approval_url, APPROVAL_FALLBACK)}</p>` : ''}
    <div class="form-actions">
      ${pending ? '<button data-job-access="finish">Review approval check</button>' : ''}
      ${needsRenew ? `<button data-job-access="renew" data-operation-id="${e(value.maintenance_operation_id || '')}">Review renewal</button>` : ''}
      ${canRetryStart ? '<button data-job-access="start">Review setup retry</button>' : ''}
      <button class="secondary" data-job-access="remove">Review removal / cleanup</button>
    </div>
    ${attention}`;
}

function show(name, target, value) {
  if (!target?.isConnected || state.editing !== name) return;
  const p = state.deployment.prices;
  const off = value.status === 'off' || value.status === 'retired';
  const audiences = value.audiences
    ? `<p>Sites: ${value.audiences.map(e).join(', ')}<br>Expires: ${e(date(value.expires_at))}<br>Renewal: ${e(date(value.renew_at))}</p>`
    : '';
  target.innerHTML = `<h3>Job access</h3>
    <p class="note">
      Setup, each approval check and renewal cost ${e(p.change)} µ$ in Cronly, plus device verification when applicable.
      Devicebasedauth.org charges its own issue/renew fees; sibling requests use their normal prices.
      HTTP runs with a DBA template include ${e(p.dbaJobProof)} µ$ for proofs.
    </p>
    <p>Status: <strong>${e(value.status.replaceAll('_', ' '))}</strong>${value.maintenance_paused ? ' · Automatic maintenance paused' : ''}</p>
    ${audiences}
    ${off ? form() : activeControls(name, value)}
    <p class="note">
      In an HTTP action, use a whole Authorization header value such as <code>{{dba.hashbin.org}}</code>
      or <code>{{dba.subetha.us}}</code>, naming a site this job has access to. Keep its URL on that site's HTTPS origin.
      Credentials cannot be used in a URL, body or JavaScript.
      A model call (ai) action uses devicebasedauth.org access (<code>dba:models:invoke</code>, models as resources
      such as <code>claude/claude-haiku-*</code>), and a Claude agent session the same action with the agent as
      resource (<code>claude-agents/agent_…</code>); the model is paid by your provider link and DBA's broker fee
      counts against that budget.
    </p>`;
}

/** Reads once per explicit editor opening; approval is never polled in the background. */
export async function loadJobAccess(name, target = $('#job-access')) {
  try {
    const value = await api(base(name));
    show(name, target, value);
  } catch (error) {
    if (target?.isConnected && state.editing === name) target.textContent = `Job access: ${error.message}`;
  }
}

async function requestReview(name, operation, body, operationId) {
  const target = $('#job-access');
  const key = `${name}:${operation}`;
  const saved = retries.get(key);
  const input = saved?.body ?? body;
  const path = `${base(name)}${['start', 'remove'].includes(operation) ? '' : `/${operation}`}`;
  const method = operation === 'remove' ? 'DELETE' : 'POST';
  const quote = await api(`${path}?dry_run=1`, method, input);
  if (!target?.isConnected || state.editing !== name) return;
  const id = saved?.id || operationId || crypto.randomUUID();
  review('Review job access', quote.quote_microdollars || 0, input || quote, async () => {
    retries.set(key, { id, body: input });
    try {
      const value = await api(path, method, input, id);
      retries.delete(key);
      if (operation === 'remove') {
        for (const suffix of ['start', 'finish', 'renew']) retries.delete(`${name}:${suffix}`);
      }
      show(name, target, value);
      await refreshHeader();
      notify('Job access updated.');
    } catch (error) {
      await loadJobAccess(name, target);
      await refreshHeader();
      throw error;
    }
  });
}

/** Build only explicit per-site actions, optional resources and integer micro-dollar budgets. */
export async function submitJobAccess(formElement) {
  const data = new FormData(formElement);
  const chosen = data.getAll('site').map(Number);
  if (!chosen.length) throw new Error('Choose at least one site.');
  const audienceOf = index => {
    if (index !== OTHER) return sites[index].aud;
    const name = String(data.get(`aud_${OTHER}`) || '').trim().toLowerCase();
    if (!name) throw new Error('Name the other site, such as tasks.example.com.');
    return name;
  };
  const list = key =>
    String(data.get(key) || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean);
  const grants = chosen.map(index => {
    const budget = Number(data.get(`budget_${index}`));
    const actions = list(`actions_${index}`);
    const resources = list(`resources_${index}`);
    if (!Number.isSafeInteger(budget) || budget < 0 || !actions.length) {
      throw new Error('Use explicit actions and a nonnegative monthly budget in whole µ$.');
    }
    return {
      actions,
      ...(resources.length ? { resources } : {}),
      limits: { spend_usd_per_month: budget / 1000000 }
    };
  });
  await requestReview(state.editing, 'start', {
    access: {
      aud: chosen.map(audienceOf),
      grants,
      lifetime_seconds: Number(data.get('hours')) * 3600
    }
  });
}

/** Every mutation goes through a separate quote and confirmation. */
export async function jobAccessClick(button) {
  if (!button.dataset.jobAccess) return false;
  await requestReview(state.editing, button.dataset.jobAccess, undefined, button.dataset.operationId);
  return true;
}
