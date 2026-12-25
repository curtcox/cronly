/**
 * A small in-memory tally for tests: the two service routes the meter calls (leases and
 * settlements) with tally's rules for granting a lease, plus `fund` to put money in a user's
 * cronly allowance. The real ledger is tested in ../tally; this only has to behave the same at
 * the boundary.
 */
import { rearmLowBalance } from '../src/durable-objects/site-event-outbox.js';
import { LOCAL_ACCOUNT } from '../src/durable-objects/tally.js';

const DAY = 86400000;

/** @param {{ now?: () => number, policy?: object }} [options] */
export function fakeTally({ now = () => Date.now(), policy = { settle_count: 1000, settle_amount_microdollars: 10000, settle_max_age_ms: DAY } } = {}) {
  const holds = new Map();
  const users = new Map();
  const leases = new Map();
  const results = new Map();
  const funded = new Set();
  const calls = [];
  const lease = acct => leases.get(acct) ?? { leased: 0, expires_at: 0 };
  const view = acct => ({
    account: acct,
    held_microdollars: holds.get(acct) ?? 0,
    leased_microdollars: lease(acct).leased,
    lease_expires_at: lease(acct).expires_at || null,
    withdrawal_pending: false,
    policy
  });
  const grant = (acct, want) => {
    const hold = holds.get(acct) ?? 0;
    leases.set(acct, { leased: Math.min(Math.max(lease(acct).leased, Math.min(want, hold)), hold), expires_at: now() + DAY });
  };
  const tally = {
    calls, revenue: 0, down: false,
    /** Adds `amount` µ$ to `acct`'s cronly allowance (once per `id`, if given). */
    fund(acct, amount, id) {
      if (id !== undefined) {
        if (funded.has(id)) return false;
        funded.add(id);
      }
      holds.set(acct, (holds.get(acct) ?? 0) + amount);
      return true;
    },
    /** Moves `from`'s allowance to `to`: in tests, money follows an account when it links DBA. */
    merge(from, to) {
      if (from === to || !holds.get(from)) return;
      holds.set(to, (holds.get(to) ?? 0) + holds.get(from));
      holds.set(from, 0);
      leases.delete(from);
    },
    /** Sets `acct`'s cronly allowance outright (and caps its lease to it). */
    setHold(acct, amount) {
      holds.set(acct, amount);
      if (lease(acct).leased > amount) leases.set(acct, { ...lease(acct), leased: amount });
    },
    /** The user's cronly allowance (hold) in tally. */
    hold: acct => holds.get(acct) ?? 0,
    leased: acct => lease(acct).leased,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      calls.push(path);
      if (tally.down) throw new Error('tally unreachable');
      const local = /^LocalDev (.+)$/.exec(request.headers.get('Authorization') || '')?.[1];
      if (local) {
        // Local-mode user routes, as `wrangler dev` of tally answers them (cronly's /api/dev/deposit).
        const body = await request.json();
        const key = `${local}:${request.headers.get('Idempotency-Key')}`; // Keys are per account, as in tally.
        if (results.has(key)) return Response.json(results.get(key));
        if (path === '/v1/dev/topups') users.set(local, (users.get(local) ?? 0) + body.credit_microdollars);
        else if (path === '/v1/allowances/cronly') {
          if ((users.get(local) ?? 0) < body.amount_microdollars) {
            return Response.json({ error: 'Insufficient balance', code: 'insufficient_balance' }, { status: 402 });
          }
          users.set(local, users.get(local) - body.amount_microdollars);
          holds.set(local, (holds.get(local) ?? 0) + body.amount_microdollars);
        } else return Response.json({ error: 'Not found', code: 'not_found' }, { status: 404 });
        results.set(key, { ok: true });
        return Response.json({ ok: true });
      }
      if (request.headers.get('Authorization') !== 'Service tly_cronly_test') {
        return Response.json({ error: 'Invalid service key', code: 'invalid_auth' }, { status: 401 });
      }
      const body = await request.json();
      if (path === '/v1/service/leases') {
        grant(body.account, body.want_microdollars);
        return Response.json(view(body.account));
      }
      if (path === '/v1/service/settlements') {
        return Response.json({ results: body.items.map(item => {
          if (results.has(item.settlement_id)) return results.get(item.settlement_id);
          const accepted = Math.min(item.amount_microdollars, lease(item.account).leased, holds.get(item.account) ?? 0);
          holds.set(item.account, (holds.get(item.account) ?? 0) - accepted);
          leases.set(item.account, { ...lease(item.account), leased: lease(item.account).leased - accepted });
          tally.revenue += accepted;
          grant(item.account, item.lease_want_microdollars ?? 0);
          const result = { status: 200, accepted_microdollars: accepted, rejected_microdollars: item.amount_microdollars - accepted, ...view(item.account) };
          results.set(item.settlement_id, result);
          return result;
        }) });
      }
      return Response.json({ error: 'Not found', code: 'not_found' }, { status: 404 });
    }
  };
  return tally;
}

/** Gives `env` a fake tally (once) and the key it accepts. */
export function withTally(env) {
  if (!env.TALLY) {
    env.TALLY = fakeTally();
    env.TALLY_KEY = 'tly_cronly_test';
  }
  return env.TALLY;
}

/**
 * Test funding for an account's object, standing in for a top-up and allowance in tally (cronly
 * itself no longer takes deposits). The account pays as its DBA link, or else as its own id.
 */
export async function fundAccount(object, env, { id, amount }) {
  const account = await object.storage.transaction(async tx => {
    const link = await tx.get('dba-link');
    if (link?.dba_account) return link.dba_account;
    const profile = await tx.get('profile');
    if (!profile) return null;
    const local = await tx.get(LOCAL_ACCOUNT);
    if (local) return local;
    await tx.put(LOCAL_ACCOUNT, profile.id);
    return profile.id;
  });
  if (!account) throw new Error('fundAccount: init the account first');
  if (!withTally(env).fund(account, amount, id === undefined ? undefined : `${account}:${id}`)) return { duplicate: true };
  // What cronly would learn on its next lease call: show the new allowance at once.
  await object.storage.transaction(async tx => {
    const key = `tally:a:${account}`;
    const s = await tx.get(key);
    const defaults = {
      leased: 0, expires_at: 0, withdrawal_pending: false, consumed: 0, count: 0,
      since: 0, reserved: 0, reservations: {}, inflight: 0, policy: null
    };
    await tx.put(key, { ...(s ?? defaults), allowance: withTally(env).hold(account) });
    await rearmLowBalance(tx); // As the tally-refresh operation does.
  });
  return { balance_microdollars: withTally(env).hold(account) };
}

/**
 * For ledger unit tests that drive a storage transaction directly: makes `amount` µ$ spendable on
 * the local lease of the account (profile id `self` unless one exists) without a ledger call.
 */
export async function leaseFunds(tx, _id, amount, now = Date.now()) {
  const profile = await tx.get('profile');
  if (!(await tx.get(LOCAL_ACCOUNT))) await tx.put(LOCAL_ACCOUNT, profile?.id || 'self');
  const account = (await tx.get('dba-link'))?.dba_account || await tx.get(LOCAL_ACCOUNT);
  const key = `tally:a:${account}`;
  const defaults = {
    allowance: 0, leased: 0, expires_at: 0, withdrawal_pending: false, consumed: 0,
    count: 0, since: 0, reserved: 0, reservations: {}, inflight: 0, policy: null
  };
  const s = (await tx.get(key)) ?? defaults;
  await tx.put(key, { ...s, allowance: s.allowance + amount, leased: s.leased + amount, expires_at: now + 365 * 86400000 });
  return { balance_microdollars: s.allowance + amount };
}

/**
 * Leaves exactly `amount` µ$ spendable for the account behind `storage` (an AccountDO's), both on
 * its local lease and in the fake tally behind `env`, as if the rest had been spent. What is
 * already used or reserved here stays covered.
 */
export async function setSpendable(env, storage, amount) {
  const account = (await storage.get('dba-link'))?.dba_account || await storage.get(LOCAL_ACCOUNT);
  const key = `tally:a:${account}`;
  const s = await storage.get(key);
  const used = (s?.consumed || 0) + (s?.reserved || 0) + (s?.inflight || 0);
  const defaults = {
    withdrawal_pending: false, consumed: 0, count: 0, since: 0,
    reserved: 0, reservations: {}, inflight: 0, policy: null
  };
  await storage.put(key, {
    ...(s ?? defaults),
    leased: used + amount,
    allowance: used + amount,
    expires_at: Math.max(s?.expires_at || 0, Date.now() + DAY)
  });
  withTally(env).setHold(account, used + amount);
}
