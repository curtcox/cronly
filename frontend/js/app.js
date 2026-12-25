import {
  api,
  settings,
  setAuth,
  getLocalUser,
  getDbaSession,
  getDevice,
  onGatePending,
  signOut,
  escapeHtml as e
} from './api.js';
import { $, content, state, currentPage, setRenderer, notify, clearNotice, download, refreshHeader } from './workspace.js';
import { review, reviewed, runInput } from './review.js';
import { definitionsPage, cronPreview, updateJsPrice, updateJobPrice, translateJob } from './definitions.js';
import { definitionPayload } from './definition-forms.js';
import { upcomingPage, runsPage, costsPage, filterUpcoming, filterCosts, exportRuns } from './history.js';
import { dashboard, askPage, accountPage, ask } from './pages.js';
import { dbaClick, finishDbaLink, finishDbaSignIn, startDbaSignIn } from './dba.js';
import { savedDevice, enrollDevice, loadSdk, grantsSession } from './device.js';
import { jobAccessClick, submitJobAccess } from './job-access.js';
import { proseAccessClick, submitProseAccess } from './prose-access.js';
import { cancelOneShot, scheduleOneShot } from './one-shots.js';
import { actionFailed, pageShown, runShown, signInFailed, step, useSettings } from './problem-reports.js';

$('#sign-out').addEventListener('click', signOut);

/** Tells the person what failed, and keeps it for a problem report. */
function failed(error) {
  notify(error.message, true);
  actionFailed(error);
}

async function render() {
  const version = ++state.renderVersion;
  content.setAttribute('aria-busy', 'true');
  content.innerHTML = '<p class="muted">Loading workspace…</p>';
  clearNotice();
  const page = location.hash.slice(1) || 'dashboard';
  for (const link of $('#workspace-nav').querySelectorAll('a')) {
    if (link.hash === `#${page}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  pageShown(page);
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
    else location.hash = 'dashboard';
    document.title = `${page[0].toUpperCase() + page.slice(1)} — cronly`;
  } catch (error) {
    failed(error);
  } finally {
    if (version === state.renderVersion) content.setAttribute('aria-busy', 'false');
  }
}

setRenderer(render);
content.addEventListener('input', () => {
  cronPreview();
  updateJsPrice();
  updateJobPrice();
});

content.addEventListener('change', event => {
  if (event.target.id !== 'action-type') return;
  $('#http-fields').hidden = event.target.value !== 'http';
  $('#js-fields').hidden = event.target.value !== 'javascript';
  $('#ai-fields').hidden = event.target.value !== 'ai';
  $('#agent-fields').hidden = event.target.value !== 'agent_session';
});

async function handleCreateTrigger() {
  const source = $('#trigger-source').value;
  const body = source === 'plain' ? {} : { verify: { [source]: true } };
  await reviewed(`/api/jobs/${state.editing}/triggers`, 'POST', body, async result => {
    await render();
    notify('Trigger created. Copy its setup now.');
    const setup = {
      url: result.url,
      ...(result.subetha_secret ? { subetha_secret: result.subetha_secret, endpoint_format: 'cronly' } : {}),
      ...(result.github_secret ? { github_secret: result.github_secret } : {})
    };
    review('Trigger setup — keep it private', 0, setup, async () => {}, 'Close');
  });
}

async function handleDatasetClick(button, page) {
  const { dataset } = button;
  if (dataset.runsCursor) {
    const query = new URLSearchParams(state.runsQuery);
    query.delete('before');
    query.set('cursor', dataset.runsCursor);
    await runsPage(`?${query}`);
  }
  if (dataset.edit) {
    state.editing = dataset.edit;
    await definitionsPage(page);
  }
  if (dataset.delete) await reviewed(`/api/${page}/${dataset.delete}`, 'DELETE');
  if (dataset.run) runInput(`/api/jobs/${dataset.run}/run`, `Run ${dataset.run}`);
  if (dataset.toggle) {
    const action = state.config.jobs[dataset.toggle].enabled ? 'pause' : 'resume';
    await reviewed(`/api/jobs/${dataset.toggle}/${action}`, 'POST', {});
  }
  if (dataset.runDetail) {
    const result = await api(`/api/runs/${encodeURIComponent(dataset.runDetail)}`);
    runShown(result.run);
    review('Run detail', result.run.cost_microdollars || 0, result.run, async () => {}, 'Close');
  }
  if (dataset.revokeTrigger) {
    await reviewed(`/api/jobs/${state.editing}/triggers/${dataset.revokeTrigger}`, 'DELETE');
  }
  if (dataset.cancelOnce) await cancelOneShot(button);
  if (dataset.revokeKey) await reviewed(`/api/keys/${dataset.revokeKey}`, 'DELETE');
}

const CLICK_DATA = [
  'edit', 'delete', 'run', 'toggle', 'runDetail', 'runsCursor', 'revokeTrigger', 'cancelOnce', 'revokeKey', 'jobAccess', 'proseAccess'
];
const CLICK_BY_ID = Object.freeze({
  'sign-out-everywhere': async () => {
    await api('/api/auth/logout', 'POST', { everywhere: true });
    if (getDbaSession()) await signOut();
    else notify('Every devicebasedauth.org sign-in to this account has ended.');
  },
  'new-definition': async (_button, page) => {
    state.editing = null;
    await definitionsPage(page);
  },
  'create-trigger': () => handleCreateTrigger(),
  'dba-oidc-login': button => dbaOidcSignIn(button),
  'device-login': button => deviceSignIn(button),
  'adopt-job': () => reviewed(`/api/jobs/${encodeURIComponent(state.editing)}/adopt`, 'POST', {}),
  'test-action': () => runInput(`/api/actions/${state.editing}/test`, `Test ${state.editing}`, 'Test'),
  'export-config': () => download('cronly.json', JSON.stringify(state.config, null, 2)),
  'export-runs': button => exportRuns(button),
  'translate-job': button => translateJob(button),
  'use-job-translation': button => {
    const translation = JSON.parse(button.dataset.translation);
    $('#job-cron').value = translation.cron;
    $('#job-timezone').value = translation.timezone;
    cronPreview();
    notify('Translation added to this draft. Review the next fires and save separately.');
  },
  'apply-proposal': button => {
    const proposal = JSON.parse(button.dataset.proposal);
    return reviewed(`/api/changes/${encodeURIComponent(proposal.id)}/apply`, 'POST', {
      quote_microdollars: proposal.quote_microdollars
    });
  }
});

content.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const page = location.hash.slice(1) || 'dashboard';
  // Which control, never which job, action or secret it was for.
  const control = Object.hasOwn(CLICK_BY_ID, button.id) ? button.id : CLICK_DATA.find(name => button.dataset[name]);
  if (control) step('pressed', { control });
  try {
    await handleDatasetClick(button, page);
    if (button.id === 'dba-oidc-login' || button.id === 'device-login') {
      return CLICK_BY_ID[button.id](button, page);
    }
    if (await dbaClick(button)) return;
    if (await jobAccessClick(button)) return;
    if (await proseAccessClick(button)) return;
    if (Object.hasOwn(CLICK_BY_ID, button.id)) await CLICK_BY_ID[button.id](button, page);
  } catch (error) {
    failed(error);
  }
});

const SUBMIT_BY_ID = Object.freeze({
  // Local mode only: development credit through the local tally (production money is added in tally).
  'deposit-form': (form, fields) =>
    reviewed(
      '/api/dev/deposit',
      'POST',
      { amount_microdollars: Number(fields.amount) * 1000000 },
      undefined,
      () => form.isConnected
    ),
  'job-access-form': form => submitJobAccess(form),
  'prose-access-form': form => submitProseAccess(form),
  'one-shot-form': form => scheduleOneShot(form),
  'definition-form': (form, fields, data) => {
    const kind = form.dataset.kind;
    return reviewed(`/api/${kind}/${fields.name}`, 'PUT', definitionPayload(kind, fields, data));
  },
  'upcoming-filter': (form, _fields, data) => filterUpcoming(form, data),
  'runs-filter': (_form, _fields, data) => {
    const query = new URLSearchParams();
    for (const [key, value] of data) {
      if (!value) continue;
      query.set(key, key === 'from' ? `${value}T00:00:00.000Z` : key === 'to' ? `${value}T23:59:59.999Z` : value);
    }
    return runsPage(`?${query}`);
  },
  'costs-filter': (form, _fields, data) => filterCosts(form, data),
  'key-form': (_form, fields, data) => {
    const keyBody = {
      name: fields.name,
      scopes: data.getAll('scopes'),
      daily_spend_microdollars:
        fields.daily_spend_microdollars === '' ? null : Number(fields.daily_spend_microdollars)
    };
    return reviewed('/api/keys', 'POST', keyBody, async result => {
      await render();
      $('#new-key-result').innerHTML = `<p>Copy your key now:</p><pre>${e(result.token)}</pre>`;
    });
  },
  'config-form': (_form, fields) => reviewed('/api/config', 'PUT', JSON.parse(fields.config)),
  'ask-form': (form, fields) => ask(form, fields)
});

content.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  const fields = Object.fromEntries(data);
  if (Object.hasOwn(SUBMIT_BY_ID, form.id)) step('submitted', { form: form.id });
  try {
    if (Object.hasOwn(SUBMIT_BY_ID, form.id)) await SUBMIT_BY_ID[form.id](form, fields, data);
  } catch (error) {
    failed(error);
  }
});

$('#workspace-nav').addEventListener('click', event => {
  const link = event.target.closest('a');
  if (link && link.hash !== location.hash) {
    content.innerHTML = '<p class="muted">Loading workspace…</p>';
    content.setAttribute('aria-busy', 'true');
  }
});
window.addEventListener('hashchange', () => {
  state.editing = null;
  render();
});

async function signedIn() {
  step('signed in');
  $('#workspace-nav').hidden = false;
  $('#sign-out').hidden = false;
  await render();
  // Finishing a link needs a full sign-in; a device session leaves the code for one.
  if (!getDevice()) {
    try {
      await finishDbaLink();
    } catch (error) {
      failed(error);
    }
  }
}

/** DBA OIDC account sign-in (works without Clerk) plus the browser device-key option. */
function deviceOption() {
  if (!state.deployment.dba_issuer) return '';
  loadSdk().catch(() => {}); // Ready before the click, so the approval popup is not blocked.
  const { read, dbaRequest } = state.deployment.prices;
  return `<section class="signed-out panel">
    <h2>Sign in with devicebasedauth.org</h2>
    <p>Create or sign in to a cronly account using devicebasedauth.org alone (no Clerk account needed).
    Reaches every account route including API keys, export, and closure.</p>
    <button id="dba-oidc-login">Continue with devicebasedauth.org</button>
  </section>
  <section class="signed-out panel">
    <h2>Use a device key</h2>
    <p>Sign in with a devicebasedauth.org device key kept in this browser.
    Single-object workspace reads are free for every session; unfiltered cross-job Runs scans are metered
    (${e(read)} µ$ base, +${e(dbaRequest)} µ$ with a device key).</p>
    <button id="device-login" class="secondary">Sign in with devicebasedauth.org</button>
    <p id="device-approval" hidden></p>
    <p class="note">
      The key cannot be copied out of this browser, and signing out deletes it.
      A device session cannot create API keys or change the devicebasedauth.org link without
      online step-up approval (<code>cronly:account</code>).
    </p>
  </section>`;
}

async function dbaOidcSignIn(button) {
  button.disabled = true;
  try {
    await startDbaSignIn();
  } catch (error) {
    notify(`devicebasedauth.org sign-in could not start: ${error.message}`, true);
    signInFailed(error);
    button.disabled = false;
  }
}

async function startDevice(device) {
  setAuth(device);
  state.device = device;
  onGatePending(gate => {
    const suffix = gate?.approve_url ? ' (see your approval request)' : '';
    notify(`Waiting for devicebasedauth.org to approve this request${suffix}…`);
  });
  if (!grantsSession(device)) {
    notify(
      'This device key does not grant cronly:session, so most workspace pages will refuse it. Sign out and enroll it again.',
      true
    );
  }
  await signedIn();
}

async function deviceSignIn(button) {
  button.disabled = true;
  const approval = $('#device-approval');
  try {
    notify('Approve this browser in the devicebasedauth.org window…');
    const device = await enrollDevice(state.deployment, {
      onApprovalUrl: url => {
        const target = new URL(url);
        if (target.origin !== new URL(state.deployment.dba_issuer).origin) {
          throw new Error('Unexpected devicebasedauth.org address');
        }
        approval.hidden = false;
        approval.innerHTML =
          `The approval window was blocked. <a href="${e(target.href)}" target="_blank" rel="noopener">` +
          'Open devicebasedauth.org to approve this browser</a>; this page continues once you do.';
      }
    });
    clearNotice();
    await startDevice(device);
  } catch (error) {
    notify(`devicebasedauth.org did not sign this browser in: ${error.message}`, true);
    signInFailed(error);
  } finally {
    button.disabled = false;
  }
}

function loadScript(src, data = {}) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.crossOrigin = 'anonymous';
    Object.assign(script.dataset, data);
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  });
}

async function boot() {
  state.deployment = await settings();
  useSettings(state.deployment);
  try {
    const finished = await finishDbaSignIn();
    if (finished?.token) {
      setAuth(finished.token);
      return signedIn();
    }
  } catch (error) {
    notify(error.message, true);
    signInFailed(error);
  }
  if (getDbaSession()) return signedIn();
  const device = await savedDevice(state.deployment).catch(() => null);
  if (device) return startDevice(device);
  if (state.deployment.local) {
    if (getLocalUser()) return signedIn();
    content.innerHTML = `<section class="signed-out panel">
        <h1 class="app-title">Your local workspace</h1>
        <p class="muted">Development accounts use local storage and development credit.</p>
        <form id="local-login">
          <label>Local account name<input name="user" value="developer" pattern="[a-zA-Z0-9_\\-]{1,128}" required></label>
          <button>Use local account</button>
        </form>
      </section>${deviceOption()}`;
    $('#local-login').addEventListener('submit', event => {
      event.preventDefault();
      setAuth(new FormData(event.target).get('user'));
      signedIn();
    });
    return;
  }
  if (!state.deployment.clerk_publishable_key) {
    content.innerHTML = `<section class="signed-out">
        <h1 class="app-title">Sign-in is being configured</h1>
        <p>cronly is preparing for its invite-only launch.</p>
      </section>${deviceOption()}`;
    return;
  }
  const encoded = state.deployment.clerk_publishable_key.split('_').at(-1);
  const domain = atob(encoded).replace(/\$$/, '');
  if (!/^[a-z0-9.-]+$/.test(domain)) throw new Error('Invalid Clerk frontend domain');
  // Clerk refuses sign-in from clerk-js v5 ("outdated version"); since v6 its sign-in UI is a separate package.
  await Promise.all([
    loadScript(`https://${domain}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, {
      clerkPublishableKey: state.deployment.clerk_publishable_key
    }),
    loadScript(`https://${domain}/npm/@clerk/ui@1/dist/ui.browser.js`)
  ]);
  await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
  setAuth(window.Clerk);
  if (window.Clerk.user) {
    await signedIn();
    return;
  }
  content.innerHTML = `<section class="signed-out panel">
      <h1 class="app-title">Welcome to cronly</h1>
      <p>Sign in to manage your actions and schedules.</p>
      <button id="clerk-login">Sign in</button>
      <p class="note">Launch is invite-only.</p>
    </section>${deviceOption()}`;
  $('#clerk-login').addEventListener('click', () => window.Clerk.openSignIn({ fallbackRedirectUrl: '/app.html' }));
  window.Clerk.addListener(({ user }) => {
    if (user) signedIn();
  });
}

boot().catch(error => {
  notify(error.message, true);
  signInFailed(error);
});
