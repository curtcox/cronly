import { api, settings, setAuth, getLocalUser, getDevice, onGatePending, signOut, escapeHtml as e } from './api.js';
import { $, content, state, currentPage, setRenderer, notify, clearNotice, download, refreshHeader } from './workspace.js';
import { review, reviewed, runInput } from './review.js';
import { definitionsPage, cronPreview, updateJsPrice, updateJobPrice, translateJob } from './definitions.js';
import { upcomingPage, runsPage, costsPage, filterUpcoming, filterCosts, exportRuns } from './history.js';
import { dashboard, askPage, accountPage, ask } from './pages.js';
import { dbaClick, finishDbaLink } from './dba.js';
import { savedDevice, enrollDevice, loadSdk, grantsSession } from './device.js';
import { jobAccessClick, submitJobAccess } from './job-access.js';
import { proseAccessClick, submitProseAccess } from './prose-access.js';
import { cancelOneShot, scheduleOneShot } from './one-shots.js';

$('#sign-out').addEventListener('click', signOut);
async function render() {
  const version = ++state.renderVersion; content.setAttribute('aria-busy', 'true');
  content.innerHTML = '<p class="muted">Loading workspace…</p>';
  clearNotice(); const page = location.hash.slice(1) || 'dashboard';
  for (const link of $('#workspace-nav').querySelectorAll('a')) if (link.hash === `#${page}`) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  try {
    await refreshHeader();
    if (version !== state.renderVersion || page !== currentPage()) return;
    if (['jobs', 'actions', 'variables', 'secrets'].includes(page)) await definitionsPage(page);
    else if (page === 'dashboard') await dashboard();
    else if (page === 'upcoming') await upcomingPage();
    else if (page === 'runs') await runsPage();
    else if (page === 'costs') await costsPage();
    else if (page === 'ask') await askPage();
    else if (page === 'account') await accountPage();
    else { location.hash = 'dashboard'; }
    document.title = `${page[0].toUpperCase() + page.slice(1)} — cronly`;
  } catch (error) { notify(error.message, true); }
  finally { if (version === state.renderVersion) content.setAttribute('aria-busy', 'false'); }
}
setRenderer(render);
content.addEventListener('input', () => { cronPreview(); updateJsPrice(); updateJobPrice(); });
content.addEventListener('change', event => { if (event.target.id === 'action-type') { $('#http-fields').hidden = event.target.value !== 'http'; $('#js-fields').hidden = event.target.value !== 'javascript'; $('#ai-fields').hidden = event.target.value !== 'ai'; $('#agent-fields').hidden = event.target.value !== 'agent_session'; } });
content.addEventListener('click', async event => {
  const button = event.target.closest('button'); if (!button) return;
  const page = location.hash.slice(1) || 'dashboard';
  try {
    if (button.dataset.runsCursor) { const query = new URLSearchParams(state.runsQuery); query.delete('before'); query.set('cursor', button.dataset.runsCursor); await runsPage(`?${query}`); }
    if (button.dataset.edit) { state.editing = button.dataset.edit; await definitionsPage(page); }
    if (button.id === 'new-definition') { state.editing = null; await definitionsPage(page); }
    if (button.dataset.delete) await reviewed(`/api/${page}/${button.dataset.delete}`, 'DELETE');
    if (button.dataset.run) runInput(`/api/jobs/${button.dataset.run}/run`, `Run ${button.dataset.run}`);
    if (button.dataset.toggle) await reviewed(`/api/jobs/${button.dataset.toggle}/${state.config.jobs[button.dataset.toggle].enabled ? 'pause' : 'resume'}`, 'POST', {});
    if (button.dataset.runDetail) { const result = await api(`/api/runs/${encodeURIComponent(button.dataset.runDetail)}`); review('Run detail', result.run.cost_microdollars || 0, result.run, async () => {}, 'Close'); }
    if (button.id === 'create-trigger') {
      const source = $('#trigger-source').value; const body = source === 'plain' ? {} : { verify: { [source]: true } };
      await reviewed(`/api/jobs/${state.editing}/triggers`, 'POST', body, async result => {
        await render(); notify('Trigger created. Copy its setup now.');
        review('Trigger setup — keep it private', 0, { url: result.url, ...(result.subetha_secret ? { subetha_secret: result.subetha_secret, endpoint_format: 'cronly' } : {}), ...(result.github_secret ? { github_secret: result.github_secret } : {}) }, async () => {}, 'Close');
      });
    }
    if (button.dataset.revokeTrigger) await reviewed(`/api/jobs/${state.editing}/triggers/${button.dataset.revokeTrigger}`, 'DELETE');
    if (button.dataset.cancelOnce) await cancelOneShot(button);
    if (button.dataset.revokeKey) await reviewed(`/api/keys/${button.dataset.revokeKey}`, 'DELETE');
    if (button.id === 'device-login') return deviceSignIn(button);
    if (await dbaClick(button)) return;
    if (await jobAccessClick(button)) return;
    if (await proseAccessClick(button)) return;
    if (button.id === 'adopt-job') await reviewed(`/api/jobs/${encodeURIComponent(state.editing)}/adopt`, 'POST', {});
    if (button.id === 'test-action') {
      runInput(`/api/actions/${state.editing}/test`, `Test ${state.editing}`, 'Test');
    }
    if (button.id === 'export-config') download('cronly.json', JSON.stringify(state.config, null, 2));
    if (button.id === 'export-runs') await exportRuns(button);
    if (button.id === 'translate-job') await translateJob(button);
    if (button.id === 'use-job-translation') {
      const translation = JSON.parse(button.dataset.translation);
      $('#job-cron').value = translation.cron; $('#job-timezone').value = translation.timezone;
      cronPreview(); notify('Translation added to this draft. Review the next fires and save separately.');
    }
    if (button.id === 'apply-proposal') {
      const proposal = JSON.parse(button.dataset.proposal);
      await reviewed(`/api/changes/${encodeURIComponent(proposal.id)}/apply`, 'POST', { quote_microdollars: proposal.quote_microdollars });
    }
  } catch (error) { notify(error.message, true); }
});
content.addEventListener('submit', async event => {
  event.preventDefault(); const form = event.target; const data = new FormData(form); const fields = Object.fromEntries(data);
  try {
    // Local mode only: development credit through the local tally (production money is added in tally).
    if (form.id === 'deposit-form') await reviewed('/api/dev/deposit', 'POST', { amount_microdollars: Number(fields.amount) * 1000000 }, undefined, () => form.isConnected);
    if (form.id === 'job-access-form') await submitJobAccess(form);
    if (form.id === 'prose-access-form') await submitProseAccess(form);
    if (form.id === 'one-shot-form') await scheduleOneShot(form);
    if (form.id === 'definition-form') {
      const kind = form.dataset.kind; let body;
      if (['variables', 'secrets'].includes(kind)) body = { value: fields.value };
      else if (kind === 'actions') body = fields.type === 'javascript' ? { type: 'javascript', source: fields.source, cpu_ms: Number(fields.cpu_ms), subrequests: Number(fields.subrequests) } : fields.type === 'agent_session' && fields.session_mode === 'result' ? { type: 'agent_session', provider: 'anthropic', mode: 'result', agent: fields.agent, timeout_seconds: Math.min(Number(fields.session_timeout_seconds) || 30, 60) } : fields.type === 'agent_session' ? { type: 'agent_session', provider: 'anthropic', agent: fields.agent, environment_id: fields.environment_id, prompt: fields.session_prompt, outcome_rubric: fields.outcome_rubric || undefined, budget_cents: fields.budget_cents ? Number(fields.budget_cents) : undefined, wait: data.has('wait'), timeout_seconds: Number(fields.session_timeout_seconds), link: fields.session_link || undefined } : fields.type === 'ai' ? { type: 'ai', provider: fields.provider, model: fields.model, prompt: fields.prompt, system: fields.system || undefined, max_tokens: Number(fields.max_tokens), timeout_seconds: Number(fields.ai_timeout_seconds), link: fields.link || undefined, output_schema: fields.output_schema.trim() ? JSON.parse(fields.output_schema) : undefined } : { type: 'http', method: fields.method, url: fields.url, headers: JSON.parse(fields.headers), body: fields.body || undefined, timeout_seconds: Number(fields.timeout_seconds), follow_redirects: data.has('follow_redirects'), success_status: JSON.parse(fields.success_status) };
      else body = { action: fields.action, cron: fields.cron.trim() || null, timezone: fields.timezone, overlap: fields.overlap, missed: fields.missed, retries: Number(fields.retries), enabled: data.has('enabled'), budget: { day: fields.budget_day === '' ? undefined : Number(fields.budget_day), month: fields.budget_month === '' ? undefined : Number(fields.budget_month) } };
      await reviewed(`/api/${kind}/${fields.name}`, 'PUT', body);
    }
    if (form.id === 'upcoming-filter') await filterUpcoming(form, data);
    if (form.id === 'runs-filter') { const query = new URLSearchParams(); for (const [k, v] of data) if (v) query.set(k, k === 'from' ? `${v}T00:00:00.000Z` : k === 'to' ? `${v}T23:59:59.999Z` : v); await runsPage(`?${query}`); }
    if (form.id === 'costs-filter') await filterCosts(form, data);
    if (form.id === 'key-form') await reviewed('/api/keys', 'POST', { name: fields.name, scopes: data.getAll('scopes'), daily_spend_microdollars: fields.daily_spend_microdollars === '' ? null : Number(fields.daily_spend_microdollars) }, async result => { await render(); $('#new-key-result').innerHTML = `<p>Copy your key now:</p><pre>${e(result.token)}</pre>`; });
    if (form.id === 'config-form') await reviewed('/api/config', 'PUT', JSON.parse(fields.config));
    if (form.id === 'ask-form') await ask(form, fields);
  } catch (error) { notify(error.message, true); }
});
$('#workspace-nav').addEventListener('click', event => { const link = event.target.closest('a'); if (link && link.hash !== location.hash) { content.innerHTML = '<p class="muted">Loading workspace…</p>'; content.setAttribute('aria-busy', 'true'); } });
window.addEventListener('hashchange', () => { state.editing = null; render(); });
async function signedIn() {
  $('#workspace-nav').hidden = false; $('#sign-out').hidden = false; await render();
  // Finishing a link needs a full sign-in; a device session leaves the code for one.
  if (!getDevice()) try { await finishDbaLink(); } catch (error) { notify(error.message, true); }
}
/** The devicebasedauth.org sign-in choice shown under every other sign-in (S5 Stage B). */
function deviceOption() {
  if (!state.deployment.dba_issuer) return '';
  loadSdk().catch(() => {}); // Ready before the click, so the approval popup is not blocked.
  const { read, dbaRequest } = state.deployment.prices;
  return `<section class="signed-out panel"><h2>Use a device key</h2><p>Sign in with a devicebasedauth.org device key kept in this browser. Link your devicebasedauth.org account to your cronly account first (Account, signed in the usual way); devicebasedauth.org then asks you to approve this browser.</p><button id="device-login" class="secondary">Sign in with devicebasedauth.org</button><p id="device-approval" hidden></p><p class="note">The key cannot be copied out of this browser, and signing out deletes it. A device session is metered like an API key: each read the workspace makes costs ${e(read + dbaRequest)} µ$ (${e(dbaRequest)} µ$ of it verifies the device), so every page view costs a few reads. It cannot create API keys or change the devicebasedauth.org link.</p></section>`;
}
async function startDevice(device) {
  setAuth(device); state.device = device;
  onGatePending(gate => notify(`Waiting for devicebasedauth.org to approve this request${gate?.approve_url ? ' (see your approval request)' : ''}…`));
  if (!grantsSession(device)) notify('This device key does not grant cronly:session, so most workspace pages will refuse it. Sign out and enroll it again.', true);
  await signedIn();
}
async function deviceSignIn(button) {
  button.disabled = true; const approval = $('#device-approval');
  try {
    notify('Approve this browser in the devicebasedauth.org window…');
    const device = await enrollDevice(state.deployment, { onApprovalUrl: url => {
      const target = new URL(url); if (target.origin !== new URL(state.deployment.dba_issuer).origin) throw new Error('Unexpected devicebasedauth.org address');
      approval.hidden = false; approval.innerHTML = `The approval window was blocked. <a href="${e(target.href)}" target="_blank" rel="noopener">Open devicebasedauth.org to approve this browser</a>; this page continues once you do.`;
    } });
    clearNotice(); await startDevice(device);
  } catch (error) { notify(`devicebasedauth.org did not sign this browser in: ${error.message}`, true); }
  finally { button.disabled = false; }
}
async function boot() {
  state.deployment = await settings();
  const device = await savedDevice(state.deployment).catch(() => null);
  if (device) return startDevice(device);
  if (state.deployment.local) {
    if (getLocalUser()) return signedIn();
    content.innerHTML = '<section class="signed-out panel"><h1 class="app-title">Your local workspace</h1><p class="muted">Development accounts use local storage and development credit.</p><form id="local-login"><label>Local account name<input name="user" value="developer" pattern="[a-zA-Z0-9_\\-]{1,128}" required></label><button>Use local account</button></form></section>' + deviceOption();
    $('#local-login').addEventListener('submit', event => { event.preventDefault(); setAuth(new FormData(event.target).get('user')); signedIn(); });
    return;
  }
  if (!state.deployment.clerk_publishable_key) { content.innerHTML = '<section class="signed-out"><h1 class="app-title">Sign-in is being configured</h1><p>cronly is preparing for its invite-only launch.</p></section>' + deviceOption(); return; }
  const encoded = state.deployment.clerk_publishable_key.split('_').at(-1); const domain = atob(encoded).replace(/\$$/, '');
  if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error('Invalid Clerk frontend domain');
  // Clerk refuses sign-in from clerk-js v5 ("outdated version"); since v6 its sign-in UI is a separate package.
  const load = (src, data = {}) => new Promise((resolve, reject) => { const script = document.createElement('script'); script.crossOrigin = 'anonymous'; Object.assign(script.dataset, data); script.src = src; script.onload = resolve; script.onerror = reject; document.head.append(script); });
  await Promise.all([load(`https://${domain}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, { clerkPublishableKey: state.deployment.clerk_publishable_key }), load(`https://${domain}/npm/@clerk/ui@1/dist/ui.browser.js`)]);
  await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } }); setAuth(window.Clerk);
  if (window.Clerk.user) await signedIn();
  else { content.innerHTML = '<section class="signed-out panel"><h1 class="app-title">Welcome to cronly</h1><p>Sign in to manage your actions and schedules.</p><button id="clerk-login">Sign in</button><p class="note">Launch is invite-only.</p></section>' + deviceOption(); $('#clerk-login').addEventListener('click', () => window.Clerk.openSignIn({ fallbackRedirectUrl: '/app.html' })); window.Clerk.addListener(({ user }) => { if (user) signedIn(); }); }
}
boot().catch(error => notify(error.message, true));
