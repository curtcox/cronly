/** Jobs, actions, variables and secrets: lists, edit forms, cron previews and derived run maxima. */
import { api, escapeHtml as e, dollars as usd } from './api.js';
import { Cron } from '../vendor/croner.js';
import { CRON_OPTIONS } from './cron-options.js';
import { $, content, state, date, empty, refreshHeader } from './workspace.js';
import { reviewed } from './review.js';
import { loadJobAccess } from './job-access.js';
import { loadOneShots } from './one-shots.js';
import { definitionForm } from './definition-forms.js';

const ownOr = (map, key, fallback) => (Object.hasOwn(map || {}, key) ? map[key] : fallback);

function jobStatusLabel(job, runtime) {
  if (!job.enabled) return 'Disabled';
  if (runtime.paused) return `Paused: ${runtime.paused.replaceAll('_', ' ')}`;
  return job.cron ? 'Scheduled' : 'On demand / webhook only';
}

function jobSummary(name, job) {
  const runtime = ownOr(state.account.job_runtime, name, {});
  const daily = ownOr(state.account.spend_today_by_job, name, 0);
  const monthly = ownOr(state.account.spend_by_job, name, 0);
  const status = jobStatusLabel(job, runtime);
  const next = job.enabled && !runtime.paused ? runtime.next_fire : null;
  const skipped = runtime.last_skip
    ? `Skipped ${e(date(runtime.last_skip.scheduled_at))}: ${e(runtime.last_skip.code.replaceAll('_', ' '))}<br>`
    : '';
  const forecast = state.forecast.jobs.find(item => item.job === name)?.monthly_microdollars || 0;
  const dayCap = job.budget.day == null ? 'no daily cap' : e(usd(job.budget.day));
  const monthCap = job.budget.month == null ? 'no monthly cap' : e(usd(job.budget.month));
  return `<p class="small">
    <span class="tag ${!job.enabled || runtime.paused ? 'paused' : ''}">${e(status)}</span><br>
    ${e(job.cron ? window.cronstrue.toString(job.cron) : 'Manual and webhook only')} · ${e(job.timezone)}<br>
    Next: ${e(date(next))} · Last: ${e(runtime.last_outcome || '—')}<br>
    ${skipped}
    30-day max: ${e(usd(forecast))}<br>
    Today: ${e(usd(daily))} / ${dayCap}<br>
    This month: ${e(usd(monthly))} / ${monthCap}
  </p>`;
}

function listSubtitle(kind, value) {
  if (kind === 'secrets') return `Fingerprint ${value.fingerprint}`;
  if (kind === 'variables') return value;
  if (kind === 'actions') return value.type;
  return value.cron || 'On demand / webhook only';
}

function definitionList(kind) {
  const items = Object.entries(state.config[kind]);
  if (!items.length) return empty(`No ${kind} yet.`);
  const rows = items.map(([name, value]) => {
    const jobControls = kind === 'jobs'
      ? `<button data-run="${e(name)}">Run</button><button class="secondary" data-toggle="${e(name)}">${value.enabled ? 'Pause' : 'Resume'}</button>`
      : '';
    return `<li>
      <div>
        <span class="list-title">${e(name)}</span><br>
        <span class="small muted">${e(listSubtitle(kind, value))}</span>
        ${kind === 'jobs' ? jobSummary(name, value) : ''}
      </div>
      <div class="inline">
        <button class="secondary" data-edit="${e(name)}">Edit</button>
        ${jobControls}
        <button class="secondary" data-delete="${e(name)}">Delete</button>
      </div>
    </li>`;
  });
  return `<ul class="list">${rows.join('')}</ul>`;
}

function jobAuthority(job) {
  if (!job || (Object.hasOwn(job, 'creator_key_id') && job.creator_key_id === null)) return '';
  const unknown = !job.creator_key_id;
  const summary = unknown
    ? 'This legacy job has no recorded authorizing credential. ' +
      'Unattended runs and credential renewals pause until it is adopted or saved with a fresh scoped credential.'
    : `Authorized by credential ${e(job.creator_key_id)}. Its expiry, revocation and spending caps apply to unattended work.`;
  const controls = state.device
    ? '<p class="note">Use your account sign-in to adopt this job.</p>'
    : '<button class="secondary" id="adopt-job">Review account adoption</button>' +
      '<p class="note">Adoption explicitly makes the account responsible for future runs, within the job budget and balance.</p>';
  return `<div class="section"><h3>Unattended authority</h3><p>${summary}</p>${controls}</div>`;
}

export function cronPreview() {
  if (!$('#job-cron')) return;
  try {
    const expression = $('#job-cron').value.trim();
    const zone = $('#job-timezone').value;
    if (!expression) {
      $('#cron-preview').textContent = 'On demand and webhook triggers only.';
      return;
    }
    if (expression.split(/\s+/).length !== 5) throw new Error('Use a five-field cron expression.');
    const cron = new Cron(expression, { ...CRON_OPTIONS, timezone: zone });
    const runs = cron
      .nextRuns(5)
      .map(d => `<li>${e(d.toLocaleString(undefined, { timeZone: zone, timeZoneName: 'short' }))}</li>`)
      .join('');
    $('#cron-preview').innerHTML = `<strong>${e(window.cronstrue.toString(expression))}</strong><ul>${runs}</ul>`;
  } catch (error) {
    $('#cron-preview').textContent = error.message;
  }
}

function renderJobTranslation(input, result) {
  const alternatives = result.alternatives.length
    ? `<h4>Alternatives</h4><ul>${result.alternatives.map(alt => `<li>${e(alt)}</li>`).join('')}</ul>`
    : '';
  const fires = result.next_fires
    .map(time => `<li>${e(new Date(time).toLocaleString(undefined, { timeZone: result.timezone, timeZoneName: 'short' }))}</li>`)
    .join('');
  const payload = JSON.stringify({ cron: result.cron, timezone: result.timezone });
  return `<h3>Translated schedule</h3>
    <p>${e(input.text)}</p>
    <pre>${e(result.cron)}</pre>
    <p>${e(result.explanation)} · ${e(result.timezone)}</p>
    <p class="note">Model confidence: ${e(Math.round(result.confidence * 100))}%. Review any ambiguity before using this schedule.</p>
    ${alternatives}
    <h4>Next five fires / ${e(result.timezone)}</h4>
    <ul>${fires}</ul>
    <p class="note">Translation charged ${e(usd(result.cost_microdollars))}. Using this schedule only updates the draft; saving is a separate billed change.</p>
    <button type="button" id="use-job-translation" class="secondary" data-translation="${e(payload)}">Use this schedule in the draft</button>`;
}

export async function translateJob(button) {
  const form = button.closest('form');
  const target = form.querySelector('#job-translation');
  if (button.disabled) return;
  const input = { text: form.querySelector('#job-prose').value, timezone: form.elements.timezone.value };
  button.disabled = true;
  try {
    await reviewed(
      '/api/prose/to-cron',
      'POST',
      input,
      async result => {
        // A translation belongs to the editor that requested it, even if a different
        // job is open when the paid reply arrives. Never overwrite a draft implicitly.
        if (target.isConnected) target.innerHTML = renderJobTranslation(input, result);
        await refreshHeader();
      },
      () =>
        form.isConnected &&
        form.querySelector('#job-prose').value === input.text &&
        form.elements.timezone.value === input.timezone
    );
  } catch (error) {
    if (form.isConnected) throw error;
  } finally {
    button.disabled = false;
  }
}

function maximumRunPrice(action) {
  const p = state.deployment.prices;
  const hasDbaHeader = Object.entries(action.headers || {}).some(
    ([name, value]) =>
      name.toLowerCase() === 'authorization' &&
      /^\{\{dba\.(?:hashbin\.org|subetha\.us|devicebasedauth\.org)\}\}$/.test(value)
  );
  const broker = action.type === 'ai' || action.type === 'agent_session' || hasDbaHeader;
  const jsPrice = action.type === 'javascript'
    ? p.jsActivation + Math.ceil(action.cpu_ms * p.jsCpuMs) + p.jsCpuOverrun + action.subrequests * p.jsSubrequest
    : 0;
  return p.run + (broker ? p.dbaJobProof : 0) + jsPrice;
}

export function updateJobPrice() {
  const output = $('#job-run-price');
  if (!output) return;
  const name = $('#definition-form').elements.action.value;
  const action = Object.hasOwn(state.config.actions, name) ? state.config.actions[name] : null;
  if (!action) {
    output.textContent = 'Choose an action';
    $('#job-hook-price').textContent = 'Choose an action';
    $('#job-run-price-note').textContent = 'Create an action before configuring a job.';
    return;
  }
  const job = state.editing && state.config.jobs[state.editing];
  const verification = state.device || job?.creator_key_id?.startsWith('crd_') ? state.deployment.prices.dbaRequest : 0;
  const maximum = maximumRunPrice(action) + verification;
  const hook = maximum + state.deployment.prices.hook;
  const jsNote = action.type === 'javascript'
    ? ` Includes ${state.deployment.prices.jsActivation.toLocaleString()} µ$ daily activation, ` +
      'held each run and released if this account/action version is already covered for that UTC day. ' +
      'CPU time is held for the limit and 2 seconds more; the part a run does not use is released.'
    : '';
  output.textContent = `${maximum.toLocaleString()} µ$ (${usd(maximum)})`;
  $('#job-hook-price').textContent = `${hook.toLocaleString()} µ$ (${usd(hook)})`;
  $('#job-run-price-note').textContent =
    `Derived from the selected action's limits. The maximum is held before each run; each retry needs its own hold and is billed separately.${jsNote}`;
}

export function updateJsPrice() {
  if (!$('#js-price')) return;
  const form = $('#definition-form');
  const cpu = Number(form.elements.cpu_ms.value);
  const sub = Number(form.elements.subrequests.value);
  const p = state.deployment.prices;
  if ($('#source-highlight')) {
    $('#source-highlight').innerHTML = e(form.elements.source.value).replace(
      /\b(export|default|async|function|return|const|let|await|if|throw|new)\b/g,
      '<span class="highlight">$1</span>'
    );
  }
  const max = usd(maximumRunPrice({ type: 'javascript', cpu_ms: cpu, subrequests: sub }));
  $('#js-price').textContent =
    `Maximum per run: ${max}. Includes ${usd(p.jsActivation)} activation, charged only on the first use of this version per UTC day. ` +
    'CPU time a run does not use is not charged.';
}

function scriptUsageSection(kind, name) {
  const method = kind === 'jobs' ? 'POST' : 'GET';
  const suffix = kind === 'jobs' ? '/run' : '';
  const testButton = kind === 'actions' ? '<button id="test-action" class="secondary">Review test run</button>' : '';
  return `<h3>Use from a script</h3><pre>curl -X ${method} ${e(location.origin)}/api/${kind}/${e(name)}${suffix} \\\n  -H 'Authorization: ApiKey YOUR_KEY'

fetch('${e(location.origin)}/api/${kind}/${e(name)}${suffix}', {
  method: '${method}',
  headers: { Authorization: 'ApiKey YOUR_KEY' }
});</pre>${testButton}`;
}

function triggerRow(trigger) {
  const status = trigger.revoked
    ? 'revoked'
    : `${trigger.rate_per_minute}/min${trigger.verify ? ` · ${trigger.verify}` : ''}`;
  const button = trigger.revoked
    ? ''
    : `<button class="secondary" data-revoke-trigger="${e(trigger.id)}">Revoke</button>`;
  return `<li><span class="small mono">${e(trigger.id)} · ${status}</span>${button}</li>`;
}

export async function definitionsPage(kind) {
  const editing = state.editing;
  const jobsNote = kind === 'jobs'
    ? '<p class="note">Spend uses UTC days and months. Pending holds also count toward budget enforcement. ' +
      'Projections are on <a href="#costs">Costs</a>. Runs start within a few seconds of the scheduled minute.</p>'
    : '';
  const jobExtras = editing && kind === 'jobs'
    ? `${jobAuthority(state.config.jobs[editing])}
      <div id="job-access" class="section" aria-live="polite"><p>Loading job access…</p></div>
      <div class="section">
        <h3>Trigger tokens</h3>
        <label>Trigger source<select id="trigger-source">
          <option value="plain">Any caller with the private URL</option>
          <option value="subetha">Subetha signed webhook</option>
          <option value="github">GitHub signed webhook</option>
        </select></label>
        <button id="create-trigger" class="secondary">Review new trigger</button>
        <div id="triggers"></div>
      </div>`
    : '';
  const scriptBlock = editing && ['actions', 'jobs'].includes(kind) ? scriptUsageSection(kind, editing) : '';
  content.innerHTML = `<div class="row-header">
      <div><h1 class="app-title">${e(kind[0].toUpperCase() + kind.slice(1))}</h1><p class="muted">Named, reusable pieces of your schedule.</p></div>
    </div>
    <div class="grid">
      <section class="panel"><h2>Your ${e(kind)}</h2>${definitionList(kind)}${jobsNote}</section>
      <section class="panel">
        <h2>${editing ? `Edit ${e(editing)}` : `New ${e(kind.slice(0, -1))}`}</h2>
        ${definitionForm(kind)}
        ${jobExtras}
        ${scriptBlock}
      </section>
    </div>`;
  cronPreview();
  updateJsPrice();
  updateJobPrice();
  if (editing && kind === 'jobs') {
    const target = document.createElement('div');
    target.id = 'one-shots';
    target.className = 'section';
    $('#job-access').before(target);
    await loadOneShots(editing);
    if (state.editing !== editing || !$('#job-access')) return;
    await loadJobAccess(editing);
    if (state.editing !== editing || !$('#triggers')) return;
    const result = await api(`/api/jobs/${state.editing}/triggers`);
    if (!$('#triggers')) return;
    $('#triggers').innerHTML = result.items.length
      ? `<ul class="list">${result.items.map(triggerRow).join('')}</ul>`
      : empty('No trigger tokens.');
  }
}
