import { operationHandler } from '../utils/do-operation.js';
import { assert, errorResponse } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { validateName } from '../services/definitions.js';

const PRUNE_EVERY_MS = 3600 * 1000;
const watchKey = cid => `w:${cid}`;
const statusKey = status => `r:${status.uri}#${status.idx}`;
function validStatus(status) {
  return (
    typeof status?.uri === 'string' &&
    new TextEncoder().encode(status.uri).length <= 2048 &&
    Number.isSafeInteger(status.idx) &&
    status.idx >= 0 &&
    status.idx < 2 ** 31
  );
}

function assertWatchRequest(args, now) {
  assert(
    /^crd_[A-Za-z0-9]{8,64}$/.test(args.cid) &&
      typeof args.account === 'string' &&
      /^[A-Za-z0-9_:@.-]{1,128}$/.test(args.account) &&
      Number.isSafeInteger(args.exp) &&
      args.exp > now &&
      validStatus(args.status) &&
      new TextEncoder().encode(args.status.uri).length <= 512,
    'invalid_watch',
    'Invalid private job revocation watch'
  );
  validateName(args.name);
}

/** Shared signed revocations and private per-job watches, retained until credential expiry. */
export class DbaRevocationsDO {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.env = env;
  }
  async fetch(request) {
    try {
      const args = await request.json();
      const result = await this.storage.transaction(tx => this.dispatch(tx, args));
      // Never call back while the storage transaction is held. Watch registration returns an
      // existing revocation, allowing the coordinator to mark its account without a deadlock.
      if (result.callbacks) {
        const delivered = await Promise.allSettled(
          result.callbacks.map(watch =>
            doRpc(this.env, 'ACCOUNTS', watch.account, 'job-dba-revoked', { name: watch.name, cid: watch.cid })
          )
        );
        assert(delivered.every(item => item.status === 'fulfilled'), 'unavailable', 'Could not notify every job; retry the signed event', 503);
        delete result.callbacks;
      }
      return Response.json(result);
    } catch (error) { return errorResponse(error); }
  }
  async dispatch(tx, args) {
    return operationHandler(DBA_REVOCATION_OPERATIONS, args.op)(tx, args);
  }
  /** Expired status entries and job watches cannot authorize work and need no further retention. */
  async alarm() {
    // Renewal may extend a watch while an alarm is pruning. Read/delete together so
    // an old snapshot cannot remove a freshly extended credential's revocation state.
    await this.storage.transaction(async tx => {
      let remaining = 0;
      for (const prefix of ['r:', 'w:']) {
        const rows = await tx.list({ prefix });
        for (const [key, entry] of rows) {
          if (entry.exp < Math.floor(Date.now() / 1000)) await tx.delete(key);
          else remaining++;
        }
      }
      if (remaining) await tx.setAlarm(Date.now() + PRUNE_EVERY_MS);
    });
  }
}

async function recordCredentialRevocation(tx, credential, now, callbacks) {
  assert(
    validStatus(credential?.status) && Number.isSafeInteger(credential.exp),
    'invalid_request',
    'Each credential needs status { uri, idx } and exp'
  );
  if (credential.exp < now) return false;
  const key = statusKey(credential.status);
  const prior = await tx.get(key);
  const cid = typeof credential.cid === 'string' ? credential.cid : null;
  if (!prior || prior.exp < credential.exp || prior.cid !== cid) {
    await tx.put(key, { exp: Math.max(prior?.exp || 0, credential.exp), cid, recorded_at: prior?.recorded_at || now });
  }
  const watch = cid ? await tx.get(watchKey(cid)) : null;
  if (watch) {
    if (!watch.revoked) {
      watch.revoked = true;
      await tx.put(watchKey(cid), watch);
    }
    callbacks.set(cid, watch); // repeats recover a previously failed cross-object callback
  }
  return true;
}

/** Operations for the private revocation namespace. */
export const DBA_REVOCATION_OPERATIONS = Object.freeze({
  async 'revoked'(tx, _args) {
    const now = Math.floor(Date.now() / 1000);
    // The whole status set: truncation could silently restore a revoked credential.
    const rows = await tx.list({ prefix: 'r:' });
    return { revoked: [...rows].filter(([, entry]) => entry.exp >= now).map(([key]) => key.slice(2)) };
  },
  async 'is-revoked'(tx, args) {
    const now = Math.floor(Date.now() / 1000);
    assert(validStatus(args.status), 'invalid_request', 'Expected status { uri, idx }');
    const entry = await tx.get(statusKey(args.status));
    return { revoked: !!entry && entry.exp >= now };
  },
  async 'watch-status'(tx, args) {
    const now = Math.floor(Date.now() / 1000);
    const watch = await tx.get(watchKey(args.cid));
    return {
      active: !!watch && watch.exp > now && watch.account === args.account && watch.name === args.name,
      revoked: watch?.revoked === true
    };
  },
  async 'watch'(tx, args) {
    const now = Math.floor(Date.now() / 1000);
    assertWatchRequest(args, now);
    const prior = await tx.get(watchKey(args.cid));
    assert(
      !prior || (prior.account === args.account && prior.name === args.name),
      'watch_conflict',
      'This credential belongs to another job',
      409
    );
    const revoked = prior?.revoked === true || (await tx.get(statusKey(args.status)))?.exp >= now;
    const watch = {
      cid: args.cid,
      account: args.account,
      name: args.name,
      status: args.status,
      exp: Math.max(prior?.exp || 0, args.exp),
      revoked: !!revoked
    };
    // First registration is before activation. Renewals retain this CID watch and its
    // sticky revocation bit, even if the issuer moves the status entry on renewal.
    assert(
      new TextEncoder().encode(watchKey(args.cid) + JSON.stringify(watch)).length <= 1024,
      'invalid_watch',
      'Revocation watch is too large'
    );
    if (JSON.stringify(prior) !== JSON.stringify(watch)) await tx.put(watchKey(args.cid), watch);
    if (!(await tx.getAlarm())) await tx.setAlarm(Date.now() + PRUNE_EVERY_MS);
    return { revoked: watch.revoked };
  },
  async 'revoke'(tx, args) {
    const now = Math.floor(Date.now() / 1000);
    const credentials = Array.isArray(args.credentials) ? args.credentials : [];
    assert(credentials.length > 0 && credentials.length <= 100, 'invalid_request', 'Expected 1–100 revoked credentials');
    let recorded = 0;
    const callbacks = new Map();
    for (const credential of credentials) {
      if (await recordCredentialRevocation(tx, credential, now, callbacks)) recorded++;
    }
    if (!(await tx.getAlarm())) await tx.setAlarm(Date.now() + PRUNE_EVERY_MS);
    return { recorded, callbacks: [...callbacks.values()] };
  }
});
