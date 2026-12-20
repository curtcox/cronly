import { jobCredentialOp } from './job-credentials.js';
import { proseAccessOp } from './prose-access.js';
import { runDueJobTask, flushJobTask, nextRetirementWatchdog, runRetirementWatchdog } from './job-schedule.js';
import { pruneJobCredentials } from './job-retention.js';
import { summaryCredentialIds } from '../services/summary-credentials.js';
import { errorResponse, assert } from '../utils/errors.js';
import { digest } from '../auth/crypto.js';
import { prepareRun, claimRun } from './runs.js';
import { loadConfig, mutate, adoptJob, keyBudget, putConfig, toggleJob } from './definitions.js';
import { rpc } from '../utils/rpc.js';
import { price } from '../utils/pricing.js';
import { dbaVerifications } from '../utils/cost-policy.js';
import { parseScopes } from '../auth/scopes.js';
import { funds, reserve, settle, charge } from './ledger.js';
import { tallyMeter, tallyAccount, refusalError, topupUrl, LOCAL_ACCOUNT } from './tally.js';
import { beginSecretRotation, finishSecretRotation } from './secret-rotation.js';
import { accountMoney, accountMetric } from './account-money.js';
import { getHold, listHolds, putHold } from './hold-storage.js';
import { runActivity } from './run-activity.js';
import { visibleJobs } from '../auth/job-patterns.js';
import { dbaAccountOp } from './dba-account.js';
import { closeAccount, exportAccount } from './account-lifecycle.js';
import { consentOp, queueRunEvent, flushSiteEvent, queueAccountEvent, checkLowBalance, rearmLowBalance } from '../services/site-event-producer.js';

// Wake the alarm by `at` at the latest (site-event outbox flushes).
const alarmBy = async (tx, at) => { const alarm = await tx.getAlarm(); if (alarm === null || alarm > at) await tx.setAlarm(at); };

/** Account definitions and money share one transactional, SQLite-backed object. */
export class AccountDO {
  constructor(ctx, env) { this.ctx = ctx; this.storage = ctx.storage; this.env = env; }
  async fetch(request) {
    try {
      const args = await request.json();
      if (args.op === 'sync-jobs') { await this.syncJobs(); return Response.json({}); }
      // Re-read the allowance from tally (local dev funding; outside any transaction).
      if (args.op === 'tally-refresh') {
        const account = await this.storage.transaction(tx => tallyAccount(tx));
        const refreshed = account ? await this.meter().refresh(account) : null;
        await this.storage.transaction(async tx => {
          await rearmLowBalance(tx);
          // New money wakes jobs paused for funds now, rather than at their hourly recheck.
          if (refreshed?.ok && refreshed.allowance_microdollars > 0 && await tx.get('tally:refused')) { await tx.delete('tally:refused'); await this.nudge(tx); }
        });
        return Response.json({ balance_microdollars: (await this.storage.transaction(tx => funds(tx))).balance_microdollars });
      }
      const result = await this.funded(tx => this.dispatch(tx, args));
      if (args.op === 'init' && result.needs_registration && this.env.SAFETY) {
        await rpc(this.env.SAFETY, 'global', 'register', { account: args.account });
        await this.storage.transaction(async tx => { const profile = await tx.get('profile'); await tx.put('profile', { ...profile, platform_registered: true }); });
      }
      return Response.json(result ?? {});
    } catch (error) { return errorResponse(error); }
  }
  async dispatch(tx, args) {
    if (typeof args.op === 'string' && args.op.startsWith('job-dba-')) return jobCredentialOp(tx, args, this.env);
    if (typeof args.op === 'string' && args.op.startsWith('prose-access-')) return proseAccessOp(tx, args, this.env);
    switch (args.op) {
      case 'init': {
        if (!await tx.get('profile')) {
          await tx.put('profile', { id: args.account, created_at: Date.now() });
          // Local development has no devicebasedauth.org link, so the cronly id pays in local tally.
          if (this.env.ENVIRONMENT === 'local') await tx.put(LOCAL_ACCOUNT, args.account);
          await tx.put('balance', 0);
        }
        const profile = await tx.get('profile'); return { ...profile, needs_registration: !profile.platform_registered };
      }
      case 'dba-summary': {
        const profile = await tx.get('profile');
        const { balance_microdollars, held_microdollars } = await funds(tx);
        const state = await accountMoney(tx); const day = new Date().toISOString().slice(0, 10);
        const daily = await accountMetric(tx, day, state); const monthly = await accountMetric(tx, day.slice(0, 7), state);
        const spent = Object.fromEntries(await Promise.all(summaryCredentialIds(args.credentials).map(async cid => [cid, Object.hasOwn(monthly?.budget_spent?.key || {}, cid) ? monthly.budget_spent.key[cid] : (await tx.get(`spent:key:${cid}:${day.slice(0, 7)}`)) || 0])));
        return { credential_spend_version: 1, credential_spend_month: day.slice(0, 7), spent_month_by_credential: spent, site: 'cronly.org', account: profile.id, handle: null, status: profile.frozen ? 'frozen' : 'active', balance_microdollars, held_microdollars,
          spent_today_microdollars: daily?.spent_microdollars || 0, spent_month_microdollars: monthly?.spent_microdollars || 0,
          caps: { daily_microdollars: null, monthly_microdollars: null }, refundable: false, ledger: 'tally',
          links: { dashboard: 'https://cronly.org/app.html', deposit: topupUrl(this.env) }, as_of: new Date().toISOString() };
      }
      case 'meter-summary': {
        if (args.dry_run) return { quote_microdollars: price('read', {}, { dba: args.dba }), cost_microdollars: 0 };
        const receipt = await charge(tx, { id: args.id, amount: price('read', {}, { dba: args.dba }), kind: 'read',
          ...(args.dba ? { dba: args.dba } : {}), ...(args.service ? {} : await keyBudget(tx, args.key_id)) });
        if (args.service) await tx.put(`audit:${Date.now()}:${args.id}`, { kind: 'account.read', actor: 'devicebasedauth.org joined view', created_at: Date.now() });
        return { cost_microdollars: receipt.charged };
      }
      case 'account': {
        const { holds, ...balance } = await funds(tx);
        const state = await accountMoney(tx); const day = new Date().toISOString().slice(0, 10);
        const daily = await accountMetric(tx, day, state); const monthly = await accountMetric(tx, day.slice(0, 7), state);
        return { ...await tx.get('profile'), ...balance, topup_url: topupUrl(this.env), job_runtime: Object.fromEntries([...(await tx.list({ prefix: 'runtime:' }))].map(([key, value]) => [key.slice('runtime:'.length), value])), spend_by_job: monthly?.by_job || {}, spend_today_by_job: daily?.by_job || {}, spent_today_microdollars: daily?.spent_microdollars || 0, spent_month_microdollars: monthly?.spent_microdollars || 0, holds: holds.map(({ id, amount, expires_at }) => ({ id, amount, expires_at })) };
      }
      case 'reserve': return reserve(tx, { ...args, ...await keyBudget(tx, args.key_id) });
      case 'gateway-request': {
        const hold = await getHold(tx, args.id);
        assert(hold?.claimed && hold.expires_at > Date.now() && hold.execution?.action?.type === 'javascript', 'invalid_capability', 'Run is not active', 403);
        const count = hold.gateway_count || 0;
        assert(count < hold.execution.action.subrequests, 'subrequest_limit', 'Subrequest limit reached', 429);
        let rate = await tx.get(`rate:destination:${args.host}`); const now = Date.now();
        if (!rate || rate.reset <= now) rate = { count: 0, reset: now + 60000 };
        assert(rate.count < 60, 'destination_rate_limit', 'Destination rate exceeded', 429);
        await tx.put(`rate:destination:${args.host}`, { ...rate, count: rate.count + 1 });
        await putHold(tx, { ...hold, gateway_count: count + 1 }); return { subrequests: count + 1 };
      }
      case 'site-events-consent': return consentOp(tx, args);
      case 'job-runtime': {
        const prior = await tx.get(`runtime:${args.name}`);
        if (JSON.stringify(prior) !== JSON.stringify(args.runtime)) await tx.put(`runtime:${args.name}`, args.runtime);
        return {};
      }
      case 'metrics': return (await accountMetric(tx, args.period)) || {};
      case 'resume-cost-jobs': {
        await this.nudge(tx, 'cost_brake'); return {};
      }
      case 'maintenance': {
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
      }
      case 'prepare-run': return prepareRun(tx, args, this.env);
      case 'retry-data': { const hold = await getHold(tx, args.id); return { input: hold?.execution?.input || {} }; }
      case 'claim-run': return claimRun(tx, args.id);
      case 'config': return loadConfig(tx, { publicView: args.public_view !== false, includeRunPrices: args.include_run_prices !== false });
      case 'mutate': return mutate(tx, args, this.env);
      case 'adopt-job': return adoptJob(tx, args, this.env);
      case 'put-config': return putConfig(tx, args, this.env);
      case 'toggle-job': return toggleJob(tx, args, this.env);
      case 'begin-secret-rotation': return beginSecretRotation(tx, args, this.env);
      case 'finish-secret-rotation': return finishSecretRotation(tx, args, this.env);
      case 'begin-prose': {
        const prior = await tx.get(`prose:${args.id}`);
        if (prior) { assert(prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409); return { duplicate: true, response: prior.response }; }
        // Read the frozen account view before holding credit. A failed read
        // cannot leave an unstarted provider request to expire at its maximum.
        const config = args.mode === 'ask' || args.mode === 'change' ? await loadConfig(tx, { publicView: true, includeRunPrices: true }) : undefined;
        const base_hash = args.mode === 'change' ? await digest(JSON.stringify(config)) : undefined;
        await reserve(tx, { id: args.id, amount: args.amount, kind: 'prose', ttl_ms: 240000, ...await keyBudget(tx, args.key_id) });
        await tx.put(`prose:${args.id}`, { request_hash: args.request_hash }); return { config, base_hash };
      }
      case 'finish-prose': {
        const prior = await tx.get(`prose:${args.id}`);
        assert(prior, 'not_found', 'Prose request not found', 404);
        if (prior.response) return prior.response;
        const receipt = await settle(tx, args.id, args.actual);
        const response = { ...args.response, cost_microdollars: receipt.charged };
        await tx.put(`prose:${args.id}`, { ...prior, response }); return response;
      }
      case 'save-proposal': {
        const quote = args.operations.length ? await mutate(tx, { id: `validate:${args.id}`, operations: args.operations, dry_run: true }, this.env) : { quote_microdollars: 0 };
        const proposal = { id: args.id, operations: args.operations, quote_microdollars: quote.quote_microdollars, base_hash: args.base_hash, explanation: args.explanation, expires_at: Date.now() + 86400000 };
        await tx.put(`proposal:${args.id}`, proposal); return proposal;
      }
      case 'apply-proposal': {
        const proposal = await tx.get(`proposal:${args.id}`); assert(proposal, 'not_found', 'Proposal not found', 404);
        if (proposal.applied) return args.dry_run ? { changes: [], quote_microdollars: 0, cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars } : proposal.applied;
        assert(proposal.expires_at > Date.now(), 'proposal_expired', 'Proposal expired', 409);
        assert(await digest(JSON.stringify(await loadConfig(tx, { publicView: true, includeRunPrices: true }))) === proposal.base_hash, 'stale_proposal', 'Account changed; request a new proposal', 409);
        assert(args.expected_quote === undefined || args.expected_quote === proposal.quote_microdollars, 'quote_changed', 'Quote does not match proposal', 409);
        const response = proposal.operations.length ? await mutate(tx, { account: args.account, key_id: args.key_id, via: args.via, id: `apply:${args.id}`, operations: proposal.operations, dry_run: args.dry_run }, this.env) : { changes: [], quote_microdollars: 0, cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars };
        // Retain only the receipt after application; executable proposals expire,
        // but replay must never apply their operations over later account edits.
        if (!args.dry_run) await tx.put(`proposal:${args.id}`, { applied: response }); return response;
      }
      case 'bill-change': {
        assert(args.operation === undefined || args.operation === 'one_shot', 'invalid_operation', 'Unknown change operation');
        const amount = price(args.operation || 'change'); if (args.dry_run) return { quote_microdollars: amount, cost_microdollars: 0 };
        const prior = await tx.get(`receipt:${args.id}`);
        if (prior) {
          assert(!prior.request_hash || prior.request_hash === args.request_hash, 'idempotency_conflict', 'Idempotency key reused', 409);
          return prior.change_response || { cost_microdollars: prior.charged };
        }
        // Bind the intended trigger settings before the cross-object reply.
        // JobDO can then recover a failed write, but cannot apply different
        // settings using the already-paid identity. Reuse the billing receipt.
        const response = { cost_microdollars: amount, balance_microdollars: (await funds(tx)).balance_microdollars - amount };
        const receipt = await charge(tx, { id: args.id, amount, kind: args.operation || 'change', ...(args.operation === 'one_shot' ? { dba: args.dba } : {}), request_hash: args.request_hash, change_response: response, ...await keyBudget(tx, args.key_id) });
        if (!receipt.duplicate) { await tx.put(`audit:${Date.now()}:${args.id}`, { id: args.id, kind: 'trigger', created_at: Date.now() }); }
        return receipt.change_response || { cost_microdollars: receipt.charged };
      }
      case 'activity': {
        const counts = Object.create(null); const state = await accountMoney(tx);
        for (let offset = 0; offset < 7; offset++) { const period = new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10); const metric = await accountMetric(tx, period, state); for (const [name, count] of Object.entries(metric?.run_count_by_job || {})) counts[name] = (counts[name] || 0) + count; }
        return { counts };
      }
      case 'read-plan': return { names: (await runActivity(tx)).map(([name]) => name) };
      case 'run-route': { const hold = await getHold(tx, args.id) || await tx.get(`receipt:${args.id}`); if (hold?.job) return { job: hold.job }; const profile = await tx.get('profile'); const prefix = `${profile.id}:`; assert(args.id.startsWith(prefix), 'not_found', 'Run not found', 404); const parts = args.id.slice(prefix.length).split(':'); const name = parts[0] === '_test' ? parts.slice(0, 2).join(':') : parts[0]; assert(await tx.get(`job-index:${name}`), 'not_found', 'Run not found', 404); return { job: name }; }
      case 'meter-read': {
        // Unfiltered runs read only the jobs a `?prefix=` and a resource-scoped grant let the caller see.
        const names = args.resource === 'runs' ? (args.job ? [args.job] : visibleJobs((await runActivity(tx)).map(([name]) => name), { prefix: args.prefix, patterns: args.patterns })) : [];
        if (args.dry_run) return { quote_microdollars: price('read', { job_count: names.length }, { dba: args.dba }), cost_microdollars: 0 };
        const receipt = await charge(tx, { id: args.id, amount: price('read', { job_count: names.length }, { dba: args.dba }), read_job_count: names.length, kind: 'read', ...(dbaVerifications(args.dba) ? { dba: args.dba } : {}), ...await keyBudget(tx, args.key_id) });
        return { cost_microdollars: receipt.charged, names };
      }
      case 'rate-limit': {
        const key = `rate:${args.id}`; const now = Date.now();
        let record = await tx.get(key);
        if (!record || record.reset <= now) record = { count: 0, reset: now + 60000 };
        assert(record.count < (args.limit || 120), 'rate_limited', 'Rate limit exceeded', 429);
        record.count++; await tx.put(key, record); return {};
      }
      case 'create-key': {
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
        const amount = price('change');
        assert(prior || (await tx.list({ prefix: 'key:' })).size < 100, 'key_limit', 'Maximum 100 API keys');
        if (args.dry_run) return { quote_microdollars: amount, cost_microdollars: 0 };
        await charge(tx, { id: `key:${args.id}`, amount, kind: 'change' });
        const record = { id: args.id, name: args.name, hash: args.hash, scopes, daily_spend_microdollars: args.daily_spend_microdollars, expires_at: args.expires_at, request_hash: args.request_hash };
        const { hash: _hash, request_hash: _requestHash, ...metadata } = record;
        const response = { ...metadata, cost_microdollars: amount, balance_microdollars: (await funds(tx)).balance_microdollars };
        await tx.put(`key:${args.id}`, { ...record, creation_response: response });
        await tx.put(`audit:${Date.now()}:${args.id}`, { kind: 'create_key', id: args.id, created_at: Date.now() });
        return response;
      }
      // An API key GitHub's secret scanning found in public (DBA GH8, src/api/dba-leaked-keys.js):
      // revoked without the change price, audited, and a consented credential.revoked event.
      case 'leaked-key': {
        const key = await tx.get(`key:${args.id}`);
        if (!key || key.hash !== args.hash) return { label: 'false_positive', revoked: false };
        if (key.revoked) return { label: 'true_positive', revoked: false };
        const url = typeof args.url === 'string' && args.url.startsWith('https://github.com/') ? args.url.slice(0, 300) : undefined;
        await tx.put(`key:${args.id}`, { ...key, revoked: true, revoked_reason: 'leaked', ...(url ? { leaked_url: url } : {}) });
        await tx.put(`audit:${Date.now()}:leaked:${args.id}`, { kind: 'leaked_key', id: args.id, ...(url ? { url } : {}), created_at: Date.now() });
        await queueAccountEvent(tx, this.env, { type: 'credential.revoked', id: `leaked:${args.id}`, alarmBy, data: { key_id: args.id, reason: 'leaked', ...(url ? { url } : {}) } });
        return { label: 'true_positive', revoked: true };
      }
      case 'revoke-key': {
        const receiptKey = `key-revoke:${args.request_id || args.id}`;
        const prior = !args.dry_run && await tx.get(receiptKey);
        if (prior) { assert(prior.id === args.id, 'idempotency_conflict', 'Idempotency key reused', 409); return prior.response; }
        const key = await tx.get(`key:${args.id}`); assert(key, 'not_found', 'Key not found', 404);
        const amount = key.revoked ? 0 : price('change'); if (args.dry_run) return { quote_microdollars: amount, cost_microdollars: 0 };
        let charged = 0;
        if (!key.revoked) {
          const receipt = await charge(tx, { id: `revoke:${args.id}`, amount, kind: 'change' });
          charged = receipt.charged;
          await tx.put(`key:${args.id}`, { ...key, revoked: true });
          await tx.put(`audit:${Date.now()}:revoke:${args.id}`, { kind: 'revoke_key', id: args.id, created_at: Date.now() });
        }
        const response = { cost_microdollars: charged, balance_microdollars: (await funds(tx)).balance_microdollars };
        await tx.put(receiptKey, { id: args.id, response });
        return response;
      }
      case 'settle': {
        // Completion visibility shares billing's commit, so JobDO can finalize
        // without a second request or a publication outbox write. Publish first
        // so a failed runtime row does not replay all the ledger/rollover writes.
        let live = null;
        if (args.runtime) {
          live = await getHold(tx, args.id);
          const hold = live || await tx.get(`receipt:${args.id}`);
          assert(hold, 'unknown_hold', 'Reservation not found', 404);
          assert(hold.kind === 'run' && hold.job, 'invalid_runtime', 'Runtime requires a job run');
          await this.dispatch(tx, { op: 'job-runtime', name: hold.job, runtime: args.runtime });
        }
        const settled = await settle(tx, args.id, args.actual);
        // Site events (DBA B11 J7) ride the settlement's commit; a replay finds no live hold.
        if (live?.kind === 'run') await queueRunEvent(tx, this.env, { hold: live, outcome: args.runtime.last_outcome, alarmBy });
        if (live) await checkLowBalance(tx, this.env, { id: `low:${args.id}`, alarmBy });
        return settled;
      }
      case 'list': {
        const entries = [...await tx.list({ prefix: args.prefix, ...(args.cursor ? args.reverse ? { end: args.cursor } : { startAfter: args.cursor } : {}), limit: Math.min(args.limit || 1000, 1000), reverse: args.reverse || false })];
        return { items: entries.map(([, value]) => value), next_cursor: entries.length === Math.min(args.limit || 1000, 1000) ? entries.at(-1)[0] : null };
      }
      case 'costs': {
        const prefix = 'spent:account:self:'; const from = args.from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10); const to = args.to || new Date().toISOString().slice(0, 10);
        assert(/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to)) && Date.parse(to) >= Date.parse(from) && Date.parse(to) - Date.parse(from) <= 366 * 86400000, 'invalid_window', 'Costs use UTC dates YYYY-MM-DD, at most 366 days');
        const current = (await accountMoney(tx)).summaries.day;
        const rows = [...(await tx.list({ prefix, start: `${prefix}${from}`, end: `${prefix}${to}~`, limit: 1000 })).values()].filter(metric => metric.period?.length === 10 && metric.period !== current?.period);
        if (current && current.period >= from && current.period <= to) rows.push(current);
        return { items: rows.sort((a, b) => a.period.localeCompare(b.period)), from, to };
      }
      case 'get': return (await tx.get(args.key)) || null;
      case 'export-account': return exportAccount(tx);
      case 'close-account': return closeAccount(tx, args);
      case 'authenticate-key': {
        const key = await tx.get(`key:${args.id}`);
        assert(key && !key.revoked && key.hash === args.hash && key.expires_at > Date.now(), 'invalid_auth', 'Invalid API key', 401);
        return { scopes: key.scopes };
      }
      case 'dba-unlink': case 'dba-link-set': {
        // The account this site stops speaking for hears it once, if it consented (DBA B11 J7).
        const prior = await tx.get('dba-link');
        if (prior && (args.op === 'dba-unlink' || prior.dba_account !== args.dba_account)) await queueAccountEvent(tx, this.env, { type: 'account.link_removed', id: `${prior.dba_account}:${prior.linked_at}`, dbaAccount: prior.dba_account, alarmBy, data: {} });
        return dbaAccountOp(tx, args);
      }
      case 'dba-link-begin': case 'dba-link-finish-quote': case 'dba-link-take': case 'dba-link-status': case 'dba-authenticate': case 'dba-key-status': case 'dba-key-revoked': return dbaAccountOp(tx, args);
      default: assert(false, 'unknown_operation', 'Unknown internal operation', 404);
    }
  }
  /** tally's meter for this object (settlement and lease renewal); created once. */
  meter() { return (this.tallyMeter ||= tallyMeter(this.env, this.storage)); }
  /**
   * Runs `work` in a storage transaction. A charge the local lease cannot cover rolls the
   * transaction back with `error.lease`; the lease is then renewed from tally (outside any
   * transaction: it is a network call) and the work runs again. Refusals become 402 or 503.
   */
  async funded(work) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.storage.transaction(work); } catch (error) {
        if (!error?.lease || attempt >= 2) throw error;
        const renewed = await this.meter().ensure(error.lease.account, error.lease.amount);
        // tally does not tell cronly when money arrives. A renewal it once refused and now grants
        // means it did, so jobs paused for funds wake (they also look again hourly).
        if (!renewed.ok) {
          if (renewed.code === 'allowance_exhausted' && !(await this.storage.get('tally:refused'))) await this.storage.put('tally:refused', Date.now());
          throw refusalError(renewed, this.env);
        }
        if (await this.storage.get('tally:refused')) await this.storage.transaction(async tx => { await tx.delete('tally:refused'); await this.nudge(tx); });
        await this.storage.transaction(tx => rearmLowBalance(tx));
      }
    }
  }
  async nudge(tx, reason = 'insufficient_balance') {
    const profile = await tx.get('profile'); if (!profile) return;
    const names = [...(await tx.list({ prefix: 'def:jobs:' })).keys()].map(key => key.slice('def:jobs:'.length));
    // One bounded outbox per cause replaces an account-wide row-write fanout.
    // Keep definition synchronization separate: a deposit must not clear a
    // budget/cost pause or supersede an unacknowledged edit or deletion.
    if (names.length) await tx.put(`wake:${reason}`, { account: profile.id, names, reason, version: crypto.randomUUID() });
    if (names.length || (await tx.list({ prefix: 'sync:' })).size || (await tx.list({ prefix: 'wake:' })).size) {
      const next = Date.now() + 1000; const alarm = await tx.getAlarm();
      if (alarm === null || alarm > next) await tx.setAlarm(next);
    }
  }
  async syncJobs() {
    for (const [key, item] of await this.storage.list({ prefix: 'sync:' })) {
      const job = await this.storage.get(`def:jobs:${item.name}`);
      await rpc(this.env.JOBS, `${item.account}:${item.name}`, 'configure', { account: item.account, name: item.name, job: job || null });
      await this.storage.transaction(async tx => { const current = await tx.get(key); if (current?.version === item.version) await tx.delete(key); });
    }
    for (const [key, item] of await this.storage.list({ prefix: 'wake:' })) {
      for (const name of item.names) await rpc(this.env.JOBS, `${item.account}:${name}`, 'wake', { reason: item.reason });
      // Partial delivery can replay safely. A concurrent deposit/recovery gets
      // a new version, so an older batch cannot acknowledge its wakeup.
      await this.storage.transaction(async tx => { const current = await tx.get(key); if (current?.version === item.version) await tx.delete(key); });
    }
  }
  async alarm() {
    await this.storage.transaction(async tx => {
      const now = Date.now(); let next;
      for (const hold of await listHolds(tx)) {
        if (hold.expires_at <= now) await settle(tx, hold.id, hold.amount, now);
        else next = Math.min(next || Infinity, hold.expires_at);
      }
      const due = (await tx.get('dba-job-schedule') || [])[0]?.at;
      if (due) next = Math.min(next || Infinity, Math.max(now + 1000, due));
      const watchdog = await nextRetirementWatchdog(tx);
      if (watchdog) next = Math.min(next || Infinity, Math.max(now + 1000, watchdog));
      const expiry = await pruneJobCredentials(tx, now);
      if (expiry) next = Math.min(next || Infinity, expiry);
      if (next) await tx.setAlarm(next);
    });
    await runRetirementWatchdog(this);
    await runDueJobTask(this);
    await flushJobTask(this);
    if (await flushSiteEvent(this)) await this.storage.transaction(async tx => { const at = Date.now() + 1000; const alarm = await tx.getAlarm(); if (alarm === null || alarm > at) await tx.setAlarm(at); });
    // Settle what is due with tally (batched per object); retries keep their own backoff.
    const flushed = await this.meter().flush().catch(() => ({ next_at: Date.now() + 60000 }));
    if (flushed.next_at !== null) await this.storage.transaction(tx => alarmBy(tx, Math.max(flushed.next_at, Date.now() + 1000)));
    try { await this.syncJobs(); } catch {
      // Synchronization may yield to new reservations. Its retry must not delay
      // either the next existing expiry or a newly committed hold's deadline.
      await this.storage.transaction(async tx => {
        const retry = Date.now() + 60000; const alarm = await tx.getAlarm();
        if (alarm === null || alarm > retry) await tx.setAlarm(retry);
      });
    }
  }
}
