import { assert } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { dbaAudience, dbaIssuer } from '../services/dba-issuer.js';
import { jobTransportUrl } from '../services/job-transport.js';
import { signCronlyEvent } from '../services/site-events.js';

/** The first attempt and one retry a minute later; each may need a fresh DBA token. */
export const SITE_EVENT_ATTEMPTS = 2;
const RETRY_SECONDS = 60;
const TOPIC = /^(?:@[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[A-Za-z0-9_-]{1,64}|t_[a-z2-7]{26})$/;

async function eventToken(env, dbaAccount) {
  const response = await (env.DBA_FETCH || fetch)(`${dbaIssuer(env)}/api/v1/joined/event-token`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
    headers: { Authorization: `ApiKey ${env.DBA_EVENTS_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: dbaAccount, source: dbaAudience(env) })
  });
  const body = await response.json().catch(() => ({}));
  if (
    response.ok &&
    typeof body.token === 'string' &&
    typeof body.topic === 'string' &&
    TOPIC.test(body.topic) &&
    Array.isArray(body.types)
  ) {
    return { token: body.token, topic: body.topic, types: body.types };
  }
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
    if (grant.refused) {
      await doRpc(env, 'ACCOUNTS', account, 'site-events-consent', { dba_account: dbaAccount, refused: true });
      message.ack();
      return;
    }
    if (!grant.types.includes(type)) {
      message.ack();
      return;
    }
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
