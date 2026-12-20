import { digest } from '../utils/crypto.js';
import { assert } from '../utils/errors.js';
import { loadConfig, mutate, keyBudget } from './definitions.js';
import { funds, settle } from './ledger.js';
import { metered } from './metered.js';

export const accountProseOperations = Object.freeze({
  async 'begin-prose'(_object, tx, args) {
    const prior = await tx.get(`prose:${args.id}`);
    if (prior) {
      assert(prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409);
      return { duplicate: true, response: prior.response };
    }
    // Read the frozen account view before holding credit. A failed read
    // cannot leave an unstarted provider request to expire at its maximum.
    const config =
      args.mode === 'ask' || args.mode === 'change'
        ? await loadConfig(tx, { publicView: true, includeRunPrices: true })
        : undefined;
    const base_hash = args.mode === 'change' ? await digest(JSON.stringify(config)) : undefined;
    return metered(
      tx,
      'prose',
      {
        id: args.id,
        prepare: async () => ({ ttl_ms: 240000, ...(await keyBudget(tx, args.key_id)) })
      },
      async ({ amount }) => {
        await tx.put(`prose:${args.id}`, { request_hash: args.request_hash });
        return { config, base_hash, amount };
      }
    );
  },
  async 'finish-prose'(_object, tx, args) {
    const prior = await tx.get(`prose:${args.id}`);
    assert(prior, 'not_found', 'Prose request not found', 404);
    if (prior.response) return prior.response;
    const receipt = await settle(tx, args.id, args.actual);
    const response = { ...args.response, cost_microdollars: receipt.charged };
    await tx.put(`prose:${args.id}`, { ...prior, response });
    return response;
  },
  async 'save-proposal'(object, tx, args) {
    const quote = args.operations.length
      ? await mutate(tx, { id: `validate:${args.id}`, operations: args.operations, dry_run: true }, object.env)
      : { quote_microdollars: 0 };
    const proposal = {
      id: args.id,
      operations: args.operations,
      quote_microdollars: quote.quote_microdollars,
      base_hash: args.base_hash,
      explanation: args.explanation,
      expires_at: Date.now() + 86400000
    };
    await tx.put(`proposal:${args.id}`, proposal);
    return proposal;
  },
  async 'apply-proposal'(object, tx, args) {
    const proposal = await tx.get(`proposal:${args.id}`);
    assert(proposal, 'not_found', 'Proposal not found', 404);
    if (proposal.applied)
      return args.dry_run
        ? {
            changes: [],
            quote_microdollars: 0,
            cost_microdollars: 0,
            balance_microdollars: (await funds(tx)).balance_microdollars
          }
        : proposal.applied;
    assert(proposal.expires_at > Date.now(), 'proposal_expired', 'Proposal expired', 409);
    assert(
      (await digest(JSON.stringify(await loadConfig(tx, { publicView: true, includeRunPrices: true })))) ===
        proposal.base_hash,
      'stale_proposal',
      'Account changed; request a new proposal',
      409
    );
    assert(
      args.expected_quote === undefined || args.expected_quote === proposal.quote_microdollars,
      'quote_changed',
      'Quote does not match proposal',
      409
    );
    const response = proposal.operations.length
      ? await mutate(
          tx,
          {
            account: args.account,
            key_id: args.key_id,
            via: args.via,
            id: `apply:${args.id}`,
            operations: proposal.operations,
            dry_run: args.dry_run
          },
          object.env
        )
      : {
          changes: [],
          quote_microdollars: 0,
          cost_microdollars: 0,
          balance_microdollars: (await funds(tx)).balance_microdollars
        };
    // Retain only the receipt after application; executable proposals expire,
    // but replay must never apply their operations over later account edits.
    if (!args.dry_run) await tx.put(`proposal:${args.id}`, { applied: response });
    return response;
  }
});
