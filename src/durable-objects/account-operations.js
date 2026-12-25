import { accountReadOperations } from './account-read-operations.js';
import { accountProseOperations } from './account-prose-operations.js';
import { accountKeyOperations } from './account-key-operations.js';
import { alarmBy } from './account-alarm.js';
import {
  consentOp,
  queueRunEvent,
  queueAccountEvent,
  checkLowBalance,
  rearmLowBalance
} from './site-event-outbox.js';
import { visibleJobs } from '../services/job-patterns.js';
import { revokeEvenUnfunded } from '../services/unfunded-revocation.js';
import { assert } from '../utils/errors.js';
import { lazyOperationMap } from '../utils/do-operation.js';
import { meterQuote } from '../utils/pricing.js';
import { doRpc } from '../rpc/rpc-client.js';
import { closeAccount } from './account-lifecycle.js';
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

const credentialOperations = () =>
  Object.fromEntries(
    Object.entries({ ...JOB_CREDENTIAL_OPERATIONS, ...PROSE_ACCESS_OPERATIONS }).map(([name, handle]) => [
      name,
      (object, tx, args) => /** @type {any} */ (handle)(tx, args, object.env)
    ])
  );

const dbaOperations = () =>
  Object.fromEntries(
    Object.entries(DBA_ACCOUNT_OPERATIONS).map(([name, handle]) => [
      name,
      (object, tx, args) =>
        handle(tx, args, prior =>
          queueAccountEvent(tx, object.env, {
            type: 'account.link_removed',
            id: prior.dba_account + ':' + prior.linked_at,
            dbaAccount: prior.dba_account,
            alarmBy,
            data: {}
          })
        )
    ])
  );

/** Account operations callers can also invoke within an existing transaction. */
export const accountTransactionOperations = lazyOperationMap(() => ({
  ...accountReadOperations,
  ...accountProseOperations,
  ...accountKeyOperations,
  ...dbaOperations(),
  ...credentialOperations(),
  async 'meter-summary'(_object, tx, args) {
    return metered(
      tx,
      'read',
      {
        id: args.id,
        dry_run: args.dry_run,
        dba: args.dba,
        prepare: args.service ? undefined : () => keyBudget(tx, args.key_id)
      },
      async receipt => {
        if (args.service)
          await tx.put(`audit:${Date.now()}:${args.id}`, {
            kind: 'account.read',
            actor: 'devicebasedauth.org joined view',
            created_at: Date.now()
          });
        return { cost_microdollars: receipt.charged };
      }
    );
  },
  async reserve(_object, tx, args) {
    return reserve(tx, { ...args, ...(await keyBudget(tx, args.key_id)) });
  },
  async 'reserve-dba-decision'(_object, tx, args) {
    return metered(
      tx,
      'dba_decision',
      {
        id: args.id,
        prepare: async () => ({ ttl_ms: 60000, ...(await keyBudget(tx, args.key_id)) })
      },
      ({ amount }) => ({ amount })
    );
  },
  async 'gateway-request'(object, tx, args) {
    const hold = await getHold(tx, args.id);
    assert(
      hold?.claimed && hold.expires_at > Date.now() && hold.execution?.action?.type === 'javascript',
      'invalid_capability',
      'Run is not active',
      403
    );
    const count = hold.gateway_count || 0;
    assert(count < hold.execution.action.subrequests, 'subrequest_limit', 'Subrequest limit reached', 429);
    await object.destinations.admit(tx, args.host, 'destination_rate_limit');
    await putHold(tx, { ...hold, gateway_count: count + 1 });
    return { subrequests: count + 1 };
  },
  async 'destination-request'(object, tx, args) {
    await object.destinations.admit(tx, args.host, 'rate_limited');
    return {};
  },
  async 'site-events-consent'(_object, tx, args) {
    return consentOp(tx, args);
  },
  async 'job-runtime'(_object, tx, args) {
    const prior = await tx.get(`runtime:${args.name}`);
    if (JSON.stringify(prior) !== JSON.stringify(args.runtime)) await tx.put(`runtime:${args.name}`, args.runtime);
    return {};
  },
  async 'resume-cost-jobs'(object, tx, _args) {
    await object.nudge(tx, 'cost_brake');
    return {};
  },
  async maintenance(_object, tx, _args) {
    const now = Date.now();
    for (const prefix of ['activation:', 'proposal:', 'rate:', 'dba-oidc:', 'dba-key:', 'session:'])
      for (const [key, record] of await tx.list({ prefix })) {
        // Applications are permanent receipts, even when the original proposal
        // has expired. Compact legacy proposals without losing their response.
        if (prefix === 'proposal:' && record.applied) {
          if (record.expires_at) await tx.put(key, { applied: record.applied });
          continue;
        }
        if (
          (record.expires_at && record.expires_at < now) ||
          (record.reset && record.reset < now) ||
          (record.created_at && record.created_at < now - 31 * 86400000)
        )
          await tx.delete(key);
      }
    return {};
  },
  async 'prepare-run'(object, tx, args) {
    return prepareRun(tx, args, object.env);
  },
  async 'retry-data'(_object, tx, args) {
    const hold = await getHold(tx, args.id);
    return { input: hold?.execution?.input || {} };
  },
  async 'claim-run'(_object, tx, args) {
    return claimRun(tx, args.id);
  },
  async config(_object, tx, args) {
    return loadConfig(tx, {
      publicView: args.public_view !== false,
      includeRunPrices: args.include_run_prices !== false
    });
  },
  async mutate(object, tx, args) {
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
  async 'bill-change'(_object, tx, args) {
    assert(
      args.operation === undefined || args.operation === 'one_shot',
      'invalid_operation',
      'Unknown change operation'
    );
    const op = args.operation || 'change';
    if (args.dry_run) return meterQuote(op, { units: args.waived ? 0 : 1 });
    const prior = await tx.get(`receipt:${args.id}`);
    if (prior) {
      assert(
        !prior.request_hash || prior.request_hash === args.request_hash,
        'idempotency_conflict',
        'Idempotency key reused',
        409
      );
      return prior.change_response || { cost_microdollars: prior.charged };
    }
    if (args.waived) {
      if (!args.repeated) await tx.put(`audit:${Date.now()}:${args.id}`, { id: args.id, kind: 'trigger', created_at: Date.now() });
      return { cost_microdollars: 0, balance_microdollars: (await funds(tx)).balance_microdollars };
    }
    // Bind the intended trigger settings before the cross-object reply.
    // JobDO can then recover a failed write, but cannot apply different
    // settings using the already-paid identity. Reuse the billing receipt.
    const receipt = await metered(tx, op, {
      id: args.id,
      dba: op === 'one_shot' ? args.dba : undefined,
      prepare: async amount => ({
        request_hash: args.request_hash,
        change_response: {
          cost_microdollars: amount,
          balance_microdollars: (await funds(tx)).balance_microdollars - amount
        },
        ...(await keyBudget(tx, args.key_id))
      })
    });
    if (!receipt.duplicate) {
      await tx.put(`audit:${Date.now()}:${args.id}`, { id: args.id, kind: 'trigger', created_at: Date.now() });
    }
    return receipt.change_response || { cost_microdollars: receipt.charged };
  },
  async 'meter-read'(_object, tx, args) {
    // Unfiltered runs read only the jobs a `?prefix=` and a resource-scoped grant let the caller see.
    const names =
      args.resource === 'runs'
        ? args.job
          ? [args.job]
          : visibleJobs(
              (await runActivity(tx)).map(([name]) => name),
              { prefix: args.prefix, patterns: args.patterns }
            )
        : [];
    return metered(
      tx,
      'read',
      {
        id: args.id,
        dry_run: args.dry_run,
        action: { job_count: names.length },
        dba: args.dba,
        prepare: async () => ({ read_job_count: names.length, ...(await keyBudget(tx, args.key_id)) })
      },
      receipt => ({ cost_microdollars: receipt.charged, names })
    );
  },
  async 'rate-limit'(_object, tx, args) {
    const key = `rate:${args.id}`;
    const now = Date.now();
    let record = await tx.get(key);
    if (!record || record.reset <= now) record = { count: 0, reset: now + 60000 };
    assert(record.count < (args.limit || 120), 'rate_limited', 'Rate limit exceeded', 429);
    record.count++;
    await tx.put(key, record);
    return {};
  },
  async settle(object, tx, args) {
    // Completion visibility shares billing's commit, so JobDO can finalize
    // without a second request or a publication outbox write. Publish first
    // so a failed runtime row does not replay all the ledger/rollover writes.
    /** @type {any} */
    let live = null;
    if (args.runtime) {
      live = await getHold(tx, args.id);
      const hold = live || (await tx.get(`receipt:${args.id}`));
      assert(hold, 'unknown_hold', 'Reservation not found', 404);
      assert(hold.kind === 'run' && hold.job, 'invalid_runtime', 'Runtime requires a job run');
      await object.dispatch(tx, { op: 'job-runtime', name: hold.job, runtime: args.runtime });
    }
    const settled = await settle(tx, args.id, args.actual, Date.now(), args.cpu_ms);
    // Site events (DBA B11 J7) ride the settlement's commit; a replay finds no live hold.
    if (live?.kind === 'run')
      await queueRunEvent(tx, object.env, { hold: live, outcome: args.runtime.last_outcome, alarmBy });
    if (live) await checkLowBalance(tx, object.env, { id: `low:${args.id}`, alarmBy });
    return settled;
  },
  async 'close-account'(_object, tx, args) {
    return closeAccount(tx, args);
  }
}));

/** All AccountDO RPCs. Cross-object and tally calls take place outside the transaction. */
export const accountOperations = lazyOperationMap(() => ({
  ...Object.fromEntries(
    Object.keys(accountTransactionOperations()).map(name => [
      name,
      (object, args) => object.funded(tx => object.dispatch(tx, args))
    ])
  ),
  async init(object, args) {
    const result = await object.funded(async tx => {
      if (!(await tx.get('profile'))) {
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
  async 'revoke-key'(object, args) {
    return revokeEvenUnfunded(waived => object.funded(tx => object.dispatch(tx, { ...args, waived })));
  },
  async 'record-cpu'(object, args) {
    object.cpuTimes.record(args.id, args.cpu_ms);
    return {};
  },
  async 'run-cpu'(object, args) {
    return { cpu_ms: object.cpuTimes.read(args.id) };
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
      if (refreshed?.ok && refreshed.allowance_microdollars > 0 && (await tx.get('tally:refused'))) {
        await tx.delete('tally:refused');
        await object.nudge(tx);
      }
    });
    return { balance_microdollars: (await object.storage.transaction(tx => funds(tx))).balance_microdollars };
  }
}));
