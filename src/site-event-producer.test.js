import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { DbaLinkDO } from './durable-objects/dba-link-do.js';
import { namespace } from '../test-utils/storage.js';
import { fakeDbaIssuer, dbaObjects } from '../test-utils/dba-issuer.js';
import { rpc } from './utils/rpc.js';
import { price, passesFloor } from './utils/pricing.js';
import { COST_POLICY, worstCaseCost } from './utils/cost-policy.js';
import { deliverSiteEvent, SITE_EVENT_ATTEMPTS } from './services/site-event-producer.js';
import { siteEventJwks } from './services/site-events.js';
import { verifySiteEvent } from './vendor/devicebasedauth/site-events.js';
import { generateKeyPair } from './vendor/devicebasedauth/jose.js';

const ORIGIN = 'https://cronly.org';
let env, dba, dbaCalls, posts;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const consent = async (types, version = 1, acct = 'dba_alice') => worker.fetch(new Request(`${ORIGIN}/api/dba/events`, { method: 'POST', body: await dba.signEvent({ type: 'events.consent', account: acct, types, version }) }), env);
const settleRun = async (id, outcome) => { await account('reserve', { id, amount: price('run'), kind: 'run', job: 'nightly' }); return account('settle', { id, actual: price('run'), runtime: { next_fire: null, paused: false, last_outcome: outcome } }); };
const message = body => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() });
let tokenAnswer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
  dba = await fakeDbaIssuer(); vi.stubGlobal('fetch', (...args) => dba.fetch(...args));
  const key = await generateKeyPair(true);
  dbaCalls = []; posts = [];
  tokenAnswer = () => Response.json({ token: 'tok_publish', topic: '@alice/events', types: ['run.failed'], expires_at: 1 });
  env = { ENVIRONMENT: 'production', APP_ORIGIN: ORIGIN, DBA_ISSUER: dba.issuer, DBA_EVENTS_KEY: 'dbak_events', RUN_QUEUE: { send: vi.fn(async () => {}) },
    SITE_EVENT_KEYS: JSON.stringify([{ kid: 'cronly-events-1', jwk: await crypto.subtle.exportKey('jwk', key.privateKey) }]),
    DBA_FETCH: async (url, init) => { dbaCalls.push({ url, init }); return tokenAnswer(); },
    SUBETHA_FETCH: async (url, init) => { posts.push({ url, init }); return new Response('{}', { status: 200 }); } };
  env.ACCOUNTS = namespace(AccountDO, env); env.DBA_LINKS = namespace(DbaLinkDO, env); Object.assign(env, dbaObjects(env));
  await account('init', { account: 'alice' }); await rpc(env.DBA_LINKS, 'dba_alice', 'claim', { account: 'alice' });
  await account('dba-link-set', { dba_account: 'dba_alice', subject: 'dba_alice', issuer: dba.issuer });
  await account('deposit', { id: 'fund', amount: 1000000 });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('cronly site events (DBA B11 J7)', () => {
  it('prices an event at the lowest integer passing the floor', () => {
    expect(passesFloor('site_event')).toBe(true);
    expect((price('site_event') - 1) * COST_POLICY.revenueKept).toBeLessThan(COST_POLICY.minimumMargin * Math.ceil(worstCaseCost('site_event')));
  });

  it('applies the newest signed consent for the linked account only', async () => {
    expect((await consent(['run.failed', 'run.finished', 'content.published'], 5)).status).toBe(204);
    expect(await account('get', { key: 'site-events' })).toEqual({ types: ['run.failed', 'run.finished'], version: 5 });
    expect((await account('dba-link-status')).site_events).toEqual(['run.failed', 'run.finished']);
    expect((await consent([], 4)).status).toBe(204);
    expect((await account('get', { key: 'site-events' })).types).toEqual(['run.failed', 'run.finished']);
    expect((await consent(['run.failed'], 9, 'dba_mallory')).status).toBe(204);
    expect((await account('get', { key: 'site-events' })).version).toBe(5);
    const forged = await worker.fetch(new Request(`${ORIGIN}/api/dba/events`, { method: 'POST', body: 'eyJhbGciOiJub25lIn0.e30.' }), env);
    expect(forged.status).toBe(400);
  });

  it('charges and stages a consented outcome in the settlement commit, once', async () => {
    await consent(['run.failed']);
    const before = (await account('account')).balance_microdollars;
    await settleRun('ok-run', 'success');
    expect((await account('list', { prefix: 'evout:' })).items).toHaveLength(0);
    await settleRun('bad-run', 'failure');
    const staged = (await account('list', { prefix: 'evout:' })).items;
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({ kind: 'site-event', account: 'alice', dba_account: 'dba_alice', type: 'run.failed', data: { job: 'nightly', outcome: 'failure', charged_microdollars: price('site_event') } });
    expect((await account('account')).balance_microdollars).toBe(before - 2 * price('run') - price('site_event'));
    await account('settle', { id: 'bad-run', actual: price('run'), runtime: { next_fire: null, paused: false, last_outcome: 'failure' } });
    expect((await account('list', { prefix: 'evout:' })).items).toHaveLength(1);
    await env.ACCOUNTS.get('alice').alarm();
    expect(env.RUN_QUEUE.send).toHaveBeenCalledWith(staged[0]);
    expect((await account('list', { prefix: 'evout:' })).items).toHaveLength(0);
  });

  it('stages nothing without consent, signing keys, the events key or funds', async () => {
    await settleRun('no-consent', 'failure');
    await consent(['run.failed']);
    for (const change of [{ SITE_EVENT_KEYS: undefined }, { DBA_EVENTS_KEY: undefined }]) {
      const saved = { ...env }; Object.assign(env, change);
      await settleRun(`missing-${Object.keys(change)[0]}`, 'failure');
      Object.assign(env, saved);
    }
    expect((await account('list', { prefix: 'evout:' })).items).toHaveLength(0);
  });

  it('delivers through a DBA token to the literal topic with a verifiable signed event', async () => {
    const msg = message({ kind: 'site-event', account: 'alice', dba_account: 'dba_alice', type: 'run.failed', jti: 'run_abc', data: { job: 'nightly', outcome: 'failure' } });
    await deliverSiteEvent(msg, env);
    expect(msg.ack).toHaveBeenCalled();
    expect(dbaCalls[0].url).toBe(`${dba.issuer}/api/v1/joined/event-token`);
    expect(dbaCalls[0].init.headers.Authorization).toBe('ApiKey dbak_events');
    expect(JSON.parse(dbaCalls[0].init.body)).toEqual({ account: 'dba_alice', source: 'cronly.org' });
    expect(posts[0].url).toBe('https://subetha.us/@alice/events');
    expect(posts[0].init.headers.Authorization).toBe('Bearer tok_publish');
    const { payload } = await verifySiteEvent(posts[0].init.body, { jwks: siteEventJwks(env), issuer: ORIGIN, account: 'dba_alice' });
    expect(payload).toMatchObject({ type: 'run.failed', jti: 'run_abc', data: { job: 'nightly' } });
  });

  it('withdraws consent on a refusal, skips types DBA no longer lists, and retries once', async () => {
    await consent(['run.failed']);
    tokenAnswer = () => Response.json({ code: 'events_paused' }, { status: 409 });
    const body = { kind: 'site-event', account: 'alice', dba_account: 'dba_alice', type: 'run.failed', jti: 'run_x', data: {} };
    const refused = message(body); await deliverSiteEvent(refused, env);
    expect(refused.ack).toHaveBeenCalled(); expect(posts).toHaveLength(0);
    expect(await account('get', { key: 'site-events' })).toEqual({ types: [], version: 1 });
    expect((await consent(['run.failed'], 2)).status).toBe(204);
    expect((await account('get', { key: 'site-events' })).types).toEqual(['run.failed']);
    tokenAnswer = () => Response.json({ token: 't', topic: '@alice/events', types: ['run.finished'] });
    const skipped = message(body); await deliverSiteEvent(skipped, env);
    expect(skipped.ack).toHaveBeenCalled(); expect(posts).toHaveLength(0);
    tokenAnswer = () => new Response('down', { status: 503 });
    const first = message(body); await deliverSiteEvent(first, env);
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    const last = { ...message(body), attempts: SITE_EVENT_ATTEMPTS }; await deliverSiteEvent(last, env);
    expect(last.ack).toHaveBeenCalled(); expect(last.retry).not.toHaveBeenCalled();
    tokenAnswer = () => Response.json({ token: 't', topic: 'https://evil.example/', types: ['run.failed'] });
    const bad = message(body); await deliverSiteEvent(bad, env);
    expect(bad.retry).toHaveBeenCalled(); expect(posts).toHaveLength(0);
  });
});
