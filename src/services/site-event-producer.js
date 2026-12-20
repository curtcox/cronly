// Site events from cronly (devicebasedauth.org B11 J7, its spec/site-events.md): consent DBA pushes,
// a prepaid event queued in the same transaction as the run's settlement, and bounded delivery
// through a short-lived subetha publish token from DBA.
import { assert } from '../utils/errors.js';
import { doRpc } from '../durable-objects/rpc-client.js';
import { price } from '../utils/pricing.js';
import { funds } from '../durable-objects/ledger.js';
import { metered } from '../durable-objects/metered.js';
import { digest } from '../auth/crypto.js';
import { dbaIssuer } from '../auth/dba.js';
import { jobTransportUrl } from '../executor/job-transport.js';
import { signCronlyEvent, siteEventSigningReady } from './site-events.js';

export const SITE_EVENT_OUTBOX = 'evout:';
const CONSENT = 'site-events';
const MAX_PENDING = 50;
/** The first attempt and one retry a minute later; each may need a fresh DBA token. */
export const SITE_EVENT_ATTEMPTS = 2;
const RETRY_SECONDS = 60;
const TOPIC = /^(?:@[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[A-Za-z0-9_-]{1,64}|t_[a-z2-7]{26})$/;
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

/**
 * Called inside the settlement transaction of a run that was still held: when the owner consented
 * to this outcome's type and can pay, charge `site_event` and stage the message. A rollback stages
 * nothing; a replayed settlement finds no hold and stages nothing again.
 */
export async function queueRunEvent(tx, env, { hold, outcome, alarmBy }) {
  const type = outcome === 'success' ? 'run.finished' : outcome === 'failure' ? 'run.failed' : null;
  if (!type || !hold?.job) return null;
  const consent = await tx.get(CONSENT); const link = await tx.get('dba-link');
  if (!consent?.types?.includes(type) || !link?.dba_account || !env.DBA_EVENTS_KEY || !siteEventSigningReady(env)) return null;
  if ((await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: MAX_PENDING })).size >= MAX_PENDING) return null;
  const amount = price('site_event');
  const { balance_microdollars: balance, held_microdollars: held } = await funds(tx);
  if (balance - held < amount) return null;
  const jti = `run_${(await digest(hold.id)).slice(0, 32)}`;
  await metered(tx, 'site_event', { id: `site-event:${jti}` });
  const profile = await tx.get('profile');
  const message = { kind: 'site-event', account: profile.id, dba_account: link.dba_account, type, jti, data: { job: hold.job, outcome, charged_microdollars: amount } };
  await tx.put(`${SITE_EVENT_OUTBOX}${jti}`, message);
  await alarmBy(tx, Date.now() + 1000);
  return message;
}

/**
 * Stage one consented account event in the caller's transaction, charged `account_event` (idempotent
 * on the event id). `dbaAccount` defaults to the current link; unlinking passes the one it removes.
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
  if (available >= LOW_BALANCE_MICRODOLLARS) { if (low) await tx.delete(LOW); return null; }
  if (low) return null;
  const consent = await tx.get(CONSENT);
  if (!consent?.types?.includes('balance.low')) return null;
  const staged = await queueAccountEvent(tx, env, { type: 'balance.low', id, alarmBy, data: { balance_microdollars: Math.max(0, available - price('account_event')), threshold_microdollars: LOW_BALANCE_MICRODOLLARS } });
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
  const message = await object.storage.transaction(async tx => {
    const [entry] = await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: 1 });
    if (!entry) return null;
    await tx.delete(entry[0]); return entry[1];
  });
  // Lost only if the queue refuses it: the fee was for an attempt cronly could not make.
  if (message) { try { await object.env.RUN_QUEUE.send(message); } catch { /* bounded loss, never a retry loop */ } }
  return object.storage.transaction(async tx => (await tx.list({ prefix: SITE_EVENT_OUTBOX, limit: 1 })).size > 0);
}

async function eventToken(env, dbaAccount) {
  const response = await (env.DBA_FETCH || fetch)(`${dbaIssuer(env)}/api/v1/joined/event-token`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
    headers: { Authorization: `ApiKey ${env.DBA_EVENTS_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: dbaAccount, source: 'cronly.org' })
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok && typeof body.token === 'string' && typeof body.topic === 'string' && TOPIC.test(body.topic) && Array.isArray(body.types)) return { token: body.token, topic: body.topic, types: body.types };
  if (['events_paused', 'source_not_allowed'].includes(body.code)) return { refused: true };
  throw new Error('event token unavailable');
}

/** Best effort: the receipt only refreshes DBA's 60-second cache sooner; failures are ignored. */
async function sendReceipt(env, event) {
  try {
    const response = await (env.DBA_FETCH || fetch)(`${dbaIssuer(env)}/api/v1/joined/event-receipt`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
      headers: { Authorization: `ApiKey ${env.DBA_EVENTS_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ event })
    });
    await response.body?.cancel();
  } catch { /* never retried: the cache expires within a minute anyway */ }
}

/**
 * Queue consumer. Signs at delivery time (a fresh `iat` on the retry), keeps the stable `jti`, and
 * never logs the token or event. A refusal from DBA withdraws the local consent.
 */
export async function deliverSiteEvent(message, env) {
  const { account, dba_account: dbaAccount, type, jti, data } = message.body;
  try {
    const grant = await eventToken(env, dbaAccount);
    if (grant.refused) { await doRpc(env, 'ACCOUNTS', account, 'site-events-consent', { dba_account: dbaAccount, refused: true }); message.ack(); return; }
    if (!grant.types.includes(type)) { message.ack(); return; }
    const event = await signCronlyEvent(env, { acct: dbaAccount, jti, type, data });
    const response = await (env.SUBETHA_FETCH || fetch)(jobTransportUrl(env, `https://subetha.us/${grant.topic}`), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
      headers: { Authorization: `Bearer ${grant.token}`, 'Content-Type': 'application/jwt', 'Idempotency-Key': jti }, body: event
    });
    await response.body?.cancel();
    // A 4xx (no balance on subetha, budget reached, topic refused) will not improve in a minute.
    assert(response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429), 'delivery_failed', 'subetha delivery failed', 502);
    if (response.ok && message.body.receipt) await sendReceipt(env, event);
    message.ack();
  } catch {
    if ((message.attempts || 1) >= SITE_EVENT_ATTEMPTS) message.ack();
    else message.retry({ delaySeconds: RETRY_SECONDS });
  }
}
