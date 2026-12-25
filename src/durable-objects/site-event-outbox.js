// The outbox and its prepaid charge share the account transaction.
import { price } from '../utils/pricing.js';
import { digest } from '../utils/crypto.js';
import { siteEventSigningReady } from '../services/site-events.js';
import { funds } from './ledger.js';
import { metered } from './metered.js';
import { claimOutboxEntry } from './outbox.js';

export const SITE_EVENT_OUTBOX = 'evout:';
const CONSENT = 'site-events';
const MAX_PENDING = 50;
const TYPES = new Set(['run.finished', 'run.failed', 'balance.low', 'account.link_removed', 'credential.revoked']);
/**
 * Account events (cronly has no account freeze, so it never sends account.frozen; credential.revoked
 * is an API key revoked because it leaked, DBA GH8). After one is
 * published, cronly also shows it to DBA (an event receipt), which marks the joined view's cached
 * cronly summary stale; `account_event` prepays that receipt.
 */
export const ACCOUNT_TYPES = new Set(['balance.low', 'account.link_removed', 'credential.revoked']);
/** balance.low fires when spendable credit first falls below $1, and re-arms at $1 or more. */
export const LOW_BALANCE_MICRODOLLARS = 1_000_000;
const LOW = 'site-events-low';

/**
 * Record DBA's latest `events.consent` for the linked DBA account. An older version changes
 * nothing; a token refusal clears the types but keeps the version, so DBA's next change wins.
 */
export async function consentOp(tx, { dba_account, types, version, refused = false }) {
  const link = await tx.get('dba-link');
  if (link?.dba_account !== dba_account) return { applied: false };
  const current = await tx.get(CONSENT);
  if (refused) {
    if (current?.types?.length) await tx.put(CONSENT, { ...current, types: [] });
    return { applied: !!current?.types?.length };
  }
  if (current && current.version >= version) return { applied: false };
  await tx.put(CONSENT, { types: types.filter(type => TYPES.has(type)), version });
  return { applied: true };
}

// Longer ids (a caller's own long Idempotency-Key) are left out: the whole signed event must fit in 4 KiB.
const MAX_RUN_ID = 512;
const runType = outcome => {
  if (outcome === 'success') return 'run.finished';
  return ['failure', 'expired'].includes(outcome) ? 'run.failed' : null;
};

/**
 * Called when a run that was still held settles (in the same transaction) or expires: when the owner consented
 * to this outcome's type and can pay, charge `site_event` and stage the message. A rollback stages
 * nothing; a replayed settlement finds no hold and stages nothing again.
 */
export async function queueRunEvent(tx, env, { hold, outcome, alarmBy }) {
  const type = runType(outcome);
  if (!type || !hold?.job) return null;
  const consent = await tx.get(CONSENT);
  const link = await tx.get('dba-link');
  if (!consent?.types?.includes(type) || !link?.dba_account || !env.DBA_EVENTS_KEY || !siteEventSigningReady(env)) return null;
  if ((await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: MAX_PENDING })).size >= MAX_PENDING) return null;
  const amount = price('site_event');
  const { balance_microdollars: balance, held_microdollars: held } = await funds(tx);
  if (balance - held < amount) return null;
  const jti = `run_${(await digest(hold.id)).slice(0, 32)}`;
  await metered(tx, 'site_event', { id: `site-event:${jti}` });
  const profile = await tx.get('profile');
  const message = {
    kind: 'site-event',
    account: profile.id,
    dba_account: link.dba_account,
    type,
    jti,
    data: { job: hold.job, ...(hold.id.length <= MAX_RUN_ID ? { run_id: hold.id } : {}), outcome, charged_microdollars: amount }
  };
  await tx.put(`${SITE_EVENT_OUTBOX}${jti}`, message);
  await alarmBy(tx, Date.now() + 1000);
  return message;
}

/**
 * Stage one consented account event in the caller's transaction, charged `account_event` (idempotent
 * on the event id). `dbaAccount` defaults to the current link; unlinking passes the one it removes.
 * @param {any} tx
 * @param {Record<string, any>} env
 * @param {{ type: string, id: string, data: Record<string, any>, dbaAccount?: string, alarmBy: Function }} event
 */
export async function queueAccountEvent(tx, env, { type, id, data, dbaAccount, alarmBy }) {
  const consent = await tx.get(CONSENT);
  const target = dbaAccount || (await tx.get('dba-link'))?.dba_account;
  if (!ACCOUNT_TYPES.has(type) || !consent?.types?.includes(type) || !target || !env.DBA_EVENTS_KEY || !siteEventSigningReady(env)) return null;
  if ((await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: MAX_PENDING })).size >= MAX_PENDING) return null;
  const amount = price('account_event');
  const { balance_microdollars: balance, held_microdollars: held } = await funds(tx);
  if (balance - held < amount) return null;
  const jti = `${type.replace('.', '_')}_${(await digest(id)).slice(0, 32)}`;
  if (await tx.get(`receipt:site-event:${jti}`)) return null;
  await metered(tx, 'account_event', { id: `site-event:${jti}` });
  const profile = await tx.get('profile');
  const message = { kind: 'site-event', account: profile.id, dba_account: target, type, jti, receipt: true, data: { ...data, charged_microdollars: amount } };
  await tx.put(`${SITE_EVENT_OUTBOX}${jti}`, message);
  await alarmBy(tx, Date.now() + 1000);
  return message;
}

/**
 * Check the low-balance edge after spending: below $1 sends balance.low once; $1 or
 * more re-arms it. Spending by the event itself never sends another.
 */
export async function checkLowBalance(tx, env, { id, alarmBy }) {
  const { balance_microdollars: balance, held_microdollars: held } = await funds(tx);
  const available = balance - held;
  const low = await tx.get(LOW);
  if (available >= LOW_BALANCE_MICRODOLLARS) {
    if (low) await tx.delete(LOW);
    return null;
  }
  if (low) return null;
  const consent = await tx.get(CONSENT);
  if (!consent?.types?.includes('balance.low')) return null;
  const staged = await queueAccountEvent(tx, env, {
    type: 'balance.low',
    id,
    alarmBy,
    data: {
      balance_microdollars: Math.max(0, available - price('account_event')),
      threshold_microdollars: LOW_BALANCE_MICRODOLLARS
    }
  });
  if (staged) await tx.put(LOW, { at: Date.now(), jti: staged.jti });
  return staged;
}

/**
 * Re-arm balance.low once the allowance is back at $1 or more. Money now arrives in tally, so
 * cronly sees it only when it re-reads its lease (a renewal or a refresh), not as a deposit.
 */
export async function rearmLowBalance(tx) {
  if (!(await tx.get(LOW))) return;
  const { balance_microdollars: balance, held_microdollars: held } = await funds(tx);
  if (balance - held >= LOW_BALANCE_MICRODOLLARS) await tx.delete(LOW);
}

/** Move one staged event to the queue per call (the alarm repeats while any remain). */
export async function flushSiteEvent(object) {
  const message = await claimOutboxEntry(object.storage, SITE_EVENT_OUTBOX);
  // Lost only if the queue refuses it: the fee was for an attempt cronly could not make.
  if (message) {
    try {
      await object.env.RUN_QUEUE.send(message);
    } catch {
      /* bounded loss, never a retry loop */
    }
  }
  return object.storage.transaction(async tx => (await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: 1 })).size > 0);
}
