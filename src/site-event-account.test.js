import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from './index.js';
import { AccountDO } from './durable-objects/account-do.js';
import { DbaLinkDO } from './durable-objects/dba-link-do.js';
import { namespace } from '../test-utils/storage.js';
import { fakeDbaIssuer, dbaObjects } from '../test-utils/dba-issuer.js';
import { rpc } from './utils/rpc.js';
import { price, passesFloor } from './utils/pricing.js';
import { COST_POLICY, worstCaseCost } from './utils/cost-policy.js';
import { deliverSiteEvent, LOW_BALANCE_MICRODOLLARS } from './services/site-event-producer.js';
import { generateKeyPair } from './vendor/devicebasedauth/jose.js';

const ORIGIN = 'https://cronly.org';
let env, dba, dbaCalls, posts;
const account = (op, args = {}) => rpc(env.ACCOUNTS, 'alice', op, args);
const consent = async (types, version = 1, acct = 'dba_alice') => worker.fetch(new Request(`${ORIGIN}/api/dba/events`, { method: 'POST', body: await dba.signEvent({ type: 'events.consent', account: acct, types, version }) }), env);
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

const staged = async () => (await account('list', { prefix: 'evout:' })).items;
const balance = async () => (await account('account')).balance_microdollars;

describe('cronly account events (DBA B11 J7)', () => {
  it('prices an account event at the lowest integer passing the floor, receipt included', () => {
    expect(passesFloor('account_event')).toBe(true);
    expect((price('account_event') - 1) * COST_POLICY.revenueKept).toBeLessThan(COST_POLICY.minimumMargin * Math.ceil(worstCaseCost('account_event')));
    expect(worstCaseCost('account_event')).toBeGreaterThan(worstCaseCost('site_event') + COST_POLICY.dbaEventReceipt);
  });

  it('keeps consented account types and never claims account.frozen', async () => {
    await consent(['balance.low', 'balance.deposited', 'account.frozen', 'account.link_removed']);
    expect((await account('get', { key: 'site-events' })).types).toEqual(['balance.low', 'balance.deposited', 'account.link_removed']);
  });

  it('charges and stages balance.deposited once per deposit', async () => {
    await consent(['balance.deposited']);
    const before = await balance();
    await account('deposit', { id: 'cs_1', amount: 5_000_000 });
    await account('deposit', { id: 'cs_1', amount: 5_000_000 });
    const items = await staged();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'balance.deposited', dba_account: 'dba_alice', receipt: true, data: { amount_microdollars: 5_000_000, balance_microdollars: before + 5_000_000, charged_microdollars: price('account_event') } });
    expect(await balance()).toBe(before + 5_000_000 - price('account_event'));
  });

  it('sends balance.low once when spendable credit falls below $1, and re-arms on a deposit', async () => {
    await account('deposit', { id: 'cs_0', amount: 5_000_000 });
    await consent(['balance.low']);
    const spend = async (id, amount) => { await account('reserve', { id, amount, kind: 'run', job: 'nightly' }); await account('settle', { id, actual: amount, runtime: { next_fire: null, paused: false, last_outcome: 'success' } }); };
    await spend('r1', 10_000);
    expect(await staged()).toHaveLength(0);
    await spend('r2', (await balance()) - LOW_BALANCE_MICRODOLLARS + 1);
    expect((await staged()).map(m => m.type)).toEqual(['balance.low']);
    expect((await staged())[0].data).toMatchObject({ threshold_microdollars: LOW_BALANCE_MICRODOLLARS });
    await spend('r3', 1000);
    expect(await staged()).toHaveLength(1);
    await account('deposit', { id: 'cs_2', amount: 2_000_000 });
    await spend('r4', (await balance()) - LOW_BALANCE_MICRODOLLARS + 1);
    expect((await staged()).map(m => m.type)).toEqual(['balance.low', 'balance.low']);
  });

  it('tells the account an unlink or relink leaves, and nothing without consent or funds', async () => {
    await account('dba-unlink', {});
    expect(await staged()).toHaveLength(0);
    await account('dba-link-set', { dba_account: 'dba_alice', subject: 'dba_alice', issuer: dba.issuer });
    await consent(['account.link_removed']);
    await account('dba-link-set', { dba_account: 'dba_bob', subject: 'dba_bob', issuer: dba.issuer });
    expect((await staged()).map(m => [m.type, m.dba_account])).toEqual([['account.link_removed', 'dba_alice']]);
  });

  it('shows DBA a published account event as a receipt, best effort, and run events never', async () => {
    tokenAnswer = () => Response.json({ token: 'tok_publish', topic: '@alice/events', types: ['balance.deposited', 'run.failed'], expires_at: 1 });
    const msg = message({ kind: 'site-event', account: 'alice', dba_account: 'dba_alice', type: 'balance.deposited', jti: 'balance_deposited_x', receipt: true, data: {} });
    await deliverSiteEvent(msg, env);
    expect(msg.ack).toHaveBeenCalled();
    expect(dbaCalls.map(c => c.url)).toEqual([`${dba.issuer}/api/v1/joined/event-token`, `${dba.issuer}/api/v1/joined/event-receipt`]);
    expect(JSON.parse(dbaCalls[1].init.body)).toEqual({ event: posts[0].init.body });
    // A receipt failure never retries the published event.
    const answers = [() => Response.json({ token: 't', topic: '@alice/events', types: ['balance.deposited'] }), () => new Response('down', { status: 503 })];
    tokenAnswer = () => answers.shift()();
    const again = message({ ...msg.body, jti: 'balance_deposited_y' }); await deliverSiteEvent(again, env);
    expect(again.ack).toHaveBeenCalled(); expect(again.retry).not.toHaveBeenCalled();
    dbaCalls = [];
    tokenAnswer = () => Response.json({ token: 't', topic: '@alice/events', types: ['run.failed'] });
    await deliverSiteEvent(message({ kind: 'site-event', account: 'alice', dba_account: 'dba_alice', type: 'run.failed', jti: 'run_y', data: {} }), env);
    expect(dbaCalls).toHaveLength(1);
  });
});
