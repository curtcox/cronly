/** devicebasedauth.org account linking and device-bound keys on the Account page (S5). */
import { api, escapeHtml as e, dollars as usd } from './api.js';
import { $, state, date, notify, render } from './workspace.js';
import { review } from './review.js';

// devicebasedauth.org redirects back to /auth/dba/callback (which serves the workspace). Move the
// one-time code out of the address bar and history at once; it is redeemed after sign-in.
const DBA_CALLBACK = 'cronly-dba-callback';
const DBA_SIGNIN_TICKET = 'cronly-dba-signin-ticket';
if (location.pathname === '/auth/dba/callback') {
  const query = new URLSearchParams(location.search);
  sessionStorage.setItem(
    DBA_CALLBACK,
    JSON.stringify({ code: query.get('code'), state: query.get('state'), error: query.get('error') })
  );
  const hash = sessionStorage.getItem(DBA_SIGNIN_TICKET) ? '#dashboard' : '#account';
  history.replaceState(null, '', `/app.html${hash}`);
}

const site = () => ({ audience: state.deployment.dba_audience, origin: location.origin });

const cliSnippet = ({ audience, origin }) => [
  `dba enroll --aud ${audience} --action cronly:run`,
  `dba curl -X POST ${origin}/api/jobs/nightly/run -d {}`,
  `curl -H "Authorization: Bearer $(dba token --aud ${audience})" ${origin}/api/runs`
].join('\n');

const sdkSnippet = ({ audience, origin }) => `import { DBA } from 'https://devicebasedauth.org/sdk/dba.js';

const dba = new DBA();
button.onclick = async () => {
  if (!await dba.ready()) {
    await dba.enroll({ aud: ['${audience}'], grants: [{ actions: ['cronly:read', 'cronly:run'], limits: { spend_usd_per_month: 1 } }] });
  }
  const response = await dba.fetch('${origin}/api/jobs/nightly/run', { method: 'POST', body: '{}' });
};`;

const LINK_REVIEW_TEXT =
  'You will sign in at devicebasedauth.org and approve the link, then return here. ' +
  'Your first link is charged from the verified DBA account’s cronly allowance before activation. ' +
  'Have that allowance funded in tally first. A failed or abandoned first link is free; ' +
  'later links are charged at start even if abandoned.';

/** Fetches the link status shown on the Account page. */
export const dbaLink = () => api('/api/dba/link');

function linkStatusHtml(link, device) {
  if (link.linked) {
    const unlinkButton = device ? '' : '<button class="secondary" id="dba-unlink">Unlink devicebasedauth.org</button>';
    return (
      `<p>Linked to devicebasedauth.org account <strong>${e(link.dba_account)}</strong> since ${e(date(link.linked_at))}. ` +
      'Device credentials it issues for <code>' + e(site().audience) + '</code> can use this account with the scopes their grants allow.</p>' +
      unlinkButton
    );
  }
  const superseded = link.superseded
    ? 'This devicebasedauth.org account is now linked to another cronly account. '
    : '';
  const linkControls = device
    ? ''
    : `<label>Link approval window <select id="dba-link-window">
        <option value="900">15 minutes</option>
        <option value="3600">1 hour</option>
        <option value="345600">96 hours</option>
      </select></label><button id="dba-link">Link devicebasedauth.org</button>`;
  return `<p>
    ${superseded}Not linked. Link once to let device-bound keys from your devicebasedauth.org account call this account.
    One devicebasedauth.org account links to one cronly account. Linking costs one change (shown before you continue).
    The first link is charged from your cronly allowance after DBA confirms the payer, before the link activates;
    a failed or abandoned first link is free. Later links are charged at start. Unlinking is free.
  </p>${linkControls}`;
}

function credentialRow(credential) {
  const cap =
    credential.monthly_spend_microdollars === null
      ? 'no monthly cap'
      : `${e(usd(credential.monthly_spend_microdollars))} per UTC month`;
  return `<li>
    <div>
      <strong>${e(credential.device_name || credential.device_id)}</strong><br>
      <span class="small">${e(credential.id)} · ${cap} · expires ${e(date(credential.expires_at))}</span>
    </div>
  </li>`;
}

/** Renders the devicebasedauth.org section; every dynamic value is escaped. */
export function dbaSection(link, { device = false } = {}) {
  // A device session cannot move the link it signed in through (ACCOUNT_SESSION routes).
  const status = linkStatusHtml(link, device);
  const credentials = link.credentials.length
    ? `<ul class="list">${link.credentials.map(credentialRow).join('')}</ul>
      <p class="note">Revoke a device at devicebasedauth.org; cronly refuses it within a minute, along with any retries it queued.</p>`
    : '<p class="note">No device credentials have been used with this account yet.</p>';
  return `<section class="section" id="dba">
    <h2>devicebasedauth.org</h2>
    ${status}
    <h3>Device-bound keys</h3>
    <p class="note">
      A device key never leaves its device and every request carries a fresh signed proof, so a copied credential is useless.
      Grants map to cronly scopes (<code>cronly:read</code>, <code>cronly:run</code>, <code>cronly:change</code>,
      <code>cronly:prose</code>, <code>cronly:secrets:write</code>);
      <code>spend_usd_per_month</code> becomes the credential's monthly cap.
      A grant for <code>cronly:session</code> also opens this workspace's session routes, such as payments, but never API keys or this link.
      Grants that only devicebasedauth.org can decide (step-up, gates, use limits, <code>require.online</code>)
      are billed one decision each time they are checked, allowed or not.
      Requests and reads by a device key cost slightly more than an API key's, for verifying the credential; see <a href="/pricing.html">pricing</a>.
    </p>
    <p>From a terminal, scripts or agents:</p>
    <pre>${e(cliSnippet(site()))}</pre>
    <p>From a browser (the key is non-extractable WebCrypto):</p>
    <pre>${e(sdkSnippet(site()))}</pre>
    <h3>Credentials used here</h3>
    ${credentials}
  </section>`;
}

/** Handles the section's buttons; returns true when the click was one of them. */
export async function dbaClick(button) {
  if (button.id === 'dba-link') {
    const body = { approval_timeout_seconds: Number($('#dba-link-window').value) };
    const { quote_microdollars: quote } = await api('/api/dba/link/start?dry_run=1', 'POST', body);
    const idempotency = crypto.randomUUID();
    review(
      'Link devicebasedauth.org',
      quote,
      LINK_REVIEW_TEXT,
      async () => {
        const { url } = await api('/api/dba/link/start', 'POST', body, idempotency);
        const target = new URL(url);
        if (!['https:', 'http:'].includes(target.protocol)) throw new Error('Unexpected devicebasedauth.org address');
        location.assign(target.href);
      },
      'Continue to devicebasedauth.org'
    );
    return true;
  }
  if (button.id === 'dba-unlink') {
    if (confirm('Unlink devicebasedauth.org? Device keys from that account stop working here immediately.')) {
      await api('/api/dba/link', 'DELETE');
      await render();
      notify('devicebasedauth.org unlinked.');
    }
    return true;
  }
  return false;
}

/** Start a DBA OIDC sign-in (creates or opens a cronly account without Clerk). */
export async function startDbaSignIn() {
  const { url, ticket } = await api('/api/auth/dba/start', 'POST', {});
  const target = new URL(url);
  if (!['https:', 'http:'].includes(target.protocol)) throw new Error('Unexpected devicebasedauth.org address');
  sessionStorage.setItem(DBA_SIGNIN_TICKET, ticket);
  location.assign(target.href);
}

/** Redeem a pending DBA OIDC sign-in callback before requiring any other sign-in. */
export async function finishDbaSignIn() {
  const ticket = sessionStorage.getItem(DBA_SIGNIN_TICKET);
  const pending = sessionStorage.getItem(DBA_CALLBACK);
  if (!ticket || !pending) return null;
  sessionStorage.removeItem(DBA_SIGNIN_TICKET);
  sessionStorage.removeItem(DBA_CALLBACK);
  const { code, state, error } = JSON.parse(pending);
  if (error || !code || !state) {
    throw Object.assign(new Error(`devicebasedauth.org did not complete sign-in${error ? ` (${error})` : ''}.`), {
      code: error === 'access_denied' ? 'access_denied' : 'sign_in_incomplete'
    });
  }
  return api('/api/auth/dba/finish', 'POST', { code, state, ticket });
}

/** Redeems a code saved by the callback page, once the visitor is signed in. */
export async function finishDbaLink() {
  if (sessionStorage.getItem(DBA_SIGNIN_TICKET)) return;
  const pending = sessionStorage.getItem(DBA_CALLBACK);
  if (!pending) return;
  sessionStorage.removeItem(DBA_CALLBACK);
  const { code, state, error } = JSON.parse(pending);
  if (error || !code || !state) {
    notify(`devicebasedauth.org did not link your account${error ? ` (${error})` : ''}.`, true);
    return;
  }
  const result = await api('/api/dba/link/finish', 'POST', { code, state });
  if (location.hash !== '#account') location.hash = 'account';
  else await render();
  notify(`Linked devicebasedauth.org account ${result.dba_account}.`);
}
