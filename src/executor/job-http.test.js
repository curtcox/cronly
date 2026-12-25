import { beforeEach, expect, it, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../rpc/rpc.js';
import { beginJobAccess, finishJobAccess } from './job-coordinator.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { verifyProof } from '../vendor/devicebasedauth/credential.js';
import { executeHttp } from './http.js';
import { PRICES, price, passesFloor, floorCost } from '../utils/pricing.js';
import { COST_POLICY } from '../utils/cost-policy.js';
import { normalize, validateConfig } from '../services/definitions.js';
let env, issuer, issued, execution, context, balance;
const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const runId = 'alice:nightly:1';
const action = extra => ({ url: 'https://hashbin.org/api/content', method: 'POST', headers: { Authorization: '{{dba.hashbin.org}}' }, body: 'payload', follow_redirects: true, ...extra });
beforeEach(async () => {
  issuer = await fakeDbaIssuer();
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'job-http-test-master-with-32-bytes', OUTBOUND_FETCH: vi.fn() };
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
  await call('mutate', { account: 'alice', id: 'definitions', operations: [{ kind: 'actions', name: 'upload', value: action() }, { kind: 'jobs', name: 'nightly', value: { action: 'upload', cron: null } }] });
  await beginJobAccess(env, 'alice', 'nightly', { id: 'setup', access: { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }], lifetime_seconds: 3600 } });
  await finishJobAccess(env, 'alice', 'nightly', { id: 'finish' });
  balance = (await call('account')).balance_microdollars;
  context = { account: { id: 'alice' }, job: { name: 'nightly' }, run: { id: runId }, var: {}, secret: {}, input: {} };
});
async function claim(extra = {}) {
  await call('prepare-run', { account: 'alice', name: 'nightly', id: runId, trigger: 'manual', input: {}, ...extra });
  execution = await call('claim-run', { id: runId }); return execution;
}
it('pays for six proofs up front, binds nonce/redirect proofs, and redacts upstream echoes', async () => {
  const quote = await call('prepare-run', { account: 'alice', name: 'nightly', id: 'quote', input: {}, dry_run: true });
  expect(quote.quote_microdollars).toBe(PRICES.run + PRICES.dbaJobProof);
  await claim(); expect((await call('account')).held_microdollars).toBe(quote.quote_microdollars);
  let attempts = 0; const proofs = [];
  env.OUTBOUND_FETCH.mockImplementation(async request => {
    attempts++; const proof = request.headers.get('DPoP'); proofs.push(proof);
    expect(request.headers.get('Authorization')).toBe(`DBA ${issued.credential}`);
    await verifyProof(proof, { method: request.method, url: request.url, credential: issued.credential, jkt: issued.payload.cnf.jkt, ...(attempts === 2 ? { nonce: 'next-nonce' } : {}) });
    expect(await request.text()).toBe('payload');
    if (attempts === 1) return new Response('', { status: 401, headers: { 'DPoP-Nonce': 'next-nonce' } });
    if (attempts === 2) return new Response('', { status: 307, headers: { Location: '/second?query=yes' } });
    expect(request.url).toBe('https://hashbin.org/second?query=yes');
    return new Response(`credential=${issued.credential};proofs=${proofs.join(';')};ordinary=original-secret`, { headers: { 'X-Echo': issued.credential, 'X-Proof': proof } });
  });
  context.secret.credential = 'original-secret';
  const result = await executeHttp(execution, context, env, context.secret);
  expect(result.status).toBe('success'); expect(result.subrequests).toBe(3);
  expect(new Set(proofs).size).toBe(3); expect(result.response_excerpt).toContain('«secret:dba.');
  expect(JSON.stringify(result)).not.toContain(issued.credential);
  for (const proof of proofs) expect(JSON.stringify(result)).not.toContain(proof);
  expect(JSON.stringify(result)).not.toContain('original-secret'); expect(context.secret).toEqual({ credential: 'original-secret' });
  expect((await call('account')).balance_microdollars).toBe(balance);
});
it('looks up another site at DBA before charging, then signs only for that exact site', async () => {
  const records = { 'tasks.example.com': { name: 'tasks.example.com', namespace: 'todospace' }, 'evil.example': { name: 'evil.example', namespace: 'hashbin' } };
  const issuerFetch = env.JOB_DBA_FETCH; let down = false;
  env.JOB_DBA_FETCH = async (url, init) => {
    const name = String(url).split('/api/v1/audiences/')[1];
    if (!name) return issuerFetch(url, init);
    if (down) return new Response('down', { status: 500 });
    return records[name] ? Response.json(records[name]) : Response.json({ code: 'unknown_audience' }, { status: 404 });
  };
  const url = 'https://tasks.example.com/v1/organizations/org_1/system/run';
  await call('mutate', { account: 'alice', id: 'more', operations: [
    { kind: 'actions', name: 'digest', value: action({ url, headers: { Authorization: '{{dba.tasks.example.com}}', 'Idempotency-Key': '{{run.id}}' } }) },
    { kind: 'jobs', name: 'digest', value: { action: 'digest', cron: null } }] });
  const access = (aud, namespace = 'todospace') => ({ aud: [aud], grants: [{ actions: [`${namespace}:system:run`], limits: { spend_usd_per_month: 1 } }] });
  const funds = (await call('account')).balance_microdollars;
  const begin = (id, value) => beginJobAccess(env, 'alice', 'digest', { id, access: value });
  await expect(begin('a', access('unknown.example'))).rejects.toMatchObject({ code: 'unknown_audience', status: 400 });
  await expect(begin('b', access('evil.example', 'hashbin'))).rejects.toMatchObject({ code: 'invalid_job_access' });
  await expect(begin('c', access('app.workers.dev'))).rejects.toMatchObject({ status: 400 });
  down = true; await expect(begin('d', access('tasks.example.com'))).rejects.toMatchObject({ code: 'job_issuer_unavailable', status: 503 }); down = false;
  expect((await call('account')).balance_microdollars).toBe(funds);
  await begin('e', access('tasks.example.com'));
  expect((await finishJobAccess(env, 'alice', 'digest', { id: 'f' })).status).toBe('active');
  context.job.name = 'digest'; context.run.id = 'alice:digest:1';
  await call('prepare-run', { account: 'alice', name: 'digest', id: 'alice:digest:1', trigger: 'manual', input: {} });
  execution = await call('claim-run', { id: 'alice:digest:1' });
  env.OUTBOUND_FETCH.mockImplementation(async request => {
    expect(request.url).toBe(url); expect(request.headers.get('Idempotency-Key')).toBe('alice:digest:1');
    await verifyProof(request.headers.get('DPoP'), { method: 'POST', url, credential: issued.credential, jkt: issued.payload.cnf.jkt });
    return new Response('ok');
  });
  expect((await executeHttp(execution, context, env, {})).status).toBe('success');
  await expect(call('job-dba-proof', { name: 'digest', id: 'alice:digest:1', url: 'https://hashbin.org/x', method: 'POST' })).rejects.toMatchObject({ code: 'invalid_job_destination' });
});
it('refuses cross-origin redirects before sending another credential or proof', async () => {
  await claim(); env.OUTBOUND_FETCH.mockResolvedValue(new Response('', { status: 307, headers: { Location: 'https://subetha.us/api/publish' } }));
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'invalid_job_destination' });
  expect(env.OUTBOUND_FETCH).toHaveBeenCalledTimes(1);
});
it('limits repeated nonce challenges to six paid HTTP attempts', async () => {
  await claim(); env.OUTBOUND_FETCH.mockImplementation(async () => new Response('', { status: 401, headers: { 'DPoP-Nonce': 'keep-challenging' } }));
  const result = await executeHttp(execution, context, env, {});
  expect(result.status).toBe('failure'); expect(result.subrequests).toBe(6); expect(env.OUTBOUND_FETCH).toHaveBeenCalledTimes(6);
  await expect(call('job-dba-proof', { name: 'nightly', id: runId, url: action().url, method: 'POST' })).rejects.toMatchObject({ code: 'subrequest_limit' });
});
it('cannot sign before the hold is claimed, or for another destination', async () => {
  await call('prepare-run', { account: 'alice', name: 'nightly', id: runId, input: {} });
  await expect(call('job-dba-proof', { name: 'nightly', id: runId, method: 'POST', url: action().url })).rejects.toMatchObject({ code: 'invalid_capability' });
  await call('claim-run', { id: runId });
  for (const url of ['http://hashbin.org/api', 'https://other.hashbin.org/api', 'https://hashbin.org:444/api', 'https://subetha.us/api']) {
    await expect(call('job-dba-proof', { name: 'nightly', id: runId, method: 'POST', url })).rejects.toMatchObject({ code: 'invalid_job_destination' });
  }
});
it('stops a claimed job when disabled or unlinked, with no outgoing call', async () => {
  await claim(); await call('toggle-job', { account: 'alice', name: 'nightly', id: 'disable', enabled: false });
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'job_access_unavailable' });
  await call('toggle-job', { account: 'alice', name: 'nightly', id: 'enable', enabled: true }); await call('dba-unlink');
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'job_access_unavailable' }); expect(env.OUTBOUND_FETCH).not.toHaveBeenCalled();
});
it('checks the global link and signed revocation watch even when the local row looks active', async () => {
  await claim(); await rpc(env.DBA_LINKS, 'dba_alice', 'release', { account: 'alice' });
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'job_access_unavailable' });
  await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  const tx = env.DBA_REVOCATIONS.objects.get('global').storage; const key = `w:${issued.payload.cid}`; const watch = await tx.get(key);
  await tx.put(key, { ...watch, revoked: true });
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'job_access_unavailable' }); expect(env.OUTBOUND_FETCH).not.toHaveBeenCalled();
});
it('enforces the authorizing API key after claim', async () => {
  const tx = env.ACCOUNTS.objects.get('alice').storage;
  await tx.put('key:scoped', { expires_at: Date.now() + 3600000, revoked: false, daily_spend_microdollars: 10000 });
  await claim({ key_id: 'scoped' }); await tx.put('key:scoped', { expires_at: Date.now() + 3600000, revoked: true });
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'invalid_auth' }); expect(env.OUTBOUND_FETCH).not.toHaveBeenCalled();
});
it('uses the minimum proof surcharge that passes its measured floor', () => {
  expect(price('dba_job_proof')).toBe(22); expect(passesFloor('dba_job_proof')).toBe(true);
  expect((price('dba_job_proof') - 1) * COST_POLICY.revenueKept).toBeLessThan(floorCost('dba_job_proof', {}, {}, price('dba_job_proof') - 1));
  for (const op of ['run', 'hook']) for (let dba = 0; dba <= 6; dba++) expect(passesFloor(op, normalize('actions', action()), { dba })).toBe(true);
});
it('accepts only whole Authorization templates and refuses keys in bodies, URLs or DPoP', () => {
  const invalid = [
    action({ body: '{{dba.hashbin.org}}' }),
    action({ url: 'https://hashbin.org/{{dba.hashbin.org}}' }),
    action({ headers: { Authorization: 'DBA {{dba.hashbin.org}}' } }),
    action({ headers: { Authorization: '{{dba.github.com}}' } }),
    action({ headers: { Authorization: '{{dba.cronly.org}}' } }),
    action({ headers: { Authorization: '{{dba.10.0.0.1}}' } }),
    action({ headers: { Authorization: '{{dba.Tasks.example.com}}' } }),
    action({ body: '{{dba.tasks.example.com}}' }),
    action({ headers: { Authorization: '{{dba.hashbin.org}}', DPoP: 'custom-proof' } }),
    action({ headers: { Authorization: '{{dba.cronly.org}}' } }),
    action({ headers: { Authorization: '{{dba.hashbin.org}}', authorization: '{{dba.subetha.us}}' } })
  ];
  for (const value of invalid) expect(() => validateConfig({ actions: { upload: normalize('actions', value) }, jobs: {}, secrets: {}, variables: {} }, { created_at: Date.now() })).toThrow();
});

it('refuses an unfunded run before creating a proof or issuing HTTP', async () => {
  await call('reserve', { id: 'all-credit', amount: balance, kind: 'run' });
  await expect(claim()).rejects.toMatchObject({ status: 402 });
  await expect(call('job-dba-proof', { name: 'nightly', id: runId, url: action().url, method: 'POST' })).rejects.toMatchObject({ code: 'invalid_capability' });
  expect(env.OUTBOUND_FETCH).not.toHaveBeenCalled();
});
it('keeps proof bookkeeping within the six-write and eighteen-request allowance', async () => {
  await claim();
  let writes = 0, reads = 0, requests = 0;
  for (const ns of [env.ACCOUNTS, env.DBA_LINKS, env.DBA_REVOCATIONS]) {
    for (const object of ns.objects.values()) {
      const tx = object.storage; const put = tx.put.bind(tx); const get = tx.get.bind(tx);
      tx.put = async (...args) => { writes++; return put(...args); };
      tx.get = async (...args) => { reads++; return get(...args); };
    }
    const get = ns.get.bind(ns);
    ns.get = id => ({ fetch: async request => { requests++; return get(id).fetch(request); } });
  }
  for (let index = 0; index < 6; index++) {
    // The three private RPCs made for each actual HTTP attempt.
    const signed = await call('job-dba-proof', { name: 'nightly', id: runId, method: 'POST', url: action().url });
    await rpc(env.DBA_LINKS, signed.dba_account, 'get');
    await rpc(env.DBA_REVOCATIONS, 'global', 'watch-status', { cid: signed.cid, account: 'alice', name: 'nightly' });
  }
  expect(writes).toBe(6); expect(requests).toBe(18); expect(reads).toBeLessThanOrEqual(150);
});

it('keeps local transport proofs bound to the real URL across nonce and absolute local redirects', async () => {
  env.LOCAL_JOINED_ORIGINS = JSON.stringify({ 'hashbin.org': 'http://localhost:18788', 'cronly.org': 'http://localhost:18789', 'subetha.us': 'http://localhost:18790' });
  await claim(); let attempts = 0;
  env.OUTBOUND_FETCH.mockImplementation(async request => {
    attempts++;
    expect(new URL(request.url).origin).toBe('http://localhost:18788');
    await verifyProof(request.headers.get('DPoP'), { method: request.method, url: request.url, credential: issued.credential, jkt: issued.payload.cnf.jkt, ...(attempts === 2 ? { nonce: 'local-nonce' } : {}) });
    expect(await request.text()).toBe('payload');
    if (attempts === 1) return new Response('', { status: 401, headers: { 'DPoP-Nonce': 'local-nonce' } });
    if (attempts === 2) return new Response('', { status: 307, headers: { Location: 'http://localhost:18788/next?ok=1' } });
    expect(request.url).toBe('http://localhost:18788/next?ok=1'); return new Response('ok');
  });
  expect(await executeHttp(execution, context, env, {})).toMatchObject({ status: 'success', subrequests: 3 });
  await expect(call('job-dba-proof', { name: 'nightly', id: runId, url: 'http://localhost:18788/private', method: 'POST' })).rejects.toMatchObject({ code: 'invalid_job_destination' });
});
it('ignores local transport in production and refuses arbitrary or cross-sibling loopback destinations', async () => {
  env.LOCAL_JOINED_ORIGINS = JSON.stringify({ 'hashbin.org': 'http://localhost:18788', 'cronly.org': 'http://localhost:18789', 'subetha.us': 'http://localhost:18790' });
  await claim();
  env.OUTBOUND_FETCH.mockResolvedValue(new Response('', { status: 307, headers: { Location: 'http://localhost:18790/private' } }));
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'blocked_destination' });
  expect(env.OUTBOUND_FETCH).toHaveBeenCalledTimes(1);
  env.ENVIRONMENT = 'production';
  env.OUTBOUND_FETCH.mockImplementation(async request => { expect(new URL(request.url).origin).toBe('https://hashbin.org'); return new Response('ok'); });
  expect((await executeHttp(execution, context, env, {})).status).toBe('success');
});
it('does not allow local mode to turn an ordinary HTTP action into an internal request', async () => {
  env.LOCAL_JOINED_ORIGINS = JSON.stringify({ 'hashbin.org': 'http://localhost:18788' });
  const plain = { ...execution, action: normalize('actions', { url: 'http://localhost:18788/private' }) };
  await expect(executeHttp(plain, context, env, {})).rejects.toMatchObject({ code: 'blocked_destination' });
  await claim();
  await expect(executeHttp(execution, context, env, {})).rejects.toMatchObject({ code: 'invalid_local_transport' });
  expect(env.OUTBOUND_FETCH).not.toHaveBeenCalled();
});
