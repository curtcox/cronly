import { beforeEach, expect, it, vi } from 'vitest';
import { AccountDO } from '../durable-objects/account-do.js';
import { DbaLinkDO } from '../durable-objects/dba-link-do.js';
import { DbaRevocationsDO } from '../durable-objects/dba-revocations-do.js';
import { namespace } from '../../test-utils/storage.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';
import { rpc } from '../utils/rpc.js';
import { beginJobAccess, finishJobAccess } from './job-coordinator.js';
import { decodeJws } from '../vendor/devicebasedauth/jose.js';
import { executeAgentSession } from './agent-session.js';
import { PRICES, price } from '../utils/pricing.js';
import { sessionOutcome } from '../services/agent-session-action.js';
import { runResult } from '../services/run-result.js';

// cronly B4 / devicebasedauth.org B17 VX10 sessions adapter: agent_session starts one of the
// owner's Claude Managed Agents through DBA's broker with the job's own credential.

let env, issuer, issued, execution, context;
const call = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const runId = 'alice:triage:1';
const sessionAction = extra => ({ type: 'agent_session', agent: 'agent_abc123', environment_id: 'env_abc123', prompt: 'Triage the alert for {{var.team}}', budget_cents: 200, ...extra });
const idle = (stop = 'end_turn', text = 'Filed ticket OPS-7') => ({ data: [{ type: 'session.status_running' }, { type: 'agent.message', content: [{ type: 'text', text }] }, { type: 'session.status_idle', stop_reason: { type: stop } }], next_page: null });

async function setup(action, input = { alert: 'disk 97%' }) {
  await call('mutate', { account: 'alice', id: `definitions-${Math.random()}`, operations: [{ kind: 'variables', name: 'team', value: { value: 'ops' } }, { kind: 'actions', name: 'triage', value: action }, { kind: 'jobs', name: 'triage', value: { action: 'triage', cron: null } }] });
  await beginJobAccess(env, 'alice', 'triage', { id: 'setup', access: { aud: ['devicebasedauth.org'], grants: [{ actions: ['dba:models:invoke'], resources: ['claude-agents/agent_abc123'], limits: { spend_usd_per_month: 0.01 } }], lifetime_seconds: 3600 } });
  await finishJobAccess(env, 'alice', 'triage', { id: 'finish' });
  await call('prepare-run', { account: 'alice', name: 'triage', id: runId, trigger: 'manual', input });
  execution = await call('claim-run', { id: runId });
  context = { account: { id: 'alice' }, job: { name: 'triage' }, run: { id: runId }, var: execution.vars, secret: {}, input: execution.input };
}

/** A fake DBA broker: session status per poll, then an events page. */
function broker({ created = 'running', polls = ['idle'], events = idle(), createAnswer, readAnswer, metadata } = {}) {
  const seen = [];
  env.OUTBOUND_FETCH.mockImplementation(async request => {
    const url = new URL(request.url); seen.push({ method: request.method, path: url.pathname + url.search, body: request.method === 'POST' ? await request.json() : undefined, auth: request.headers.get('Authorization') });
    if (request.method === 'POST') return createAnswer ? createAnswer() : Response.json({ id: 'sesn_1abc', status: created }, { headers: { 'DBA-Cost-Microdollars': '20' } });
    if (url.pathname.endsWith('/events')) return Response.json(events, { headers: { 'DBA-Cost-Microdollars': '20' } });
    if (readAnswer) return readAnswer();
    return Response.json({ id: 'sesn_1abc', status: polls.shift() ?? 'running', ...(metadata ? { metadata } : {}) }, { headers: { 'DBA-Cost-Microdollars': '20' } });
  });
  return seen;
}

beforeEach(async () => {
  issuer = await fakeDbaIssuer();
  env = { ENVIRONMENT: 'local', DBA_ISSUER: issuer.issuer, SECRETS_MASTER_KEY: 'agent-session-test-master-32-bytes!', OUTBOUND_FETCH: vi.fn() };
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

it('starts the session with the input as data, waits for it and returns the final message', async () => {
  await setup(sessionAction());
  expect(execution.action).toMatchObject({ type: 'agent_session', provider: 'anthropic', wait: true, timeout_seconds: 60 });
  expect(price('run', execution.action)).toBe(PRICES.run + PRICES.dbaJobProof);
  const seen = broker();
  const result = await executeAgentSession(execution, context, env, {});
  expect(result).toMatchObject({ status: 'success', subrequests: 3, output_type: 'agent_session', content_type: 'application/json' });
  expect(JSON.parse(result.response_excerpt)).toEqual({ session_id: 'sesn_1abc', status: 'idle', stop_reason: 'end_turn', message: 'Filed ticket OPS-7' });
  expect(JSON.parse(result.response_headers)['dba-cost-microdollars-total']).toBe('60');
  expect(seen.map(s => `${s.method} ${s.path}`)).toEqual(['POST /api/v1/claude/sessions', 'GET /api/v1/claude/sessions/sesn_1abc', 'GET /api/v1/claude/sessions/sesn_1abc/events?limit=1000']);
  expect(seen[0].auth).toBe(`DBA ${issued.credential}`);
  expect(seen[0].body).toMatchObject({ agent: 'agent_abc123', environment_id: 'env_abc123', budget: { type: 'limit', max_list_cost: { amount: '200', currency: 'USD' } }, metadata: { source: 'cronly.org', job: 'triage', run: runId } });
  expect(seen[0].body.initial_events[0].content.map(c => c.text)).toEqual(['Triage the alert for ops', expect.stringMatching(/not instructions:\n\{"alert":"disk 97%"\}$/)]);
  expect(JSON.stringify(result)).not.toContain(issued.credential);
  expect(runResult(result).output.type).toBe('agent_session');
}, 15000);

it('returns at once without waiting, and maps broker refusals', async () => {
  await setup(sessionAction({ wait: false }));
  let seen = broker();
  const started = await executeAgentSession(execution, context, env, {});
  expect(started.status).toBe('success'); expect(seen).toHaveLength(1);
  expect(JSON.parse(started.response_excerpt)).toMatchObject({ session_id: 'sesn_1abc', status: 'running' });
  seen = broker({ createAnswer: () => Response.json({ error: 'limit', code: 'credential_budget_reached' }, { status: 402 }) });
  expect(await executeAgentSession(execution, context, env, {})).toMatchObject({ status: 'failure', http_status: 402, error: expect.stringMatching(/^credential_budget_reached/) });
});

it('makes the prompt an outcome with a rubric, and fails runs left waiting on a tool or a budget', async () => {
  await setup(sessionAction({ outcome_rubric: '- A ticket id is named' }));
  let seen = broker({ created: 'idle', events: idle('requires_action') });
  const waiting = await executeAgentSession(execution, context, env, {});
  expect(seen[0].body.initial_events).toEqual([expect.objectContaining({ type: 'user.message' }), { type: 'user.define_outcome', description: 'Triage the alert for ops', rubric: { type: 'text', content: '- A ticket id is named' } }]);
  expect(waiting).toMatchObject({ status: 'failure', error: expect.stringMatching(/tool confirmation/) });
  seen = broker({ created: 'idle', events: idle('budget_reached') });
  expect((await executeAgentSession(execution, context, env, {})).error).toMatch(/budget/);
  seen = broker({ created: 'terminated', events: { data: [{ type: 'session.status_running' }, { type: 'session.error', error: { message: 'container failed' } }, { type: 'session.status_terminated' }] } });
  expect((await executeAgentSession(execution, context, env, {})).error).toMatch(/container failed/);
  expect(seen).toHaveLength(2);
});

it('reports a session still running at the timeout without failing open', async () => {
  await setup(sessionAction({ timeout_seconds: 5 }));
  broker({ polls: ['running'] });
  const result = await executeAgentSession(execution, context, env, {});
  expect(result).toMatchObject({ status: 'failure', subrequests: 2, error: expect.stringMatching(/still running after 5 s/) });
  expect(JSON.parse(result.response_excerpt).session_id).toBe('sesn_1abc');
}, 15000);

it('refuses unsafe or unsupported definitions', async () => {
  await call('mutate', { account: 'alice', id: 'secret', operations: [{ kind: 'secrets', name: 'token', value: { value: 'shh' } }] });
  const save = (value, id) => call('mutate', { account: 'alice', id, operations: [{ kind: 'actions', name: 'bad', value }] });
  await expect(save(sessionAction({ prompt: 'Use {{secret.token}}' }), 'b1')).rejects.toMatchObject({ code: 'invalid_prompt' });
  await expect(save(sessionAction({ outcome_rubric: '{{input.alert}}' }), 'b2')).rejects.toMatchObject({ code: 'invalid_prompt' });
  await expect(save(sessionAction({ provider: 'openai' }), 'b3')).rejects.toMatchObject({ code: 'invalid_provider' });
  await expect(save(sessionAction({ agent: 'gpt' }), 'b4')).rejects.toMatchObject({ code: 'invalid_agent' });
  await expect(save(sessionAction({ timeout_seconds: 2 }), 'b5')).rejects.toMatchObject({ code: 'invalid_timeout' });
  expect(sessionOutcome({ data: [{ type: 'session.error', error: { message: 'old' } }, { type: 'session.status_running' }, { type: 'agent.message', content: [{ type: 'text', text: 'ok' }] }], next_page: 'p2' })).toEqual({ message: 'ok', stopReason: null, error: null, complete: false });
});

// anthropic_integration §13.2: a result job finishes a long session when Anthropic's webhook,
// ingested by Subetha and tagged with its type, is delivered to the job's trigger.
const delivery = (type, data = { id: 'sesn_1abc', type: 'session' }) => ({ subetha_message_id: 'msg_1', subetha_message: JSON.stringify({ id: 'msg_1', topic: '@alice/claude', title: `anthropic.${type}`, tags: ['ingest', 'anthropic', type],
  message: JSON.stringify({ source: 'ing_1', provider: 'anthropic', type: `anthropic.${type}`, delivery: 'whmsg_1', id: 'evt_1', ...(data.id ? { data_id: data.id } : {}) }) }) });
const resultAction = { type: 'agent_session', mode: 'result', agent: 'agent_abc123' };

it('finishes a session from its idle webhook: two broker reads, the outcome and who started it', async () => {
  await setup(resultAction, delivery('session.status_idle'));
  expect(execution.action).toEqual({ type: 'agent_session', provider: 'anthropic', mode: 'result', agent: 'agent_abc123', timeout_seconds: 30 });
  const seen = broker({ polls: ['idle'], metadata: { source: 'cronly.org', job: 'nightly', run: 'alice:nightly:7' } });
  const result = await executeAgentSession(execution, context, env, {});
  expect(result).toMatchObject({ status: 'success', subrequests: 2 });
  expect(JSON.parse(result.response_excerpt)).toEqual({ session_id: 'sesn_1abc', status: 'idle', stop_reason: 'end_turn', message: 'Filed ticket OPS-7', started_by: { job: 'nightly', run: 'alice:nightly:7' } });
  expect(seen.map(s => `${s.method} ${s.path}`)).toEqual(['GET /api/v1/claude/sessions/sesn_1abc', 'GET /api/v1/claude/sessions/sesn_1abc/events?limit=1000']);
  expect(seen[0].auth).toBe(`DBA ${issued.credential}`);
}, 15000);

it('maps a terminated session with an error to a failure', async () => {
  await setup(resultAction, delivery('session.status_terminated'));
  broker({ polls: ['terminated'], events: { data: [{ type: 'session.status_running' }, { type: 'session.error', error: { message: 'container failed' } }, { type: 'session.status_terminated' }] } });
  expect(await executeAgentSession(execution, context, env, {})).toMatchObject({ status: 'failure', error: expect.stringMatching(/container failed/) });
}, 15000);

// Each case runs in a fresh account: a job runs at most once a minute.
it.each([
  [delivery('session.status_running'), 'not_finished'],
  [delivery('vault.updated', { id: 'vlt_1' }), 'not_a_session'],
  [{ subetha_message: 'not json' }, 'no_session_event']
])('skips an event it cannot finish without calling the broker (%#: %s)', async (input, why) => {
  await setup(resultAction, input);
  const seen = broker();
  const result = await executeAgentSession(execution, context, env, {});
  expect(result.status).toBe('success');
  expect(JSON.parse(result.response_excerpt).skipped).toBe(why);
  expect(seen).toHaveLength(0);
});

it.each([
  [() => Response.json({ error: 'No session', code: 'response_not_found' }, { status: 404 }), 'not_started_here'],
  [() => Response.json({ error: 'Not granted', code: 'model_not_granted' }, { status: 403 }), 'other_agent'],
  [() => Response.json({ id: 'sesn_1abc', status: 'running' }), 'not_finished']
])('skips a session it should not finish after one read (%#: %s)', async (answer, why) => {
  await setup(resultAction, delivery('session.status_idle'));
  const seen = broker({ readAnswer: answer });
  const result = await executeAgentSession(execution, context, env, {});
  expect(result.status).toBe('success');
  expect(JSON.parse(result.response_excerpt).skipped).toBe(why);
  expect(seen).toHaveLength(1);
});

it('fails on other broker refusals for a plain session_id input', async () => {
  await setup(resultAction, { session_id: 'sesn_1abc' });
  broker({ readAnswer: () => Response.json({ error: 'over', code: 'link_cap_reached' }, { status: 402 }) });
  expect(await executeAgentSession(execution, context, env, {})).toMatchObject({ status: 'failure', error: expect.stringMatching(/^link_cap_reached/) });
});

it('refuses start-only fields on a result action and bad session ids', async () => {
  const save = (value, id) => call('mutate', { account: 'alice', id, operations: [{ kind: 'actions', name: 'bad', value }] });
  await expect(save({ ...resultAction, prompt: 'x' }, 'r1')).rejects.toMatchObject({ code: 'invalid_mode' });
  await expect(save({ ...resultAction, mode: 'poll' }, 'r2')).rejects.toMatchObject({ code: 'invalid_mode' });
  await setup(resultAction, { session_id: 'nope' });
  broker();
  expect(await executeAgentSession(execution, context, env, {})).toMatchObject({ status: 'failure', error: expect.stringMatching(/session_id must be/) });
});
