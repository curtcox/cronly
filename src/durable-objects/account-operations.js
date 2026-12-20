import { digest } from '../utils/crypto.js';
import { parseScopes } from '../utils/scopes.js';
import { summaryCredentialIds } from '../services/summary-credentials.js';
import { consentOp, queueRunEvent, queueAccountEvent, checkLowBalance, rearmLowBalance } from './site-event-outbox.js';
import { visibleJobs } from '../services/job-patterns.js';
import { assert } from '../utils/errors.js';
import { lazyOperationMap } from '../utils/do-operation.js';
import { meterQuote, price } from '../utils/pricing.js';
import { doRpc } from '../rpc/rpc-client.js';
import { exportAccount, closeAccount } from './account-lifecycle.js';
import { accountMoney, accountMetric } from './account-money.js';
import { DBA_ACCOUNT_OPERATIONS } from './dba-account.js';
import { loadConfig, mutate, adoptJob, keyBudget, putConfig, toggleJob } from './definitions.js';
import { getHold, putHold } from './hold-storage.js';
import { JOB_CREDENTIAL_OPERATIONS } from './job-credentials.js';
import { funds, reserve, settle } from './ledger.js';
import { metered } from './metered.js';
import { PROSE_ACCESS_OPERATIONS } from './prose-access.js';
import { runActivity } from './run-activity.js';
import { prepareRun, claimRun } from './runs.js';
import { beginSecretRotation, finishSecretRotation } from './secret-rotation.js';
import { tallyAccount, LOCAL_ACCOUNT } from './tally.js';
import { topupUrl } from '../services/tally-client.js';

/** Wake the account alarm by the requested time without delaying earlier work. */
export async function alarmBy(tx, at) {
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > at) await tx.setAlarm(at);
}

const credentialOperations = () => Object.fromEntries(
  Object.entries({ ...JOB_CREDENTIAL_OPERATIONS, ...PROSE_ACCESS_OPERATIONS })
    .map(([name, handle]) => [name, (object, tx, args) => handle(tx, args, object.env)])
);

const dbaOperations = () => Object.fromEntries(Object.entries(DBA_ACCOUNT_OPERATIONS)
  .map(([name, handle]) => [name, (object, tx, args) => handle(tx, args, prior => queueAccountEvent(tx, object.env, {
    type: 'account.link_removed', id: prior.dba_account + ':' + prior.linked_at,
    dbaAccount: prior.dba_account, alarmBy, data: {}
  }))]));

/** Account operations callers can also invoke within an existing transaction. */
export const accountTransactionOperations = lazyOperationMap(() => ({
  ...dbaOperations(),
  ...credentialOperations(),
  async 'dba-summary'(object, tx, args) {
    const profile = await tx.get('profile');
    const { balance_microdollars, held_microdollars } = await funds(tx);
    const state = await accountMoney(tx); const day = new Date().toISOString().slice(0, 10);
    const daily = await accountMetric(tx, day, state); const monthly = await accountMetric(tx, day.slice(0, 7), state);
    const spent = Object.fromEntries(await Promise.all(summaryCredentialIds(args.credentials).map(async cid => [cid, Object.hasOwn(monthly?.budget_spent?.key || {}, cid) ? monthly.budget_spent.key[cid] : (await tx.get(`spent:key:${cid}:${day.slice(0, 7)}`)) || 0])));
    return { credential_spend_version: 1, credential_spend_month: day.slice(0, 7), spent_month_by_credential: spent, site: 'cronly.org', account: profile.id, handle: null, status: profile.frozen ? 'frozen' : 'active', balance_microdollars, held_microdollars,
      spent_today_microdollars: daily?.spent_microdollars || 0, spent_month_microdollars: monthly?.spent_microdollars || 0,
      caps: { daily_microdollars: null, monthly_microdollars: null }, refundable: false, ledger: 'tally',
      links: { dashboard: 'https://cronly.org/app.html', deposit: topupUrl(object.env) }, as_of: new Date().toISOString() };
  },
  async 'meter-summary'(_object, tx, args) {
    return metered(tx, 'read', {
        id: args.id, dry_run: args.dry_run, dba: args.dba,
        prepare: args.service ? undefined : () => keyBudget(tx, args.key_id)
      }, async receipt => {
        if (args.service) await tx.put(`audit:${Date.now()}:${args.id}`, { kind: 'account.read', actor: 'devicebasedauth.org joined view', created_at: Date.now() });
        return { cost_microdollars: receipt.charged };
      });
  },
  async 'account'(object, tx, _args) {
    const { holds, ...balance } = await funds(tx);
    const state = await accountMoney(tx); const day = new Date().toISOString().slice(0, 10);
    const daily = await accountMetric(tx, day, state); const monthly = await accountMetric(tx, day.slice(0, 7), state);
    return { ...await tx.get('profile'), ...balance, topup_url: topupUrl(object.env), job_runtime: Object.fromEntries([...(await tx.list({ prefix: 'runtime:' }))].map(([key, value]) => [key.slice('runtime:'.length), value])), spend_by_job: monthly?.by_job || {}, spend_today_by_job: daily?.by_job || {}, spent_today_microdollars: daily?.spent_microdollars || 0, spent_month_microdollars: monthly?.spent_microdollars || 0, holds: holds.map(({ id, amount, expires_at }) => ({ id, amount, expires_at })) };
  },
  async 'reserve'(_object, tx, args) {
    return reserve(tx, { ...args, ...await keyBudget(tx, args.key_id) });
  },
  async 'reserve-dba-decision'(_object, tx, args) {
    return metered(tx, 'dba_decision', {
        id: args.id, prepare: async () => ({ ttl_ms: 60000, ...await keyBudget(tx, args.key_id) })
      }, ({ amount }) => ({ amount }));
  },
  async 'gateway-request'(_object, tx, args) {
    const hold = await getHold(tx, args.id);
    assert(hold?.claimed && hold.expires_at > Date.now() && hold.execution?.action?.type === 'javascript', 'invalid_capability', 'Run is not active', 403);
    const count = hold.gateway_count || 0;
    assert(count < hold.execution.action.subrequests, 'subrequest_limit', 'Subrequest limit reached', 429);
    let rate = await tx.get(`rate:destination:${args.host}`); const now = Date.now();
    if (!rate || rate.reset <= now) rate = { count: 0, reset: now + 60000 };
    assert(rate.count < 60, 'destination_rate_limit', 'Destination rate exceeded', 429);
    await tx.put(`rate:destination:${args.host}`, { ...rate, count: rate.count + 1 });
    await putHold(tx, { ...hold, gateway_count: count + 1 }); return { subrequests: count + 1 };
  },
  async 'site-events-consent'(_object, tx, args) {
    return consentOp(tx, args);
  },
  async 'job-runtime'(_object, tx, args) {
    const prior = await tx.get(`runtime:${args.name}`);
    if (JSON.stringify(prior) !== JSON.stringify(args.runtime)) await tx.put(`runtime:${args.name}`, args.runtime);
    return {};
  },
  async 'metrics'(_object, tx, args) {
    return (await accountMetric(tx, args.period)) || {};
  },
  async 'resume-cost-jobs'(object, tx, _args) {
    await object.nudge(tx, 'cost_brake'); return {};
  },
  async 'maintenance'(_object, tx, _args) {
    const now = Date.now();
    for (const prefix of ['activation:', 'proposal:', 'rate:', 'dba-oidc:', 'dba-key:']) for (const [key, record] of await tx.list({ prefix })) {
      // Applications are permanent receipts, even when the original proposal
      // has expired. Compact legacy proposals without losing their response.
      if (prefix === 'proposal:' && record.applied) {
        if (record.expires_at) await tx.put(key, { applied: record.applied });
        continue;
      }
      if ((record.expires_at && record.expires_at < now) || (record.reset && record.reset < now) || (record.created_at && record.created_at < now - 31 * 86400000)) await tx.delete(key);
    }
    return {};
  },
  async 'prepare-run'(object, tx, args) {
    return prepareRun(tx, args, object.env);
  },
  async 'retry-data'(_object, tx, args) {
    const hold = await getHold(tx, args.id); return { input: hold?.execution?.input || {} };
  },
  async 'claim-run'(_object, tx, args) {
    return claimRun(tx, args.id);
  },
  async 'config'(_object, tx, args) {
    return loadConfig(tx, { publicView: args.public_view !== false, includeRunPrices: args.include_run_prices !== false });
  },
  async 'mutate'(object, tx, args) {
    return mutate(tx, args, object.env);
  },
  async 'adopt-job'(object, tx, args) {
    return adoptJob(tx, args, object.env);
  },
  async 'put-config'(object, tx, args) {
    return putConfig(tx, args, object.env);
  },
  async 'toggle-job'(object, tx, args) {
    return toggleJob(tx, args, object.env);
  },
  async 'begin-secret-rotation'(object, tx, args) {
    return beginSecretRotation(tx, args, object.env);
  },
  async 'finish-secret-rotation'(object, tx, args) {
    return finishSecretRotation(tx, args, object.env);
  },
  async 'begin-prose'(_object, tx, args) {
    const prior = await tx.get(`prose:${args.id}`);
    if (prior) { assert(prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409); return { duplicate: true, response: prior.response }; }
    // Read the frozen account view before holding credit. A failed read
    // cannot leave an unstarted provider request to expire at its maximum.
    const config = args.mode === 'ask' || args.mode === 'change' ? await loadConfig(tx, { publicView: true, includeRunPrices: true }) : undefined;
    const base_hash = args.mode === 'change' ? await digest(JSON.stringify(config)) : undefined;
    return metered(tx, 'prose', {
      id: args.id, prepare: async () => ({ ttl_ms: 240000, ...await keyBudget(tx, args.key_id) })
    }, async ({ amount }) => {
      await tx.put(`prose:${args.id}`, { request_hash: args.request_hash });
      return { config, base_hash, amount };
    });
  },
  async 'finish-prose'(_object, tx, args) {
    const prior = await tx.get(`prose:${args.id}`);
    assert(prior, 'not_found', 'Prose request not found', 404);
    if (prior.response) return prior.response;
    const receipt = await settle(tx, args.id, args.actual);
    const response = { ...args.response, cost_microdollars: receipt.charged };
    await tx.put(`prose:${args.id}`, { ...prior, response }); return response;
  },
  async 'save-proposal'(object, tx, args) {
    const quote = args.operations.length ? await mutate(tx, { id: `validate:${args.id}`, operations: args.operations, dry_run: true }, object.env) : { quote_microdollars: 0 };
    const proposal = { id: args.id, operations: args.operations, quote_microdollars: quote.quote_microdollars, base_hash: args.base_hash, explanation: args.explanation, expires_at: Date.now() + 86400000 };
    await tx.put(`proposal:${args.id}`, proposal); return proposal;
  },
  async 'apply-proposal'(object, tx, args) {
    const proposal = await tx.get(`proposal:${args.id}`); assert(proposal, 'not_found', 'Proposal not found', 404);
    if (proposal.applied) return args.dry_run ? { changes: [], quote_microdollars: 0, cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars } : proposal.applied;
    assert(proposal.expires_at > Date.now(), 'proposal_expired', 'Proposal expired', 409);
    assert(await digest(JSON.stringify(await loadConfig(tx, { publicView: true, includeRunPrices: true }))) === proposal.base_hash, 'stale_proposal', 'Account changed; request a new proposal', 409);
    assert(args.expected_quote === undefined || args.expected_quote === proposal.quote_microdollars, 'quote_changed', 'Quote does not match proposal', 409);
    const response = proposal.operations.length ? await mutate(tx, { account: args.account, key_id: args.key_id, via: args.via, id: `apply:${args.id}`, operations: proposal.operations, dry_run: args.dry_run }, object.env) : { changes: [], quote_microdollars: 0, cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars };
    // Retain only the receipt after application; executable proposals expire,
    // but replay must never apply their operations over later account edits.
    if (!args.dry_run) await tx.put(`proposal:${args.id}`, { applied: response }); return response;
  },
  async 'bill-change'(object, tx, args) {
    assert(args.operation === undefined || args.operation === 'one_shot', 'invalid_operation', 'Unknown change operation');
    const op = args.operation || 'change';
    if (args.dry_run) return meterQuote(op);
    const prior = await tx.get(`receipt:${args.id}`);
    if (prior) {
      assert(!prior.request_hash || prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409);
      return prior.change_response || { cost_microdollars: prior.charged };
    }
    // Bind the intended trigger settings before the cross-object reply.
    // JobDO can then recover a failed write, but cannot apply different
    // settings using the already-paid identity. Reuse the billing receipt.
    const receipt = await metered(tx, op, {
      id: args.id, dba: op === 'one_shot' ? args.dba : undefined,
      prepare: async amount => ({
        request_hash: args.request_hash,
        change_response: { cost_microdollars: amount, balance_microdollars: (await funds(tx)).balance_microdollars - amount },
        ...await keyBudget(tx, args.key_id)
      })
    });
    if (!receipt.duplicate) { await tx.put(`audit:${Date.now()}:${args.id}`, { id: args.id, kind: 'trigger', created_at: Date.now() }); }
    return receipt.change_response || { cost_microdollars: receipt.charged };
  },
  async 'activity'(_object, tx, _args) {
    const counts = Object.create(null); const state = await accountMoney(tx);
    for (let offset = 0; offset < 7; offset++) { const period = new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10); const metric = await accountMetric(tx, period, state); for (const [name, count] of Object.entries(metric?.run_count_by_job || {})) counts[name] = (counts[name] || 0) + count; }
    return { counts };
  },
  async 'read-plan'(_object, tx, _args) {
    return { names: (await runActivity(tx)).map(([name]) => name) };
  },
  async 'run-route'(_object, tx, args) {
    const hold = await getHold(tx, args.id) || await tx.get(`receipt:${args.id}`); if (hold?.job) return { job: hold.job }; const profile = await tx.get('profile'); const prefix = `${profile.id}:`; assert(args.id.startsWith(prefix), 'not_found', 'Run not found', 404); const parts = args.id.slice(prefix.length).split(':'); const name = parts[0] === '_test' ? parts.slice(0, 2).join(':') : parts[0]; assert(await tx.get(`job-index:${name}`), 'not_found', 'Run not found', 404); return { job: name };
  },
  async 'meter-read'(_object, tx, args) {
    // Unfiltered runs read only the jobs a `?prefix=` and a resource-scoped grant let the caller see.
    const names = args.resource === 'runs' ? (args.job ? [args.job] : visibleJobs((await runActivity(tx)).map(([name]) => name), { prefix: args.prefix, patterns: args.patterns })) : [];
    return metered(tx, 'read', {
      id: args.id, dry_run: args.dry_run, action: { job_count: names.length }, dba: args.dba,
      prepare: async () => ({ read_job_count: names.length, ...await keyBudget(tx, args.key_id) })
    }, receipt => ({ cost_microdollars: receipt.charged, names }));
  },
  async 'rate-limit'(_object, tx, args) {
    const key = `rate:${args.id}`; const now = Date.now();
    let record = await tx.get(key);
    if (!record || record.reset <= now) record = { count: 0, reset: now + 60000 };
    assert(record.count < (args.limit || 120), 'rate_limited', 'Rate limit exceeded', 429);
    record.count++; await tx.put(key, record); return {};
  },
  async 'create-key'(_object, tx, args) {
    const prior = await tx.get(`key:${args.id}`);
    if (prior && !args.dry_run) {
      assert(prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409);
      // Keep the original response independent of later revocation. Legacy
      // records recover their original charge from the permanent receipt.
      const { hash: _hash, request_hash: _requestHash, revoked: _revoked, ...metadata } = prior;
      return prior.creation_response || { ...metadata, cost_microdollars: (await tx.get(`receipt:key:${args.id}`))?.charged ?? price('change') };
    }
    const scopes = parseScopes(args.scopes); assert(scopes?.length, 'invalid_scopes', 'Expected known scopes');
    assert(args.daily_spend_microdollars === null || (Number.isSafeInteger(args.daily_spend_microdollars) && args.daily_spend_microdollars >= 0), 'invalid_budget', 'Invalid daily spend cap');
    assert(args.expires_at > Date.now() && args.expires_at <= Date.now() + 366 * 86400000, 'invalid_expiry', 'Expiry must be within a year');
    assert(prior || (await tx.list({ prefix: 'key:' })).size < 100, 'key_limit', 'Maximum 100 API keys');
    return metered(tx, 'change', { id: `key:${args.id}`, dry_run: args.dry_run }, async receipt => {
      const record = { id: args.id, name: args.name, hash: args.hash, scopes, daily_spend_microdollars: args.daily_spend_microdollars, expires_at: args.expires_at, request_hash: args.request_hash };
      const { hash: _hash, request_hash: _requestHash, ...metadata } = record;
      const response = { ...metadata, cost_microdollars: receipt.charged, balance_microdollars: (await funds(tx)).balance_microdollars };
      await tx.put(`key:${args.id}`, { ...record, creation_response: response });
      await tx.put(`audit:${Date.now()}:${args.id}`, { kind: 'create_key', id: args.id, created_at: Date.now() });
      return response;
    });
  },
  async 'leaked-key'(object, tx, args) {
    const key = await tx.get(`key:${args.id}`);
    if (!key || key.hash !== args.hash) return { label: 'false_positive', revoked: false };
    if (key.revoked) return { label: 'true_positive', revoked: false };
    const url = typeof args.url === 'string' && args.url.startsWith('https://github.com/') ? args.url.slice(0, 300) : undefined;
    await tx.put(`key:${args.id}`, { ...key, revoked: true, revoked_reason: 'leaked', ...(url ? { leaked_url: url } : {}) });
    await tx.put(`audit:${Date.now()}:leaked:${args.id}`, { kind: 'leaked_key', id: args.id, ...(url ? { url } : {}), created_at: Date.now() });
    await queueAccountEvent(tx, object.env, { type: 'credential.revoked', id: `leaked:${args.id}`, alarmBy, data: { key_id: args.id, reason: 'leaked', ...(url ? { url } : {}) } });
    return { label: 'true_positive', revoked: true };
  },
  async 'revoke-key'(_object, tx, args) {
    const receiptKey = `key-revoke:${args.request_id || args.id}`;
    const prior = !args.dry_run && await tx.get(receiptKey);
    if (prior) { assert(prior.id === args.id, 'idempotency_conflict', 'Idempotency key reused', 409); return prior.response; }
    const key = await tx.get(`key:${args.id}`); assert(key, 'not_found', 'Key not found', 404);
    if (args.dry_run) return meterQuote('change', { units: key.revoked ? 0 : 1 });
    let charged = 0;
    if (!key.revoked) {
      const receipt = await metered(tx, 'change', { id: `revoke:${args.id}` });
      charged = receipt.charged;
      await tx.put(`key:${args.id}`, { ...key, revoked: true });
      await tx.put(`audit:${Date.now()}:revoke:${args.id}`, { kind: 'revoke_key', id: args.id, created_at: Date.now() });
    }
    const response = { cost_microdollars: charged, balance_microdollars: (await funds(tx)).balance_microdollars };
    await tx.put(receiptKey, { id: args.id, response });
    return response;
  },
  async 'settle'(object, tx, args) {
    // Completion visibility shares billing's commit, so JobDO can finalize
    // without a second request or a publication outbox write. Publish first
    // so a failed runtime row does not replay all the ledger/rollover writes.
    let live = null;
    if (args.runtime) {
      live = await getHold(tx, args.id);
      const hold = live || await tx.get(`receipt:${args.id}`);
      assert(hold, 'unknown_hold', 'Reservation not found', 404);
      assert(hold.kind === 'run' && hold.job, 'invalid_runtime', 'Runtime requires a job run');
      await object.dispatch(tx, { op: 'job-runtime', name: hold.job, runtime: args.runtime });
    }
    const settled = await settle(tx, args.id, args.actual);
    // Site events (DBA B11 J7) ride the settlement's commit; a replay finds no live hold.
    if (live?.kind === 'run') await queueRunEvent(tx, object.env, { hold: live, outcome: args.runtime.last_outcome, alarmBy });
    if (live) await checkLowBalance(tx, object.env, { id: `low:${args.id}`, alarmBy });
    return settled;
  },
  async 'list'(_object, tx, args) {
    const entries = [...await tx.list({ prefix: args.prefix, ...(args.cursor ? args.reverse ? { end: args.cursor } : { startAfter: args.cursor } : {}), limit: Math.min(args.limit || 1000, 1000), reverse: args.reverse || false })];
    return { items: entries.map(([, value]) => value), next_cursor: entries.length === Math.min(args.limit || 1000, 1000) ? entries.at(-1)[0] : null };
  },
  async 'costs'(_object, tx, args) {
    const prefix = 'spent:account:self:'; const from = args.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10); const to = args.to || new Date().toISOString().slice(0, 10);
    assert(/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to)) && Date.parse(to) >= Date.parse(from) && Date.parse(to) - Date.parse(from) <= 366 * 86400000, 'invalid_window', 'Costs use UTC dates YYYY-MM-DD, at most 366 days');
    const current = (await accountMoney(tx)).summaries.day;
    const rows = [...(await tx.list({ prefix, start: `${prefix}${from}`, end: `${prefix}${to}~`, limit: 1000 })).values()].filter(metric => metric.period?.length === 10 && metric.period !== current?.period);
    if (current && current.period >= from && current.period <= to) rows.push(current);
    return { items: rows.sort((a, b) => a.period.localeCompare(b.period)), from, to };
  },
  async 'get'(_object, tx, args) {
    return (await tx.get(args.key)) || null;
  },
  async 'export-account'(_object, tx, _args) {
    return exportAccount(tx);
  },
  async 'close-account'(_object, tx, args) {
    return closeAccount(tx, args);
  },
  async 'authenticate-key'(_object, tx, args) {
    const key = await tx.get(`key:${args.id}`);
    assert(key && !key.revoked && key.hash === args.hash && key.expires_at > Date.now(), 'invalid_auth', 'Invalid API key', 401);
    return { scopes: key.scopes };
  }
}));

/** All AccountDO RPCs. Cross-object and tally calls take place outside the transaction. */
export const accountOperations = lazyOperationMap(() => ({
  ...Object.fromEntries(Object.keys(accountTransactionOperations())
    .map(name => [name, (object, args) => object.funded(tx => object.dispatch(tx, args))])),
  async init(object, args) {
    const result = await object.funded(async tx => {
      if (!await tx.get('profile')) {
        await tx.put('profile', { id: args.account, created_at: Date.now() });
        // Local development uses the cronly id as the payer in local tally.
        if (object.env.ENVIRONMENT === 'local') await tx.put(LOCAL_ACCOUNT, args.account);
        await tx.put('balance', 0);
      }
      const profile = await tx.get('profile');
      return { ...profile, needs_registration: !profile.platform_registered };
    });
    if (result.needs_registration && object.env.SAFETY) {
      await doRpc(object.env, 'SAFETY', 'global', 'register', { account: args.account });
      await object.storage.transaction(async tx => {
        const profile = await tx.get('profile');
        await tx.put('profile', { ...profile, platform_registered: true });
      });
    }
    return result;
  },
  async 'sync-jobs'(object) {
    await object.syncJobs();
    return {};
  },
  async 'tally-refresh'(object) {
    // Refresh the allowance from tally outside the transaction.
    const account = await object.storage.transaction(tx => tallyAccount(tx));
    const refreshed = account ? await object.meter().refresh(account) : null;
    await object.storage.transaction(async tx => {
      await rearmLowBalance(tx);
      // New money wakes jobs paused for funds instead of waiting for the hourly recheck.
      if (refreshed?.ok && refreshed.allowance_microdollars > 0 && await tx.get('tally:refused')) {
        await tx.delete('tally:refused');
        await object.nudge(tx);
      }
    });
    return { balance_microdollars: (await object.storage.transaction(tx => funds(tx))).balance_microdollars };
  }
}));
