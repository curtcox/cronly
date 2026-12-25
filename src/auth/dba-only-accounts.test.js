import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { dbaObjects, fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../rpc/rpc.js';
import { PRICES, price } from '../utils/pricing.js';

const ORIGIN = 'https://cronly.org';
let env;
let dba;

beforeEach(async () => {
  dba = await fakeDbaIssuer();
  vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  env = {
    ENVIRONMENT: 'production',
    APP_ORIGIN: ORIGIN,
    DBA_ISSUER: dba.issuer,
    TOKEN_SIGNING_KEY: 'dba-only-accounts-signing-key',
    DBA_API_KEY: 'dba-online-api-key',
    RUN_QUEUE: { send: vi.fn(async () => {}) }
  };
  Object.assign(
    env,
    {
      ACCOUNTS: namespace(AccountDO, env),
      JOBS: namespace(JobDO, env),
      DBA_LINKS: namespace(DbaLinkDO, env)
    },
    dbaObjects(env)
  );
});

afterEach(() => vi.unstubAllGlobals());

async function req(method, path, { headers = {}, body } = {}) {
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }),
    env
  );
  return { status: response.status, body: await response.json() };
}

async function signInWithDba(acct) {
  const started = await req('POST', '/api/auth/dba/start', { body: {} });
  expect(started.status).toBe(200);
  const callback = dba.authorize(started.body.url, { acct });
  return req('POST', '/api/auth/dba/finish', {
    body: { ...callback, ticket: started.body.ticket }
  });
}

it('creates a DBA-only account from a loopback callback and preserves the workspace callback', async () => {
  const started = await req('POST', '/api/auth/dba/start', { body: { terminal_port: 53001 } });
  const params = dba.authorize(started.body.url, { acct: 'acct_terminal' });
  const callback = await worker.fetch(new Request(
    `${ORIGIN}/auth/dba/callback?${new URLSearchParams(params)}`
  ), env);
  expect(callback.status).toBe(303);
  const local = new URL(callback.headers.get('Location'));
  expect(local.origin).toBe('http://127.0.0.1:53001');
  const finish = await req('POST', '/api/auth/dba/finish', {
    body: { ...Object.fromEntries(local.searchParams), ticket: started.body.ticket }
  });
  expect(finish).toMatchObject({ status: 200, body: { account: 'dba_acct_terminal', created: true } });

  env.ASSETS = { fetch: vi.fn(async () => new Response('workspace')) };
  const regular = await worker.fetch(new Request(`${ORIGIN}/auth/dba/callback?state=old-state`), env);
  expect(await regular.text()).toBe('workspace');
  expect(new URL(env.ASSETS.fetch.mock.calls[0][0].url).pathname).toBe('/app.html');
});

describe('DBA-only accounts (no Clerk) and unified session read pricing', () => {
  it('creates an account via DBA OIDC sign-in without Clerk and reaches every ACCOUNT_SESSION route', async () => {
    const first = await signInWithDba('acct_solo');
    expect(first).toMatchObject({
      status: 200,
      body: {
        account: 'dba_acct_solo',
        dba_account: 'acct_solo',
        created: true,
        cost_microdollars: 0
      }
    });
    expect(first.body.token).toMatch(/^crs_/);
    const headers = { Authorization: `Bearer ${first.body.token}` };

    // Fund the verified DBA account's cronly allowance in tally.
    env.TALLY.fund('acct_solo', 100000);

    // Single-object reads are free, and ACCOUNT_SESSION routes all work without Clerk.
    expect(await req('GET', '/api/account', { headers })).toMatchObject({
      status: 200,
      body: { id: 'dba_acct_solo', cost_microdollars: 0 }
    });
    expect(await req('GET', '/api/account/export', { headers })).toMatchObject({
      status: 200,
      body: { format: 'cronly-account-export/1', cost_microdollars: 0 }
    });
    const createdKey = await req('POST', '/api/keys', {
      headers,
      body: { name: 'ci', scopes: ['read'] }
    });
    expect(createdKey).toMatchObject({
      status: 200,
      body: { cost_microdollars: PRICES.change, token: expect.stringMatching(/^crk_/) }
    });

    // Returning sign-in reuses the existing account.
    const second = await signInWithDba('acct_solo');
    expect(second).toMatchObject({
      status: 200,
      body: { account: 'dba_acct_solo', created: false }
    });

    // Logout immediately revokes the session token.
    expect(await req('POST', '/api/auth/logout', { headers, body: {} })).toMatchObject({
      status: 200,
      body: { signed_out: true }
    });
    expect(await req('GET', '/api/account', { headers })).toMatchObject({
      status: 401,
      body: { code: 'invalid_auth' }
    });

    // Closing the account works via DBA OIDC sign-in and prevents future sign-ins.
    const secondHeaders = { Authorization: `Bearer ${second.body.token}` };
    expect(await req('DELETE', '/api/account', { headers: secondHeaders, body: { confirm: 'delete' } })).toMatchObject({
      status: 200,
      body: { closed: true }
    });
    expect(await req('GET', '/api/account', { headers: secondHeaders })).toMatchObject({
      status: 403,
      body: { code: 'account_closed' }
    });
    expect(await signInWithDba('acct_solo')).toMatchObject({
      status: 403,
      body: { code: 'account_closed' }
    });
  });

  it('signs into an existing linked Clerk account when that DBA identity signs in', async () => {
    await rpc(env.ACCOUNTS, 'clerk_alice', 'init', { account: 'clerk_alice' });
    await rpc(env.DBA_LINKS, 'acct_existing', 'claim', { account: 'clerk_alice' });
    await rpc(env.ACCOUNTS, 'clerk_alice', 'dba-link-set', {
      dba_account: 'acct_existing',
      subject: 'acct_existing',
      issuer: dba.issuer
    });

    const signed = await signInWithDba('acct_existing');
    expect(signed).toMatchObject({
      status: 200,
      body: { account: 'clerk_alice', dba_account: 'acct_existing', created: false }
    });
  });

  it('allows cronly:account to reach ACCOUNT_SESSION routes only after online step-up approval', async () => {
    const signed = await signInWithDba('acct_stepup');
    const account = signed.body.account;
    env.TALLY.fund('acct_stepup', 100000);
    await rpc(env.ACCOUNTS, account, 'tally-refresh');

    const device = await dba.device({
      acct: 'acct_stepup',
      grants: [{ actions: ['cronly:session', 'cronly:account'] }]
    });

    // Ungated/non-stepped-up allow is refused even when DBA answers allow: true.
    dba.online.answer = { allow: true };
    expect(
      await req('GET', '/api/account/export', {
        headers: await device.headers('GET', `${ORIGIN}/api/account/export`)
      })
    ).toMatchObject({
      status: 403,
      body: { code: 'step_up_not_granted', cost_microdollars: price('dba_decision') }
    });

    // Timeout-only gate approval is also refused for cronly:account.
    dba.online.answer = { allow: true, gates: [{ by: 'timeout' }] };
    expect(
      await req('GET', '/api/account/export', {
        headers: await device.headers('GET', `${ORIGIN}/api/account/export`)
      })
    ).toMatchObject({
      status: 403,
      body: { code: 'step_up_not_granted' }
    });

    // A person-answered gate (step-up) grants ACCOUNT_SESSION for this one request.
    dba.online.answer = { allow: true, gates: [{ by: 'answer' }] };
    expect(
      await req('GET', '/api/account/export', {
        headers: await device.headers('GET', `${ORIGIN}/api/account/export`)
      })
    ).toMatchObject({
      status: 200,
      body: { format: 'cronly-account-export/1', cost_microdollars: price('dba_decision') }
    });
    expect(
      await req('POST', '/api/keys', {
        headers: await device.headers('POST', `${ORIGIN}/api/keys`),
        body: { name: 'stepped', scopes: ['read'] }
      })
    ).toMatchObject({
      status: 200,
      body: {
        cost_microdollars: price('dba_decision') + PRICES.change,
        token: expect.stringMatching(/^crk_/)
      }
    });
  });

  it('prices single-object reads free and unfiltered /api/runs metered across all session types (§4.2.3a)', async () => {
    const signed = await signInWithDba('acct_reads');
    const account = signed.body.account;
    env.TALLY.fund('acct_reads', 100000);
    await rpc(env.ACCOUNTS, account, 'tally-refresh');
    await rpc(env.ACCOUNTS, account, 'mutate', {
      account,
      id: 'defs',
      operations: [
        { kind: 'actions', name: 'ping', value: { url: 'https://example.com' } },
        { kind: 'jobs', name: 'j', value: { action: 'ping', cron: null } }
      ]
    });
    await rpc(env.ACCOUNTS, account, 'sync-jobs');

    const oidcHeaders = { Authorization: `Bearer ${signed.body.token}` };
    const device = await dba.device({
      acct: 'acct_reads',
      grants: [{ actions: ['cronly:session'] }]
    });

    // Single-object reads are free for both DBA OIDC and DBA device sessions.
    for (const path of ['/api/account', '/api/config', '/api/jobs', '/api/keys', '/api/runs?job=j']) {
      if (path === '/api/runs?job=j') {
        await env.ACCOUNTS.get(account).storage.put('job-index:j', { name: 'j', account });
      }
      expect(await req('GET', path, { headers: oidcHeaders }), `oidc ${path}`).toMatchObject({
        status: 200,
        body: { cost_microdollars: 0 }
      });
      expect(
        await req('GET', path, { headers: await device.headers('GET', `${ORIGIN}${path}`) }),
        `device ${path}`
      ).toMatchObject({
        status: 200,
        body: { cost_microdollars: 0 }
      });
    }

    // Unfiltered GET /api/runs is metered for both sessions (and dry_run quotes it free).
    expect(await req('GET', '/api/runs?dry_run=1', { headers: oidcHeaders })).toMatchObject({
      status: 200,
      body: { dry_run: true, quote_microdollars: price('read', { job_count: 0 }), cost_microdollars: 0 }
    });
    expect(await req('GET', '/api/runs', { headers: oidcHeaders })).toMatchObject({
      status: 200,
      body: { cost_microdollars: price('read', { job_count: 0 }) }
    });
    expect(
      await req('GET', '/api/runs', { headers: await device.headers('GET', `${ORIGIN}/api/runs`) })
    ).toMatchObject({
      status: 200,
      body: { cost_microdollars: price('read', { job_count: 0 }, { dba: true }) }
    });

    // LocalDev/Clerk session behaves identically to DBA OIDC sign-in.
    const localEnv = { ...env, ENVIRONMENT: 'local' };
    const localRuns = await worker.fetch(
      new Request(`${ORIGIN}/api/runs`, { headers: { Authorization: `LocalDev ${account}` } }),
      localEnv
    );
    expect(localRuns.status).toBe(200);
    expect((await localRuns.json()).cost_microdollars).toBe(price('read', { job_count: 0 }));
  });
});

it('signs out of every browser at once, and refuses an unclear request', async () => {
  const [here, elsewhere] = [await signInWithDba('acct_solo'), await signInWithDba('acct_solo')];
  const as = ({ body }) => ({ headers: { Authorization: `Bearer ${body.token}` } });
  expect(await req('POST', '/api/auth/logout', { ...as(here), body: { everywhere: 'yes' } })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  expect(await req('GET', '/api/account', as(elsewhere))).toMatchObject({ status: 200 });
  expect(await req('POST', '/api/auth/logout', { ...as(here), body: { everywhere: true } })).toMatchObject({ status: 200, body: { signed_out: true, everywhere: true } });
  for (const session of [here, elsewhere]) expect(await req('GET', '/api/account', as(session))).toMatchObject({ status: 401 });
});
