import { it, expect } from 'vitest';
import worker from '../index.js';
import { AccountDO } from '../durable-objects/account-do.js';
import { JobDO } from '../durable-objects/job-do.js';
import { namespace } from '../../test-utils/storage.js';
import { githubSummary } from './github-hooks.js';

// devicebasedauth.org STATUS B12 GH4 §8.2 / B17: GitHub-verified triggers.

async function hmacHex(key, body) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(body)))].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function setup() {
  const queued = []; const env = { ENVIRONMENT: 'local', TOKEN_SIGNING_KEY: 'test', APP_ORIGIN: 'https://cronly.org', RUN_QUEUE: { send: async body => queued.push(body) } };
  env.ACCOUNTS = namespace(AccountDO, env); env.JOBS = namespace(JobDO, env);
  const api = async (path, method, body, headers = { Authorization: 'LocalDev a' }) => worker.fetch(new Request(`https://cronly.org${path}`, { method, headers, body: typeof body === 'string' ? body : body && JSON.stringify(body) }), env);
  await api('/api/dev/deposit', 'POST', { amount_microdollars: 5000 });
  await api('/api/actions/ping', 'PUT', { url: 'https://example.com/{{input.github_repository}}/{{input.github_after}}' });
  await api('/api/jobs/deploy', 'PUT', { action: 'ping', cron: null });
  return { api, queued };
}

const push = { ref: 'refs/heads/main', before: 'a'.repeat(40), after: 'b'.repeat(40), repository: { id: 712345678, full_name: 'acme/site', owner: { id: 1234567 } }, sender: { id: 9, login: 'ann' }, commits: [{ message: 'x'.repeat(5000) }] };

it('runs a GitHub-verified trigger only on a correctly signed delivery, once per delivery id', async () => {
  const { api, queued } = await setup();
  const created = await (await api('/api/jobs/deploy/triggers', 'POST', { verify: { github: true } })).json();
  expect(created.github_secret).toMatch(/^ghs_cronly_/);
  const send = async (body, { secret = created.github_secret, event = 'push', delivery = 'd-1' } = {}) => api(`/hook/${created.token}`, 'POST', body, { 'X-GitHub-Event': event, 'X-GitHub-Delivery': delivery, 'X-Hub-Signature-256': `sha256=${await hmacHex(secret, body)}` });
  const ping = await send(JSON.stringify({ zen: 'hi' }), { event: 'ping', delivery: 'p-1' });
  expect(await ping.json()).toMatchObject({ ping: true });
  expect(queued).toHaveLength(0);
  const body = JSON.stringify(push);
  expect((await send(body)).status).toBe(200);
  expect((await send(body)).status).toBe(200);
  expect(queued).toHaveLength(1);
  expect((await send(body, { secret: 'wrong' })).status).toBe(401);
  expect((await api(`/hook/${created.token}`, 'POST', body, { 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'd-2' })).status).toBe(401);
  // A plain JSON hook body cannot skip verification, and a plain trigger stays at 8 KiB.
  expect((await api(`/hook/${created.token}`, 'POST', { message: 'x' }, {})).status).toBe(401);
  const listed = await (await api('/api/jobs/deploy/triggers', 'GET')).json();
  expect(listed.items[0]).toMatchObject({ verify: 'github' });
  expect(JSON.stringify(listed)).not.toContain(created.github_secret);
});

it('accepts large GitHub bodies only on verified triggers', async () => {
  const { api } = await setup();
  const big = JSON.stringify({ ...push, commits: [{ message: 'y'.repeat(200 * 1024) }] });
  const gh = await (await api('/api/jobs/deploy/triggers', 'POST', { verify: { github: true } }, { Authorization: 'LocalDev a', 'Idempotency-Key': 'gh' })).json();
  const ok = await api(`/hook/${gh.token}`, 'POST', big, { 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'big-1', 'X-Hub-Signature-256': `sha256=${await hmacHex(gh.github_secret, big)}` });
  expect(ok.status).toBe(200);
  const plain = await (await api('/api/jobs/deploy/triggers', 'POST', {}, { Authorization: 'LocalDev a', 'Idempotency-Key': 'plain' })).json();
  expect(plain.github_secret).toBeUndefined();
  expect((await api(`/hook/${plain.token}`, 'POST', big, {})).status).toBe(413);
  expect((await api('/api/jobs/deploy/triggers', 'POST', { verify: { gitlab: true } })).status).toBe(400);
});

it('summarises by id and never passes user text beyond titles', () => {
  const s = githubSummary('pull_request', 'd', { action: 'opened', repository: { id: 1, full_name: 'a/b', owner: { id: 2 } }, pull_request: { number: 5, id: 99, title: 'Fix', state: 'open', body: 'long text', head: { sha: 'c'.repeat(40) } } });
  expect(s).toEqual({ event: 'pull_request', delivery: 'd', action: 'opened', repository_id: '1', repository: 'a/b', repository_owner_id: '2', number: '5', id: '99', title: 'Fix', state: 'open', head_sha: 'c'.repeat(40) });
});
