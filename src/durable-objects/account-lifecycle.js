// Account export and deletion (devicebasedauth.org spec/conventions.md, B11 J8; Privacy: export of
// definitions and retained runs, ledger and audit kept for statutory retention after closure).
import { assert } from '../utils/errors.js';
import { COLLECTIONS } from '../services/definitions.js';
import { loadConfig } from './definitions.js';
import { stopJobBroker } from './job-schedule.js';
import { funds } from './ledger.js';
import { listHolds } from './hold-storage.js';
import { listLedger } from './ledger-history.js';
import { dbaAccountOp } from './dba-account.js';

export const EXPORT_FORMAT = 'cronly-account-export/1';
export const CLOSE_CONFIRMATION = 'delete';

/** Everything the account holds about itself. Secret values are write-only and never exported. */
export async function exportAccount(tx) {
  const profile = await tx.get('profile');
  const { holds, ...money } = await funds(tx);
  const keys = [...(await tx.list({ prefix: 'key:' })).values()].map(({ hash: _hash, request_hash: _request, creation_response: _response, ...key }) => key);
  const ledger = await listLedger(tx, { reverse: true });
  const audit = [...await tx.list({ prefix: 'audit:', reverse: true, limit: 1000 })];
  return {
    format: EXPORT_FORMAT, exported_at: new Date().toISOString(),
    account: { id: profile.id, created_at: profile.created_at, frozen: !!profile.frozen },
    ...money, holds: holds.map(({ id, amount, expires_at }) => ({ id, amount, expires_at })),
    config: await loadConfig(tx, true), keys,
    dba_link: await dbaAccountOp(tx, { op: 'dba-link-status' }),
    ledger: { items: ledger.items, next_cursor: ledger.next_cursor, more: '/api/transactions' },
    audit: { items: audit.map(([, value]) => value), next_cursor: audit.length === 1000 ? audit.at(-1)[0] : null, more: '/api/audit' },
  };
}

/**
 * Close the account: delete every definition (jobs stop as when deleted one by one), revoke its
 * keys and unlink devicebasedauth.org. Only an empty, idle account closes, so no money changes
 * hands here (Terms: request a refund before closing). The ledger and audit stay as financial
 * records; sign-ins are refused afterwards.
 */
export async function closeAccount(tx, args) {
  assert(args.confirm === CLOSE_CONFIRMATION, 'confirmation_required', `Send {"confirm":"${CLOSE_CONFIRMATION}"} to delete the account`);
  const profile = await tx.get('profile');
  if (profile.closed_at) return { closed: true, closed_at: profile.closed_at, previous_dba_account: null };
  const { balance_microdollars, held_microdollars } = await funds(tx);
  assert(held_microdollars === 0 && (await listHolds(tx)).length === 0, 'runs_in_progress', 'Wait for running work to settle, then delete the account', 409);
  assert(balance_microdollars === 0, 'balance_remaining', 'Request a refund of the remaining balance (support@cronly.org) or spend it before deleting the account', 409, { balance_microdollars });
  const now = Date.now(); let deleted = 0;
  for (const kind of COLLECTIONS) {
    for (const key of (await tx.list({ prefix: `def:${kind}:` })).keys()) {
      const name = key.slice(`def:${kind}:`.length);
      await tx.delete(key); deleted++;
      if (kind === 'jobs') {
        await tx.put(`sync:${name}`, { name, account: profile.id, version: crypto.randomUUID() });
        await stopJobBroker(tx, profile.id, name);
      }
    }
  }
  let revoked = 0;
  for (const [key, record] of await tx.list({ prefix: 'key:' })) {
    if (!record.revoked) { await tx.put(key, { ...record, revoked: true }); revoked++; }
  }
  const { previous } = await dbaAccountOp(tx, { op: 'dba-unlink' });
  await tx.put('profile', { ...profile, closed_at: now });
  await tx.put(`audit:${now}:close`, { kind: 'account.closed', definitions_deleted: deleted, keys_revoked: revoked, created_at: now });
  const alarm = await tx.getAlarm(); if (alarm === null || alarm > now + 1000) await tx.setAlarm(now + 1000);
  return { closed: true, closed_at: now, definitions_deleted: deleted, keys_revoked: revoked, previous_dba_account: previous };
}
