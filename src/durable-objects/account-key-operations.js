import { alarmBy } from './account-alarm.js';
import { parseScopes } from '../utils/scopes.js';
import { queueAccountEvent } from './site-event-outbox.js';
import { assert } from '../utils/errors.js';
import { meterQuote, price } from '../utils/pricing.js';
import { funds } from './ledger.js';
import { metered } from './metered.js';

export const accountKeyOperations = Object.freeze({
  async 'create-key'(_object, tx, args) {
    const prior = await tx.get(`key:${args.id}`);
    if (prior && !args.dry_run) {
      assert(prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409);
      // Keep the original response independent of later revocation. Legacy
      // records recover their original charge from the permanent receipt.
      const { hash: _hash, request_hash: _requestHash, revoked: _revoked, ...metadata } = prior;
      return (
        prior.creation_response || {
          ...metadata,
          cost_microdollars: (await tx.get(`receipt:key:${args.id}`))?.charged ?? price('change')
        }
      );
    }
    const scopes = parseScopes(args.scopes);
    assert(scopes?.length, 'invalid_scopes', 'Expected known scopes');
    assert(
      args.daily_spend_microdollars === null ||
        (Number.isSafeInteger(args.daily_spend_microdollars) && args.daily_spend_microdollars >= 0),
      'invalid_budget',
      'Invalid daily spend cap'
    );
    assert(
      args.expires_at > Date.now() && args.expires_at <= Date.now() + 366 * 86400000,
      'invalid_expiry',
      'Expiry must be within a year'
    );
    assert(prior || (await tx.list({ prefix: 'key:' })).size < 100, 'key_limit', 'Maximum 100 API keys');
    return metered(tx, 'change', { id: `key:${args.id}`, dry_run: args.dry_run }, async receipt => {
      const record = {
        id: args.id,
        name: args.name,
        hash: args.hash,
        scopes,
        daily_spend_microdollars: args.daily_spend_microdollars,
        expires_at: args.expires_at,
        request_hash: args.request_hash
      };
      const { hash: _hash, request_hash: _requestHash, ...metadata } = record;
      const response = {
        ...metadata,
        cost_microdollars: receipt.charged,
        balance_microdollars: (await funds(tx)).balance_microdollars
      };
      await tx.put(`key:${args.id}`, { ...record, creation_response: response });
      await tx.put(`audit:${Date.now()}:${args.id}`, { kind: 'create_key', id: args.id, created_at: Date.now() });
      return response;
    });
  },
  async 'leaked-key'(object, tx, args) {
    const key = await tx.get(`key:${args.id}`);
    if (!key || key.hash !== args.hash) return { label: 'false_positive', revoked: false };
    if (key.revoked) return { label: 'true_positive', revoked: false };
    const url =
      typeof args.url === 'string' && args.url.startsWith('https://github.com/')
        ? args.url.slice(0, 300)
        : undefined;
    await tx.put(`key:${args.id}`, {
      ...key,
      revoked: true,
      revoked_reason: 'leaked',
      ...(url ? { leaked_url: url } : {})
    });
    await tx.put(`audit:${Date.now()}:leaked:${args.id}`, {
      kind: 'leaked_key',
      id: args.id,
      ...(url ? { url } : {}),
      created_at: Date.now()
    });
    await queueAccountEvent(tx, object.env, {
      type: 'credential.revoked',
      id: `leaked:${args.id}`,
      alarmBy,
      data: { key_id: args.id, reason: 'leaked', ...(url ? { url } : {}) }
    });
    return { label: 'true_positive', revoked: true };
  },
  async 'revoke-key'(_object, tx, args) {
    const receiptKey = `key-revoke:${args.request_id || args.id}`;
    const prior = !args.dry_run && (await tx.get(receiptKey));
    if (prior) {
      assert(prior.id === args.id, 'idempotency_conflict', 'Idempotency key reused', 409);
      return prior.response;
    }
    const key = await tx.get(`key:${args.id}`);
    assert(key, 'not_found', 'Key not found', 404);
    if (args.dry_run) return meterQuote('change', { units: key.revoked ? 0 : 1 });
    let charged = 0;
    if (!key.revoked) {
      if (!args.waived) charged = (await metered(tx, 'change', { id: `revoke:${args.id}` })).charged;
      await tx.put(`key:${args.id}`, { ...key, revoked: true });
      await tx.put(`audit:${Date.now()}:revoke:${args.id}`, {
        kind: 'revoke_key',
        id: args.id,
        created_at: Date.now()
      });
    }
    const response = { cost_microdollars: charged, balance_microdollars: (await funds(tx)).balance_microdollars };
    // A free answer needs no receipt: repeating it finds the key already revoked.
    if (charged) await tx.put(receiptKey, { id: args.id, response });
    return response;
  },
  async 'authenticate-key'(_object, tx, args) {
    const key = await tx.get(`key:${args.id}`);
    assert(
      key && !key.revoked && key.hash === args.hash && key.expires_at > Date.now(),
      'invalid_auth',
      'Invalid API key',
      401
    );
    return { scopes: key.scopes };
  }
});
