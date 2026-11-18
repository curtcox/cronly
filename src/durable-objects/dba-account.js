import { assert } from '../utils/errors.js';

/** OIDC link requests expire quickly; the user is waiting at devicebasedauth.org meanwhile. */
export const DBA_STATE_TTL_MS = 10 * 60000;
const MAX_PENDING_STATES = 10;

/**
 * The account half of a devicebasedauth.org link, run inside the AccountDO transaction.
 * Rows: `dba-link` (the confirmed link), `dba-oidc:<state>` (pending OIDC requests),
 * `dba-key:<credential id>` (DBA credentials seen on this account).
 */
export async function dbaAccountOp(tx, args) {
  const now = Date.now();
  switch (args.op) {
    case 'dba-link-begin': {
      // The PKCE verifier and nonce stay server-side; only `state` travels in the URL.
      let pending = 0;
      for (const [key, row] of await tx.list({ prefix: 'dba-oidc:' })) { if (row.expires_at <= now) await tx.delete(key); else pending++; }
      assert(pending < MAX_PENDING_STATES, 'rate_limited', 'Too many pending devicebasedauth.org link requests; finish one or wait 10 minutes', 429);
      const expires_at = now + DBA_STATE_TTL_MS;
      await tx.put(`dba-oidc:${args.oidc.state}`, { oidc: args.oidc, expires_at });
      return { expires_at };
    }
    case 'dba-link-take': {
      // Single use: a replayed callback cannot redeem the same state twice.
      const key = `dba-oidc:${args.state}`; const row = await tx.get(key);
      if (row) await tx.delete(key);
      assert(row && row.expires_at > now, 'invalid_state', 'This link request expired or is unknown; start again', 400);
      return { oidc: row.oidc };
    }
    case 'dba-link-set': {
      const prior = await tx.get('dba-link');
      await tx.put('dba-link', { dba_account: args.dba_account, subject: args.subject, issuer: args.issuer, linked_at: prior?.dba_account === args.dba_account ? prior.linked_at : now });
      if (prior?.dba_account !== args.dba_account) {
        await deleteCredentials(tx);
        await tx.put(`audit:${now}:dba-link`, { kind: 'link_dba', dba_account: args.dba_account, previous: prior?.dba_account || null, created_at: now });
      }
      return { previous: prior?.dba_account || null };
    }
    case 'dba-unlink': {
      const prior = await tx.get('dba-link');
      if (prior) {
        await tx.delete('dba-link'); await deleteCredentials(tx);
        await tx.put(`audit:${now}:dba-unlink`, { kind: 'unlink_dba', dba_account: prior.dba_account, created_at: now });
      }
      return { previous: prior?.dba_account || null };
    }
    case 'dba-link-status': {
      const link = await tx.get('dba-link');
      const credentials = [...(await tx.list({ prefix: 'dba-key:' })).values()].filter(row => row.expires_at > now);
      return { linked: Boolean(link), dba_account: link?.dba_account || null, linked_at: link?.linked_at || null, credentials };
    }
    default: assert(false, 'unknown_operation', 'Unknown internal operation', 404);
  }
}

// Credentials belong to the DBA account; a different (or no) link must not inherit them.
async function deleteCredentials(tx) {
  for (const key of (await tx.list({ prefix: 'dba-key:' })).keys()) await tx.delete(key);
}
