// Prose through devicebasedauth.org's Claude broker (DBA B13 AN8): the account's own approved
// credential signs each model call; cronly holds no Anthropic key and charges a flat fee.
import { it, expect, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';
import { withProseAccess, proseApi } from '../../test-utils/prose-access.js';
import { verifyProof } from '../vendor/devicebasedauth/credential.js';
import { PRICES } from '../utils/pricing.js';
import { LLM_POLICY } from '../utils/llm-policy.js';

const cron = { cron: '0 9 * * 1-5', confidence: 0.95, alternatives: [] };
async function setup() {
  const env = { ENVIRONMENT: 'local', SECRETS_MASTER_KEY: 'prose-access-test-master-32-bytes!', LLM_FETCH: vi.fn() };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  await rpc(env.ACCOUNTS, 'a', 'init', { account: 'a' }); await rpc(env.ACCOUNTS, 'a', 'deposit', { id: 'fund', amount: 5000000 });
  return env;
}
const balance = async env => (await rpc(env.ACCOUNTS, 'a', 'account')).balance_microdollars;

it('asks the owner for one model with prose tools and a budget, then signs broker calls with the approved credential', async () => {
  const env = await setup();
  const before = await balance(env);
  const access = await withProseAccess(env, 'a', { body: { budget_usd_per_month: 2.5, payers: ['link', 'balance'] } });
  expect(access.started).toMatchObject({ http: 200, status: 'pending', approval_url: expect.stringContaining('/approve.html#enr_'), cost_microdollars: PRICES.dbaJob });
  expect(JSON.stringify(access.started)).not.toContain('private-token');
  expect(access.enrollments[0]).toMatchObject({ aud: ['devicebasedauth.org'], requested_by: 'https://cronly.org', requested_account: 'dba_a', device: { name: 'cronly.org prose' },
    grants: [{ actions: ['dba:models:invoke'], resources: [`claude/${LLM_POLICY.model}`], limits: { spend_usd_per_month: 2.5, payers: ['link', 'balance'], max_output_tokens: LLM_POLICY.maxOutputTokens, tools: ['function:list_jobs', 'function:recent_runs', 'function:projection'] } }] });
  expect(access.finished).toMatchObject({ http: 200, status: 'active', cid: access.issued.payload.cid, cost_microdollars: PRICES.dbaJob });
  expect(await proseApi(env, 'a', '/api/prose/access')).toMatchObject({ http: 200, cid: access.issued.payload.cid, renew_at: expect.any(Number) });
  expect(before - await balance(env)).toBe(2 * PRICES.dbaJob);

  let attempts = 0;
  env.LLM_FETCH.mockImplementation(async (url, init) => {
    attempts++;
    expect(url).toBe(`${access.issuer.issuer}/api/v1/claude/messages`);
    expect(init.headers.Authorization).toBe(`DBA ${access.issued.credential}`);
    await verifyProof(init.headers.DPoP, { method: 'POST', url, credential: access.issued.credential, jkt: access.issued.payload.cnf.jkt, ...(attempts === 2 ? { nonce: 'n1' } : {}) });
    if (attempts === 1) return new Response('', { status: 401, headers: { 'DPoP-Nonce': 'n1' } });
    expect(JSON.parse(init.body)).toMatchObject({ model: LLM_POLICY.model, max_tokens: LLM_POLICY.maxOutputTokens });
    expect(JSON.parse(init.body).metadata).toBeUndefined();
    return Response.json({ content: [{ type: 'text', text: JSON.stringify(cron) }], stop_reason: 'end_turn' }, { headers: { 'DBA-Cost-Microdollars': '41' } });
  });
  const mid = await balance(env);
  const result = await proseApi(env, 'a', '/api/prose/to-cron', 'POST', { text: 'Weekdays at nine' }, { 'Idempotency-Key': 'p1' });
  expect(result).toMatchObject({ http: 200, cron: '0 9 * * 1-5', cost_microdollars: PRICES.proseBase, dba_cost_microdollars: 41 });
  expect(mid - await balance(env)).toBe(PRICES.proseBase);
});

it('refuses prose without approved access before any hold, and says what to do', async () => {
  const env = await setup();
  const before = await balance(env);
  expect(await proseApi(env, 'a', '/api/prose/ask', 'POST', { text: 'What ran?' })).toMatchObject({ http: 409, code: 'prose_access_needed' });
  await withProseAccess(env, 'a', { finish: false });
  expect(await proseApi(env, 'a', '/api/prose/ask', 'POST', { text: 'What ran?' })).toMatchObject({ http: 409, code: 'prose_access_needed', error: expect.stringContaining('/api/prose/access/finish') });
  expect(before - await balance(env)).toBe(PRICES.dbaJob);
  expect(env.LLM_FETCH).not.toHaveBeenCalled();
  // Dry runs still quote the flat fee.
  expect(await proseApi(env, 'a', '/api/prose/ask?dry_run=1', 'POST', { text: 'What ran?' })).toMatchObject({ http: 200, quote_microdollars: PRICES.proseBase });
});

it('records a denied approval, refuses a second setup while one is live, and validates the request', async () => {
  const env = await setup();
  const denied = await withProseAccess(env, 'a', { approve: 'denied' });
  expect(denied.finished).toMatchObject({ http: 200, status: 'denied' });
    expect((await rpc(env.ACCOUNTS, 'a', 'prose-access-status'))).toMatchObject({ status: 'denied' });
  // A denied setup may be replaced.
  denied.approve = 'approved';
  expect((await proseApi(env, 'a', '/api/prose/access', 'POST', { budget_usd_per_month: 1 }, { 'Idempotency-Key': 'again' })).status).toBe('pending');
  expect(await proseApi(env, 'a', '/api/prose/access', 'POST', { budget_usd_per_month: 1 }, { 'Idempotency-Key': 'third' })).toMatchObject({ http: 409, code: 'prose_access_exists' });
  for (const body of [{}, { budget_usd_per_month: 0 }, { budget_usd_per_month: 101 }, { budget_usd_per_month: 1, payers: ['card'] }, { budget_usd_per_month: 1, model: 'x' }]) {
    expect(await proseApi(env, 'a', '/api/prose/access', 'POST', body, { 'Idempotency-Key': 'bad' })).toMatchObject({ http: 400, code: 'invalid_prose_access' });
  }
  expect(await proseApi(env, 'a', '/api/prose/access', 'POST', { budget_usd_per_month: 1 })).toMatchObject({ http: 400, code: 'invalid_idempotency_key' });
});

it('marks access for reapproval when DBA refuses the credential, charging nothing for that request', async () => {
  const env = await setup();
  await withProseAccess(env, 'a');
  env.LLM_FETCH.mockImplementation(async () => Response.json({ error: 'revoked', code: 'revoked' }, { status: 401 }));
  const before = await balance(env);
  expect(await proseApi(env, 'a', '/api/prose/to-cron', 'POST', { text: 'Weekdays at nine' }, { 'Idempotency-Key': 'r1' })).toMatchObject({ http: 409, code: 'prose_access_refused', cost_microdollars: 0 });
  expect(await balance(env)).toBe(before);
  expect(await rpc(env.ACCOUNTS, 'a', 'prose-access-status')).toMatchObject({ status: 'needs_reapproval' });
  expect(await proseApi(env, 'a', '/api/prose/to-cron', 'POST', { text: 'Weekdays at nine' })).toMatchObject({ http: 409, code: 'prose_access_refused' });
});

it('passes on a payment or grant refusal (no link, budget spent) for free, leaving access as it is', async () => {
  const again = await setup(); await withProseAccess(again, 'a');
  again.LLM_FETCH.mockImplementation(async () => Response.json({ error: 'no payer', code: 'no_payer' }, { status: 402 }));
  expect(await proseApi(again, 'a', '/api/prose/to-cron', 'POST', { text: 'Weekdays at nine' }, { 'Idempotency-Key': 'r2' })).toMatchObject({ http: 402, code: 'prose_broker_refused', dba_code: 'no_payer', cost_microdollars: 0 });
  expect(await rpc(again.ACCOUNTS, 'a', 'prose-access-status')).toMatchObject({ status: 'active' });
});

it('renews before the end, stops when DBA refuses renewal, and revokes on removal', async () => {
  const env = await setup();
  const access = await withProseAccess(env, 'a');
  const before = await balance(env);
  const renewed = await proseApi(env, 'a', '/api/prose/access/renew', 'POST', undefined, { 'Idempotency-Key': 'n1' });
  expect(renewed).toMatchObject({ http: 200, status: 'active', cid: access.issued.payload.cid, expires_at: access.issued.payload.exp * 1000, cost_microdollars: PRICES.dbaJob });
  expect(before - await balance(env)).toBe(PRICES.dbaJob);
  access.refuseRenewal = true;
  expect(await proseApi(env, 'a', '/api/prose/access/renew', 'POST', undefined, { 'Idempotency-Key': 'n2' })).toMatchObject({ http: 200, status: 'needs_reapproval' });

  const other = await setup(); const kept = await withProseAccess(other, 'a');
  expect(await proseApi(other, 'a', '/api/prose/access', 'DELETE')).toMatchObject({ http: 200, status: 'off', revoked: true, cost_microdollars: 0 });
  expect(kept.revoked).toEqual([`DBA ${kept.issued.credential}`]);
  expect(await rpc(other.ACCOUNTS, 'a', 'prose-access-status')).toEqual({ status: 'off' });
  expect(await proseApi(other, 'a', '/api/prose/access', 'DELETE')).toMatchObject({ http: 200, revoked: false });
});

it('ends prose access when the account is unlinked, relinked or closed, and refuses it for another link', async () => {
  for (const [method, path, body] of [['DELETE', '/api/dba/link'], ['DELETE', '/api/account', { confirm: 'delete' }]]) {
    const env = await setup();
    const access = await withProseAccess(env, 'a');
    expect(await proseApi(env, 'a', path, method, body)).toMatchObject({ http: 200 });
    expect(access.revoked).toEqual([`DBA ${access.issued.credential}`]);
    expect(await rpc(env.ACCOUNTS, 'a', 'prose-access-status')).toEqual({ status: 'off' });
  }
  const env = await setup();
  await withProseAccess(env, 'a');
  await rpc(env.ACCOUNTS, 'a', 'dba-link-set', { dba_account: 'someone_else', issuer: env.DBA_ISSUER });
  expect(await proseApi(env, 'a', '/api/prose/ask', 'POST', { text: 'What ran?' })).toMatchObject({ http: 409, code: 'prose_link_changed' });
  expect(env.LLM_FETCH).not.toHaveBeenCalled();
});

it('returns only the fields prose promises, whatever else the model adds', async () => {
  const env = await setup();
  await withProseAccess(env, 'a');
  env.LLM_FETCH.mockImplementation(async () => Response.json({ content: [{ type: 'text', text: JSON.stringify({ ...cron, note: 'extra', cost_microdollars: 0 }) }], stop_reason: 'end_turn' }));
  const answer = await proseApi(env, 'a', '/api/prose/to-cron', 'POST', { text: 'Weekdays at nine' }, { 'Idempotency-Key': 'p' });
  expect(answer).toMatchObject({ http: 200, cron: cron.cron, cost_microdollars: PRICES.proseBase });
  expect(answer).not.toHaveProperty('note');
});
