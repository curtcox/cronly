import { base64url, unbase64url } from '../utils/crypto.js';
import { assert } from '../utils/errors.js';

/** Page retained private identities, including deleted jobs, returning only rotation metadata. */
export async function jobKeyPlan(tx, cursor) {
  let after;
  if (cursor != null) {
    assert(typeof cursor === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(cursor), 'invalid_cursor', 'Invalid job key cursor');
    try {
      after = new TextDecoder('utf-8', { fatal: true }).decode(unbase64url(cursor));
    } catch { /* Refuse below. */ }
    assert(typeof after === 'string' && /^dba-job:[a-z0-9-]{1,64}$/.test(after), 'invalid_cursor', 'Invalid job key cursor');
  }
  const rows = [...await tx.list({ prefix: 'dba-job:', limit: 32, ...(after ? { startAfter: after } : {}) })];
  return { items: rows.filter(([, row]) => row.identity).map(([key, row]) => ({ name: key.slice(8), jkt: row.identity.jkt,
    key_version: row.identity.sealed.key_version, state_key_version: row.sealed?.key_version || null,
    status: row.phase, retained_until: row.retention_deadline })),
  next_cursor: rows.length === 32 ? base64url(new TextEncoder().encode(rows.at(-1)[0])) : null };
}
