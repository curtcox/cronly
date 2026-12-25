import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { DbaLinkDO } from './durable-objects/dba-link-do.js';
import { JobDO } from './durable-objects/job-do.js';
import { SafetyDO } from './durable-objects/safety-do.js';
import { LOCAL_ACCOUNT } from './durable-objects/tally.js';
import { namespace } from '../test-utils/storage.js';
import { setSpendable } from '../test-utils/fake-tally.js';
import { fakeDbaIssuer } from '../test-utils/dba-issuer.js';
import { rpc } from './rpc/rpc.js';
import { FREE_PATHS, METER_CHARGE, freeCost } from './utils/free-paths.js';
import { price } from './utils/pricing.js';

// PRINCIPLES.md §4.1.2: every unmetered operation is documented with its worst-case cost
// compared against what metering it would cost. These tests measure the actual Durable Object
// requests and row writes (puts + deletes) across namespaces and verify the pricing doc stays
// current with `src/utils/free-paths.js`.

function instrument(env) {
  const counts = { doRequests: 0, rowWrites: 0, ops: [] };
  const wrappedObjects = new WeakSet();
  const wrapObject = (name, obj) => {
    if (wrappedObjects.has(obj)) return;
    wrappedObjects.add(obj);
    const origFetch = obj.fetch.bind(obj);
    obj.fetch = async req => {
      counts.doRequests++;
      const body = await req.clone().json().catch(() => null);
      counts.ops.push(`${name}:${body?.op || req.method}`);
      return origFetch(req);
    };
    const storage = obj.storage;
    if (storage) {
      const origPut = storage.put.bind(storage);
      storage.put = async (...args) => {
        counts.rowWrites++;
        return origPut(...args);
      };
      const origDelete = storage.delete.bind(storage);
      storage.delete = async (...args) => {
        counts.rowWrites++;
        return origDelete(...args);
      };
    }
  };
  for (const name of ['ACCOUNTS', 'JOBS', 'SAFETY', 'DBA_LINKS']) {
    const ns = env[name];
    if (!ns) continue;
    for (const obj of ns.objects.values()) wrapObject(name, obj);
    const origGet = ns.get.bind(ns);
    ns.get = id => {
      const obj = origGet(id);
      wrapObject(name, obj);
      return obj;
    };
  }
  return {
    reset() {
      counts.doRequests = 0;
      counts.rowWrites = 0;
      counts.ops = [];
    },
    read() {
      return { doRequests: counts.doRequests, rowWrites: counts.rowWrites, ops: [...counts.ops] };
    }
  };
}

async function setup() {
  const issuer = await fakeDbaIssuer();
  vi.stubGlobal('fetch', (...args) => issuer.fetch(...args));
  const env = {
    ENVIRONMENT: 'local',
    APP_ORIGIN: 'https://cronly.org',
    TOKEN_SIGNING_KEY: 'free-paths-test',
    DBA_ISSUER: issuer.issuer,
    RUN_QUEUE: { send: vi.fn(async () => {}) }
  };
  env.ACCOUNTS = namespace(AccountDO, env);
  env.JOBS = namespace(JobDO, env);
  env.SAFETY = namespace(SafetyDO, env);
  env.DBA_LINKS = namespace(DbaLinkDO, env);
  const call = (method, path, { body, auth = 'LocalDev alice', headers = {} } = {}) =>
    worker.fetch(
      new Request(`https://cronly.org${path}`, {
        method,
        headers: { ...(auth ? { Authorization: auth } : {}), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }),
      env
    );
  await rpc(env.ACCOUNTS, 'alice', 'init', { account: 'alice' });
  await rpc(env.ACCOUNTS, 'alice', 'deposit', { id: 'fund', amount: 100000 });
  await rpc(env.ACCOUNTS, 'alice', 'mutate', {
    account: 'alice',
    id: 'setup',
    operations: [
      { kind: 'actions', name: 'ping', value: { url: 'https://example.com' } },
      { kind: 'jobs', name: 'j', value: { action: 'ping', cron: '0 * * * *' } }
    ]
  });
  await rpc(env.ACCOUNTS, 'alice', 'sync-jobs');
  return { env, issuer, call, meter: instrument(env) };
}

afterEach(() => vi.unstubAllGlobals());

it('measures each free path within its declared DO request and row-write bounds', async () => {
  const { env, issuer, call, meter } = await setup();
  const cases = {
    cron_explain: () => call('POST', '/api/cron/explain', { auth: null, body: { cron: '0 9 * * 1-5' } }),
    public_quote: () => call('GET', '/api/quote?op=change', { auth: null }),
    prices_and_discovery: () => call('GET', '/api/prices', { auth: null }),
    books: () => call('GET', '/api/books', { auth: null }),
    account_quote: () => call('GET', '/api/quote?op=run&job=j'),
    dry_run_read: () => call('GET', '/api/account?dry_run=1'),
    dry_run_mutation: () => call('POST', '/api/jobs/j/run?dry_run=1', { body: {} }),
    session_read: () => call('GET', '/api/jobs'),
    account_export: () => call('GET', '/api/account/export'),
    dba_signin_start: () => call('POST', '/api/auth/dba/start', { auth: null, body: {} })
  };

  for (const [name, run] of Object.entries(cases)) {
    // Warm up one-time state (rate-limit key creation, profile init) so we measure steady-state calls.
    await run();
    meter.reset();
    const response = await run();
    expect(response.status, name).toBeLessThan(300);
    const got = meter.read();
    expect(got.doRequests, `${name} DO reqs (${got.ops.join(', ')})`).toBeLessThanOrEqual(
      FREE_PATHS[name].doRequests
    );
    expect(got.rowWrites, `${name} row writes (${got.ops.join(', ')})`).toBeLessThanOrEqual(
      FREE_PATHS[name].rowWrites
    );
  }

  // First-link bootstrap abandoned start and unfunded finish (402), plus unlink.
  const storage = env.ACCOUNTS.get('alice').storage;
  await storage.delete(LOCAL_ACCOUNT);
  meter.reset();
  const start = await call('POST', '/api/dba/link/start', { body: {} });
  expect(start.status).toBe(200);
  const startGot = meter.read();
  expect(startGot.doRequests, `abandoned start (${startGot.ops.join(', ')})`).toBeLessThanOrEqual(
    FREE_PATHS.dba_link_bootstrap_abandoned.doRequests
  );
  // Abandoned start writes rate:api, rate:dba-link, dba-oidc:<state>; expiry later adds 1 delete.
  expect(startGot.rowWrites + 1, `abandoned start writes`).toBeLessThanOrEqual(
    FREE_PATHS.dba_link_bootstrap_abandoned.rowWrites
  );

  const callback = issuer.authorize((await start.json()).url, { acct: 'unfunded-payer' });
  meter.reset();
  const failed = await call('POST', '/api/dba/link/finish', { body: callback });
  expect(failed.status).toBe(402);
  const failedGot = meter.read();
  expect(failedGot.doRequests, `failed finish (${failedGot.ops.join(', ')})`).toBeLessThanOrEqual(
    FREE_PATHS.dba_link_bootstrap_failed.doRequests
  );
  expect(failedGot.rowWrites, `failed finish writes`).toBeLessThanOrEqual(
    FREE_PATHS.dba_link_bootstrap_failed.rowWrites
  );

  // Funded first link activates and pays dba_link, then measure unlink.
  env.TALLY.fund('funded-payer', 10000);
  const start2 = await call('POST', '/api/dba/link/start', { body: {} });
  const finish2 = await call('POST', '/api/dba/link/finish', {
    body: issuer.authorize((await start2.json()).url, { acct: 'funded-payer' })
  });
  expect(finish2.status).toBe(200);
  expect((await finish2.json()).cost_microdollars).toBe(price('dba_link'));

  meter.reset();
  const unlinked = await call('DELETE', '/api/dba/link');
  expect(unlinked.status).toBe(200);
  const unlinkGot = meter.read();
  expect(unlinkGot.doRequests, `unlink (${unlinkGot.ops.join(', ')})`).toBeLessThanOrEqual(
    FREE_PATHS.dba_link_unlink.doRequests
  );
  expect(unlinkGot.rowWrites, `unlink writes`).toBeLessThanOrEqual(FREE_PATHS.dba_link_unlink.rowWrites);

  // Revocations whose charge cannot be collected, and signing out of every browser.
  const revocations = {
    key: await (await call('POST', '/api/keys', { body: { scopes: ['read'] } })).json(),
    trigger: await (await call('POST', '/api/jobs/j/triggers', { body: {} })).json()
  };
  await setSpendable(env, storage, 0);
  const paths = { key: `/api/keys/${revocations.key.id}`, trigger: `/api/jobs/j/triggers/${revocations.trigger.id}` };
  for (const [name, path] of Object.entries(paths)) {
    meter.reset();
    const response = await call('DELETE', path);
    expect(await response.json(), name).toMatchObject({ cost_microdollars: 0 });
    const got = meter.read();
    expect(got.doRequests, `${name} (${got.ops.join(', ')})`).toBeLessThanOrEqual(FREE_PATHS.unfunded_revocation.doRequests);
    expect(got.rowWrites, `${name} writes`).toBeLessThanOrEqual(FREE_PATHS.unfunded_revocation.rowWrites);
  }
  for (let n = 0; n < 20; n++) {
    await rpc(env.ACCOUNTS, 'alice', 'create-session', { id: `sis_${n}`, expires_at: Date.now() + 60000 });
  }
  meter.reset();
  expect((await call('POST', '/api/auth/logout', { body: { everywhere: true } })).status).toBe(200);
  const logoutGot = meter.read();
  expect(logoutGot.doRequests, `logout (${logoutGot.ops.join(', ')})`).toBeLessThanOrEqual(FREE_PATHS.auth_logout.doRequests);
  expect(logoutGot.rowWrites, 'logout writes').toBeLessThanOrEqual(FREE_PATHS.auth_logout.rowWrites);

  // Measure account closure on a fresh idle account (one-time exit path).
  await rpc(env.ACCOUNTS, 'bob', 'init', { account: 'bob' });
  meter.reset();
  const closed = await call('DELETE', '/api/account', {
    auth: 'LocalDev bob',
    body: { confirm: 'delete' }
  });
  expect(closed.status).toBe(200);
  const closeGot = meter.read();
  expect(closeGot.doRequests, `account close (${closeGot.ops.join(', ')})`).toBeLessThanOrEqual(
    FREE_PATHS.account_close.doRequests
  );
  expect(closeGot.rowWrites, `account close writes`).toBeLessThanOrEqual(
    FREE_PATHS.account_close.rowWrites
  );

  // Measure DBA OIDC sign-in finish for a brand-new DBA-only account.
  const signinStart = await (await call('POST', '/api/auth/dba/start', { auth: null, body: {} })).json();
  const signinCallback = issuer.authorize(signinStart.url, { acct: 'dba_newcomer' });
  meter.reset();
  const signinFinish = await call('POST', '/api/auth/dba/finish', {
    auth: null,
    body: { ...signinCallback, ticket: signinStart.ticket }
  });
  expect(signinFinish.status).toBe(200);
  const signinGot = meter.read();
  expect(signinGot.doRequests, `dba signin finish (${signinGot.ops.join(', ')})`).toBeLessThanOrEqual(
    FREE_PATHS.dba_signin_finish.doRequests
  );
  expect(signinGot.rowWrites, `dba signin finish writes`).toBeLessThanOrEqual(
    FREE_PATHS.dba_signin_finish.rowWrites
  );
});

it('verifies cronly metering adds at least METER_CHARGE resources per billed call', async () => {
  const { env, meter } = await setup();
  meter.reset();
  const receipt = await rpc(env.ACCOUNTS, 'alice', 'meter-read', { id: 'measure-meter' });
  expect(receipt.cost_microdollars).toBe(price('read'));
  const got = meter.read();
  expect(got.doRequests).toBeGreaterThanOrEqual(METER_CHARGE.doRequests);
  expect(got.rowWrites).toBeGreaterThanOrEqual(METER_CHARGE.rowWrites);
});

it('keeps every cheaper_than_metering path strictly below METER_CHARGE cost', () => {
  const meterCost = freeCost(METER_CHARGE);
  for (const [name, path] of Object.entries(FREE_PATHS)) {
    if (path.category === 'cheaper_than_metering') {
      expect(freeCost(path), name).toBeLessThan(meterCost);
    }
  }
});

it('keeps docs/business/pricing.md synced with every free path cost', () => {
  const doc = readFileSync(new URL('../docs/business/pricing.md', import.meta.url), 'utf8');
  expect(doc).toContain(`${freeCost(METER_CHARGE).toFixed(2)} µ$`);
  for (const [name, path] of Object.entries(FREE_PATHS)) {
    expect(doc, name).toContain(`| \`${name}\` | ${freeCost(path).toFixed(2)} µ$ |`);
  }
});
