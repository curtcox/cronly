import { beforeEach, expect, it, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { beginJobAccess, finishJobAccess } from './job-coordinator.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { verifyProof } from '../vendor/devicebasedauth/credential.js';
import { executeProvider } from './provider.js';
import { PRICES } from '../utils/pricing.js';
import { normalizeProviderAction, providerRequest, providerState } from '../services/provider-action.js';
import { runResult } from '../services/run-result.js';

// cronly B4 / devicebasedauth.org B17 VX11 (GH6, MS5, GO5): github, microsoft and google actions
// send one operation through DBA's grant-enforcing proxy with the job's vendor-audience credential.

let env, issuer, issued, execution, context, quote;
const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const runId = 'alice:report:1';

async function setup(action, access) {
  await call('mutate', { account: 'alice', id: `definitions-${Math.random()}`, operations: [{ kind: 'variables', name: 'drive', value: { value: 'drv1' } }, { kind: 'actions', name: 'act', value: action }, { kind: 'jobs', name: 'report', value: { action: 'act', cron: null } }] });
  await beginJobAccess(env, 'alice', 'report', { id: 'setup', access });
  await finishJobAccess(env, 'alice', 'report', { id: 'finish' });
  quote = await call('prepare-run', { account: 'alice', name: 'report', id: 'quote', input: { total: '0', who: 'x' }, dry_run: true });
  await call('prepare-run', { account: 'alice', name: 'report', id: runId, trigger: 'manual', input: { total: '42', who: 'Bob' } });
  execution = await call('claim-run', { id: runId });
  context = { account: { id: 'alice' }, job: { name: 'report' }, run: { id: runId, trigger: 'manual' }, var: execution.vars, secret: {}, input: execution.input };
}

const msAccess = { aud: ['graph.microsoft.com'], grants: [{ actions: ['ms:excel:write'], resources: ['drive:drv1/item:wb9/table:Budget'], limits: { spend_usd_per_month: 0.01 } }], lifetime_seconds: 3600 };

beforeEach(async () => {
  issuer = await fakeDbaIssuer();
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'provider-action-test-master-32-bytes', OUTBOUND_FETCH: vi.fn() };
  env.ACCOUNTS = namespace(AccountDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); env.DBA_REVOCATIONS = namespace(DbaRevocationsDO, env);
  env.JOB_DBA_FETCH = async (url, init) => {
    if (String(url).endsWith('/api/v1/enrollments')) {
      const { header, payload } = decodeJws(JSON.parse(init.body).request);
      issued = await issuer.issueForKey({ publicJwk: header.jwk, acct: payload.requested_account, grants: payload.grants, aud: payload.aud, lifetime: payload.lifetime_seconds });
      return Response.json({ enrollment_id: 'enr_12345678', approval_url: `${issuer.issuer}/approve.html#enr_ticket`, poll_url: `${issuer.issuer}/api/v1/enrollments/enr_12345678?poll_token=private-token`, expires_in: 900, interval: 5 });
    }
    if (String(url).includes('?poll_token=')) return Response.json({ status: 'approved', credential: issued.credential });
    return issuer.fetch(url, init);
  };
  await call('init', { account: 'alice' }); await call('deposit', { id: 'fund', amount: 10000 });
  await call('dba-link-set', { dba_account: 'dba_alice', issuer: issuer.issuer });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
});

it('appends an Excel row through the Graph proxy with the job credential and renders input into the row', async () => {
  await setup({ type: 'microsoft', operation: 'append_excel_row', params: { drive: '{{var.drive}}', item: 'wb9', table: 'Budget', row: ['{{run.trigger}}', '{{input.total}}', 7] } }, msAccess);
  expect(execution.action).toMatchObject({ type: 'microsoft', operation: 'append_excel_row', timeout_seconds: 15 });
  expect(quote.quote_microdollars).toBe(PRICES.run + PRICES.dbaJobProof);
  env.OUTBOUND_FETCH.mockImplementation(async request => {
    expect(request.url).toBe('https://devicebasedauth.org/api/v1/microsoft/proxy/drives/drv1/items/wb9/workbook/tables/Budget/rows/add');
    expect(request.headers.get('Authorization')).toBe(`DBA ${issued.credential}`);
    await verifyProof(request.headers.get('DPoP'), { method: 'POST', url: request.url, credential: issued.credential, jkt: issued.payload.cnf.jkt });
    expect(await request.json()).toEqual({ values: [['manual', '42', 7]] });
    return Response.json({ index: 3 }, { status: 201, headers: { 'DBA-Cost-Microdollars': '20' } });
  });
  const result = await executeProvider(execution, context, env, {});
  expect(result).toMatchObject({ status: 'success', http_status: 201, output_type: 'provider', response_excerpt: '{"index":3}' });
  expect(JSON.parse(result.response_headers)).toEqual({ 'dba-cost-microdollars': '20' });
  expect(JSON.stringify(result)).not.toContain(issued.credential);
  expect(runResult(result).output).toMatchObject({ type: 'provider' });
});

it('maps DBA refusals to the shared states', async () => {
  await setup({ type: 'microsoft', operation: 'append_excel_row', params: { drive: 'drv1', item: 'wb9', table: 'Budget', row: [1] } }, msAccess);
  for (const [code, status, state] of [['microsoft_scope_missing', 403, 'needs scope'], ['forbidden', 403, 'needs approval'], ['microsoft_not_installed', 409, 'needs installation'], ['microsoft_admin_consent_required', 403, 'needs admin consent']]) {
    env.OUTBOUND_FETCH.mockImplementationOnce(async () => Response.json({ error: 'refused', code }, { status }));
    const result = await executeProvider(execution, context, env, {});
    expect(result).toMatchObject({ status: 'failure', state, http_status: status });
    expect(result.error).toBe(`${state}: ${code}`);
  }
  expect(providerState('microsoft_429')).toBeNull();
});

it('builds each vendor operation, encodes path ids, refuses secrets, unknown parameters and header injection', () => {
  const render = text => text.replace('{{input.who}}', 'Bob');
  const gh = normalizeProviderAction({ type: 'github', operation: 'create_issue', params: { owner: 'acme', repo: 'api', title: 'Ping from {{input.who}}', labels: ['ops'] } });
  expect(providerRequest(gh, render)).toEqual({ method: 'POST', path: 'repos/acme/api/issues', body: { title: 'Ping from Bob', labels: ['ops'] } });
  const sheet = normalizeProviderAction({ type: 'google', operation: 'append_sheet_row', params: { spreadsheet: 's1', range: 'Log!A1', row: ['x'] } });
  expect(providerRequest(sheet, render)).toMatchObject({ path: 'sheets/v4/spreadsheets/s1/values/Log!A1:append?valueInputOption=USER_ENTERED', body: { values: [['x']] } });
  const mail = normalizeProviderAction({ type: 'google', operation: 'send_gmail', params: { to: ['a@example.com'], subject: 'Héllo', body: 'Hi {{input.who}}' } });
  const raw = providerRequest(mail, render).body.raw;
  expect(atob(raw.replace(/-/g, '+').replace(/_/g, '/'))).toContain('Subject: =?UTF-8?B?');
  const raw2 = normalizeProviderAction({ type: 'github', operation: 'request', method: 'POST', path: 'repos/acme/api/dispatches', body: { event_type: 'go' } });
  expect(providerRequest(raw2, render)).toEqual({ method: 'POST', path: 'repos/acme/api/dispatches', body: { event_type: 'go' } });

  expect(() => normalizeProviderAction({ type: 'microsoft', operation: 'send_mail', params: { to: ['a@b.example'], subject: 's', body: '{{secret.token}}' } })).toThrow(/secrets/);
  expect(() => normalizeProviderAction({ type: 'microsoft', operation: 'send_mail', params: { to: ['a@b.example'], subject: 's', body: 'b', cc: 'x' } })).toThrow(/Unknown parameter/);
  expect(() => normalizeProviderAction({ type: 'microsoft', operation: 'delete_everything', params: {} })).toThrow(/operation must be/);
  expect(() => normalizeProviderAction({ type: 'github', operation: 'request', path: '../admin' })).toThrow(/path/);
  const evil = normalizeProviderAction({ type: 'google', operation: 'send_gmail', params: { to: ['a@example.com'], subject: '{{input.who}}', body: 'x' } });
  expect(() => providerRequest(evil, () => 'x\r\nBcc: victim@example.com')).toThrow(/line breaks/);
  const slash = normalizeProviderAction({ type: 'github', operation: 'comment', params: { owner: 'acme', repo: '{{input.who}}', number: '1', body: 'x' } });
  expect(() => providerRequest(slash, () => '../../orgs')).toThrow(/valid id/);
});
