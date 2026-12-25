// Lists and results for devicebasedauth.org grants limited to job resources (`job:pages--*`),
// as browser apps hold them: job lists and unfiltered runs are filtered, run details follow the
// run's job, and quotes and dry runs work for matching jobs. Kit apps name jobs
// `<namespace>--<name>`; namespaces never contain `--`, so `pages--*` never reaches
// `pages-pro--x` or `pages-x`.
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { namespace, openSafety } from '../../test-utils/storage.js';
import { fakeDbaIssuer, dbaObjects } from '../../test-utils/dba-issuer.js';
import { rpc } from '../rpc/rpc.js';
import { price } from '../utils/pricing.js';

const ORIGIN = 'https://cronly.org';
const JOBS = ['other', 'pages--a', 'pages--b', 'pages-pro--x', 'pages-x'];
let env; let dba; let owner;
beforeEach(async () => {
  dba = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  env = { ENVIRONMENT: 'production', SAFETY: openSafety, APP_ORIGIN: ORIGIN, DBA_ISSUER: dba.issuer, RUN_QUEUE: { send: vi.fn() } };
  Object.assign(env, { ACCOUNTS: namespace(AccountDO, env), JOBS: namespace(JobDO, env), DBA_LINKS: namespace(DbaLinkDO, env) }, dbaObjects(env));
  await rpc(env.ACCOUNTS, 'alice', 'init', { account: 'alice' });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await rpc(env.ACCOUNTS, 'alice', 'dba-link-set', { dba_account: 'dba_alice', subject: 'dba_alice', issuer: dba.issuer });
  await rpc(env.ACCOUNTS, 'alice', 'deposit', { id: 'deposit-1', amount: 1000000 });
  await rpc(env.ACCOUNTS, 'alice', 'mutate', { account: 'alice', id: 'defs', operations: [{ kind: 'actions', name: 'ping', value: { url: 'https://example.com' } }, ...JOBS.map(name => ({ kind: 'jobs', name, value: { action: 'ping', cron: null } }))] });
  await rpc(env.ACCOUNTS, 'alice', 'sync-jobs');
  owner = await dba.device({ acct: 'dba_alice', grants: [{ actions: ['cronly:read', 'cronly:run'] }] });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function send(device, method, path, body) {
  const url = `${ORIGIN}${path}`;
  const response = await worker.fetch(new Request(url, { method, headers: { ...await device.headers(method, url), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: response.status, body: await response.json() };
}
const pages = (actions = ['cronly:read', 'cronly:run'], extra = {}) => dba.device({ acct: 'dba_alice', grants: [{ actions, resources: ['job:pages--*'], ...extra }] });
const names = result => result.body.items.map(item => item.name);
/** One queued run per job, started by an unrestricted device; returns run ids by job. */
async function runAll() {
  const ids = {};
  for (const name of JOBS) ids[name] = (await send(owner, 'POST', `/api/jobs/${name}/run`, {})).body.run.id;
  return ids;
}

it('lists only the jobs matching the granted prefixes', async () => {
  const device = await pages();
  const all = await send(device, 'GET', '/api/jobs');
  expect(all.status).toBe(200);
  expect(names(all)).toEqual(['pages--a', 'pages--b']);
  expect(all.body.items[0]).toMatchObject({ name: 'pages--a', value: { action: 'ping', cron: null, max_run_microdollars: price('run', { type: 'http' }) }, runtime: expect.anything() });
  expect(names(await send(device, 'GET', '/api/jobs?prefix=pages--a'))).toEqual(['pages--a']);
  // A prefix wider than the grant is narrowed to it; one outside it shows nothing.
  expect(names(await send(device, 'GET', '/api/jobs?prefix=pages-'))).toEqual(['pages--a', 'pages--b']);
  expect(await send(device, 'GET', '/api/jobs?prefix=pages-pro')).toMatchObject({ status: 200, body: { items: [] } });
  expect(dba.online.calls).toHaveLength(0);
});

it('lists every job, or a prefix of them, for an unrestricted caller', async () => {
  expect(names(await send(owner, 'GET', '/api/jobs'))).toEqual(JOBS);
  expect(names(await send(owner, 'GET', '/api/jobs?prefix=pages-'))).toEqual(['pages--a', 'pages--b', 'pages-pro--x', 'pages-x']);
  expect(await send(owner, 'GET', '/api/jobs?prefix=Pages*')).toMatchObject({ status: 400, body: { code: 'invalid_prefix' } });
});

it('filters unfiltered runs to the granted jobs and meters only those', async () => {
  await runAll();
  const device = await pages();
  const runs = await send(device, 'GET', '/api/runs');
  expect(runs.status).toBe(200);
  expect(new Set(runs.body.items.map(run => run.job))).toEqual(new Set(['pages--a', 'pages--b']));
  expect(runs.body.cost_microdollars).toBe(price('read', { job_count: 2 }, { dba: true }));
  expect(new Set((await send(device, 'GET', '/api/runs?prefix=pages--b')).body.items.map(run => run.job))).toEqual(new Set(['pages--b']));
  expect(new Set((await send(owner, 'GET', '/api/runs?prefix=pages-')).body.items.map(run => run.job))).toEqual(new Set(['pages--a', 'pages--b', 'pages-pro--x', 'pages-x']));
});

it('opens a run only when its job matches the grant', async () => {
  const ids = await runAll();
  const device = await pages();
  expect(await send(device, 'GET', `/api/runs/${ids['pages--a']}`)).toMatchObject({ status: 200, body: { run: { id: ids['pages--a'], job: 'pages--a' }, result: { id: ids['pages--a'], job: 'pages--a', status: 'queued', trigger: 'manual', output: null } } });
  for (const name of ['pages-pro--x', 'pages-x', 'other']) expect(await send(device, 'GET', `/api/runs/${ids[name]}`)).toMatchObject({ status: 403, body: { code: 'insufficient_scope' } });
  // A missing run of a granted job is not found; any other missing run looks like one outside the grant.
  expect(await send(device, 'GET', '/api/runs/alice:pages--a:manual:missing')).toMatchObject({ status: 404, body: { code: 'not_found' } });
  for (const id of ['alice:pages-x:manual:missing', 'alice:nope', 'bob:pages--a:manual:1']) expect(await send(device, 'GET', `/api/runs/${id}`)).toMatchObject({ status: 403, body: { code: 'insufficient_scope' } });
  expect(await send(owner, 'GET', '/api/runs/alice:nope')).toMatchObject({ status: 404 });
});

it('quotes matching jobs and dry-runs them without charging', async () => {
  const device = await pages();
  const before = (await rpc(env.ACCOUNTS, 'alice', 'account')).balance_microdollars;
  expect(await send(device, 'POST', '/api/jobs/pages--a/run?dry_run=1', {})).toMatchObject({ status: 200, body: { quote_microdollars: expect.any(Number) } });
  expect(await send(device, 'POST', '/api/jobs/pages-x/run?dry_run=1', {})).toMatchObject({ status: 403, body: { code: 'insufficient_scope' } });
  expect(env.RUN_QUEUE.send).not.toHaveBeenCalled();
  expect((await rpc(env.ACCOUNTS, 'alice', 'account')).balance_microdollars).toBe(before);
  // Quoting reads of unfiltered runs counts only the granted jobs that have runs.
  await runAll();
  expect(await send(device, 'GET', '/api/quote?op=run&job=pages--a')).toMatchObject({ status: 200, body: { quote_microdollars: price('run', { type: 'http' }, { dba: true }), cost_microdollars: 0 } });
  for (const job of ['pages-x', 'pages-pro--x']) expect(await send(device, 'GET', `/api/quote?op=run&job=${job}`)).toMatchObject({ status: 403, body: { code: 'insufficient_scope' } });
  expect((await send(device, 'GET', '/api/quote?op=read&resource=runs')).body.quote_microdollars).toBe(price('read', { job_count: 2 }));
  expect((await send(device, 'GET', '/api/quote?op=read&resource=runs&prefix=pages--a')).body.quote_microdollars).toBe(price('read', { job_count: 1 }));
  expect((await send(owner, 'GET', '/api/quote?op=read&resource=runs')).body.quote_microdollars).toBe(price('read', { job_count: JOBS.length }));
});

it('still refuses everything without a job resource', async () => {
  const device = await pages(['cronly:read', 'cronly:run', 'cronly:change']);
  const requests = [
    ['GET', '/api/account'],
    ['GET', '/api/config'],
    ['PUT', '/api/config', {}],
    ['GET', '/api/actions/ping'],
    ['POST', '/api/actions/ping/test', {}],
    ['GET', '/api/runs?job=_test:ping'],
    ['GET', '/api/upcoming'],
    ['GET', '/api/jobs/pages-x'],
    ['POST', '/api/jobs/pages-pro--x/run', {}]
  ];
  for (const [method, path, body] of requests) {
    expect([method, path, await send(device, method, path, body)]).toMatchObject([method, path, { status: 403, body: { code: 'insufficient_scope' } }]);
  }
  const mcp = await send(device, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'balance', arguments: {} } });
  expect(mcp.status).toBe(403);
  expect(env.RUN_QUEUE.send).not.toHaveBeenCalled();
});

it('lists through a grant only DBA can decide when the list names a prefix', async () => {
  env.DBA_API_KEY = 'test-online-key';
  const device = await pages(['cronly:read'], { require: { online: true } });
  // Without a prefix there is no single resource to ask DBA about, so nothing is bought.
  expect(await send(device, 'GET', '/api/jobs')).toMatchObject({ status: 403, body: { code: 'insufficient_scope', cost_microdollars: 0 } });
  expect(dba.online.calls).toHaveLength(0);
  const listed = await send(device, 'GET', '/api/jobs?prefix=pages--');
  expect(listed.status).toBe(200);
  expect(names(listed)).toEqual(['pages--a', 'pages--b']);
  expect(dba.online.calls).toEqual([expect.objectContaining({ action: 'cronly:read', resource: 'job:pages--*' })]);
  expect(listed.body.cost_microdollars).toBeGreaterThanOrEqual(price('dba_decision'));
  // Quotes never buy a decision.
  expect(await send(device, 'GET', '/api/quote?op=read&resource=runs&prefix=pages--')).toMatchObject({ status: 403, body: { code: 'insufficient_scope' } });
  expect(dba.online.calls).toHaveLength(1);
});
