import { linkApprovalSeconds } from '../services/dba-account-policy.js';
import { operationHandler } from '../utils/do-operation.js';
import { stopJobBroker } from './job-schedule.js';
import { assert } from '../utils/errors.js';
import { metered } from './metered.js';
import { meterQuote } from '../utils/pricing.js';
import { tallyAccount } from './tally.js';

const MAX_PENDING_STATES = 10;
const MAX_CREDENTIALS = 1000;
const MAX_SESSIONS = 20;

/** The per-key budget for a DBA credential: its grant's monthly cap, in µ$ per UTC month. */
export async function dbaKeyBudget(tx, id) {
  const key = await tx.get(`dba-key:${id}`);
  // Unlinking deletes the row, and a revocation seen before a retry marks it, so queued work
  // started by the credential is refused too.
  assert(key && key.expires_at > Date.now(), 'invalid_auth', 'devicebasedauth.org credential expired or account unlinked', 401);
  assert(!key.revoked, 'invalid_auth', 'devicebasedauth.org credential revoked', 401);
  return { key_id: id, key_budget: key.monthly_spend_microdollars === null ? {} : { month: key.monthly_spend_microdollars } };
}

/** Link and credential operations run inside the AccountDO transaction. */
export const DBA_ACCOUNT_OPERATIONS = Object.freeze({
  async 'dba-link-begin'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    // The PKCE verifier and nonce stay server-side; only `state` travels in the URL.
    let pending = 0;
    for (const [key, row] of await tx.list({ prefix: 'dba-oidc:' })) {
      if (row.expires_at <= now) await tx.delete(key);
      else pending++;
    }
    assert(
      pending < MAX_PENDING_STATES,
      'rate_limited',
      'Too many pending devicebasedauth.org link requests; finish one or wait for its approval window to expire',
      429
    );
    // A first link has no payer until OIDC verifies one. Keep that bootstrap bounded;
    // its charge commits with the link, before the identity becomes usable.
    const charge_on_completion = !await tallyAccount(tx);
    const receipt = charge_on_completion ? null : await metered(tx, 'dba_link', { id: `dba-link:${args.oidc.state}` });
    const expires_at = now + linkApprovalSeconds(args.approval_timeout_seconds) * 1000;
    await tx.put(`dba-oidc:${args.oidc.state}`, { oidc: args.oidc, expires_at, charge_on_completion });
    return { expires_at, cost_microdollars: receipt?.charged || 0, charge_on_completion };
  },
  async 'dba-link-finish-quote'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    const row = await tx.get(`dba-oidc:${args.state}`);
    assert(row && row.expires_at > now, 'invalid_state', 'This link request expired or is unknown; start again', 400);
    return meterQuote('dba_link', { units: row.charge_on_completion ? 1 : 0 });
  },
  async 'dba-link-take'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    // Single use: a replayed callback cannot redeem the same state twice.
    const key = `dba-oidc:${args.state}`;
    const row = await tx.get(key);
    if (row) await tx.delete(key);
    assert(row && row.expires_at > now, 'invalid_state', 'This link request expired or is unknown; start again', 400);
    return { oidc: row.oidc, charge_on_completion: row.charge_on_completion === true };
  },
  async 'dba-link-set'(tx, args, beforeLinkChange) {
    const now = Date.now();
    const prior = await tx.get('dba-link');
    if (prior && prior.dba_account !== args.dba_account) await beforeLinkChange?.(prior);
    await tx.put('dba-link', {
      dba_account: args.dba_account,
      subject: args.subject,
      issuer: args.issuer,
      linked_at: prior?.dba_account === args.dba_account ? prior.linked_at : now
    });
    // This row and the charge share the transaction. A short lease rolls both back;
    // AccountDO renews outside it using the OIDC-verified payer, then retries.
    const receipt = args.deferred_charge_state
      ? await metered(tx, 'dba_link', { id: `dba-link:${args.deferred_charge_state}` })
      : null;
    if (prior?.dba_account !== args.dba_account) {
      await deleteCredentials(tx);
      await tx.put(`audit:${now}:dba-link`, { kind: 'link_dba', dba_account: args.dba_account, previous: prior?.dba_account || null, created_at: now });
    }
    return { previous: prior?.dba_account || null, cost_microdollars: receipt?.charged || 0 };
  },
  async 'dba-unlink'(tx, _args, beforeLinkChange) {
    const now = Date.now();
    const prior = await tx.get('dba-link');
    if (prior) {
      await beforeLinkChange?.(prior);
      await tx.delete('dba-link');
      await deleteCredentials(tx);
      await tx.put(`audit:${now}:dba-unlink`, { kind: 'unlink_dba', dba_account: prior.dba_account, created_at: now });
    }
    return { previous: prior?.dba_account || null };
  },
  async 'dba-link-status'(tx, _args, _beforeLinkChange) {
    const now = Date.now();
    const link = await tx.get('dba-link');
    const credentials = [...(await tx.list({ prefix: 'dba-key:' })).values()].filter(row => row.expires_at > now);
    // Site-event types the owner allowed at devicebasedauth.org (DBA B11 J7), as last notified.
    const events = link ? (await tx.get('site-events'))?.types || [] : [];
    return { linked: Boolean(link), dba_account: link?.dba_account || null, linked_at: link?.linked_at || null, credentials, site_events: events };
  },
  async 'dba-authenticate'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    const link = await tx.get('dba-link');
    assert(
      link?.dba_account === args.dba_account,
      'account_not_linked',
      `Link devicebasedauth.org account ${args.dba_account} to your cronly account first`,
      403,
      { dba_account: args.dba_account }
    );
    if (args.service === 'joined-view') return {};
    const key = `dba-key:${args.credential_id}`;
    const prior = await tx.get(key);
    if (!prior) {
      assert(
        (await tx.list({ prefix: 'dba-key:', limit: MAX_CREDENTIALS })).size < MAX_CREDENTIALS,
        'dba_credential_limit',
        `At most ${MAX_CREDENTIALS} devicebasedauth.org credentials per account`,
        403
      );
    }
    // Renewals share the credential id; keep the latest expiry, the presented cap and status
    // entry. The verifier just found this version unrevoked, so it clears an earlier mark.
    // A connector (an AI client's MCP token, DBA spec/credential.md §6d) has no device: its row
    // only carries the grant's monthly cap and status entry, keyed by the connector record's id.
    const record = {
      id: args.credential_id,
      dba_account: args.dba_account,
      device_id: args.device_id,
      device_name: args.device_name,
      ...(args.connector ? { kind: 'connector', client_id: args.connector } : {}),
      monthly_spend_microdollars: args.monthly_spend_microdollars,
      expires_at: Math.max(prior?.expires_at || 0, args.expires_at),
      first_used_at: prior?.first_used_at || now,
      status: args.status || null
    };
    // Write only when something changed: this runs on every DBA-authenticated request.
    if (JSON.stringify(prior) !== JSON.stringify(record)) await tx.put(key, record);
    return {};
  },
  async 'dba-key-status'(tx, args, _beforeLinkChange) {
    // What a queued retry needs to re-check the credential at DBA before it is reserved.
    const key = await tx.get(`dba-key:${args.credential_id}`);
    return key ? { found: true, status: key.status || null, expires_at: key.expires_at, revoked: Boolean(key.revoked) } : { found: false };
  },
  async 'dba-key-revoked'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    const key = `dba-key:${args.credential_id}`;
    const row = await tx.get(key);
    if (row && !row.revoked) await tx.put(key, { ...row, revoked: true, revoked_at: now });
    return {};
  },
  async 'create-session'(tx, args, _beforeLinkChange) {
    const now = Date.now();
    const profile = await tx.get('profile');
    assert(profile && !profile.closed_at, 'account_closed', 'This cronly account was deleted', 403);
    const live = [];
    for (const [key, row] of await tx.list({ prefix: 'session:' })) {
      if (!row?.expires_at || row.expires_at <= now) await tx.delete(key);
      else live.push([key, row]);
    }
    if (live.length >= MAX_SESSIONS) {
      live.sort((a, b) => (a[1].created_at || 0) - (b[1].created_at || 0));
      for (const [key] of live.slice(0, live.length - MAX_SESSIONS + 1)) await tx.delete(key);
    }
    const session = {
      id: args.id,
      method: args.method || 'dba_signin',
      auth_time: args.auth_time || Math.floor(now / 1000),
      expires_at: args.expires_at,
      created_at: now
    };
    await tx.put(`session:${args.id}`, session);
    return session;
  },
  async 'check-session'(tx, args, _beforeLinkChange) {
    const profile = await tx.get('profile');
    assert(profile && !profile.closed_at, 'account_closed', 'This cronly account was deleted', 403);
    const row = await tx.get(`session:${args.id}`);
    assert(row && row.expires_at > Date.now(), 'invalid_auth', 'Session expired or signed out', 401);
    return { id: row.id, method: row.method, auth_time: row.auth_time };
  },
  async 'end-session'(tx, args, _beforeLinkChange) {
    if (args.all) {
      for (const key of (await tx.list({ prefix: 'session:' })).keys()) await tx.delete(key);
    } else if (args.id) {
      await tx.delete(`session:${args.id}`);
    }
    return { ended: true };
  }
});

/** Invoke a link operation inside an existing transaction without the RPC event hook. */
export function dbaAccountOp(tx, args) {
  return operationHandler(DBA_ACCOUNT_OPERATIONS, args.op)(tx, args);
}

// Credentials belong to the DBA account; a different (or no) link must not inherit them.
async function deleteCredentials(tx) {
  const profile = await tx.get('profile');
  for (const [key] of await tx.list({ prefix: 'def:jobs:' })) await stopJobBroker(tx, profile.id, key.slice('def:jobs:'.length));
  for (const key of (await tx.list({ prefix: 'dba-key:' })).keys()) await tx.delete(key);
}
