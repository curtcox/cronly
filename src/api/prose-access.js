// Prose access (devicebasedauth.org B13 AN8): prose calls DBA's Claude broker with a credential the
// account owner approved on devicebasedauth.org for dba:models:invoke on the prose model, with a
// monthly budget. Cronly holds no Anthropic key and pays no tokens: the owner's provider link (or,
// when the grant lists it, their DBA balance) pays the vendor, and DBA charges its broker fee.
//
//   GET    /api/prose/access          its state
//   POST   /api/prose/access          set it up: { budget_usd_per_month, payers?, lifetime_seconds? }
//   POST   /api/prose/access/finish   after approving on devicebasedauth.org
//   POST   /api/prose/access/renew    renew before it ends (renew_at)
//   DELETE /api/prose/access          remove it and revoke the credential
import { ApiError, assert, readJson } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { LLM_POLICY } from '../utils/llm-policy.js';
import { normalizeJobAccess, openJobIdentity, PROSE_IDENTITY, PROSE_STATE } from '../services/job-identity.js';
import { startJobEnrollment, pollJobEnrollment, verifyJobCredential, renewJobCredential, revokeJobCredential } from '../executor/job-issuer.js';
import { decryptSecret } from '../services/secrets.js';
import { createProof } from '../vendor/devicebasedauth/credential.js';

/** The read-only account tools "ask" may call; the grant must list them for DBA to forward them. */
export const PROSE_TOOLS = ['list_jobs', 'recent_runs', 'projection'];
const PAYERS = ['link', 'linked', 'balance'];

/** The grant prose asks the owner to approve: one model, its tools and output limit, a budget. */
export function proseAccessRequest(body) {
  assert(
    body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).every(key => ['budget_usd_per_month', 'payers', 'lifetime_seconds'].includes(key)),
    'invalid_prose_access',
    'Expected budget_usd_per_month and optional payers and lifetime_seconds'
  );
  const budget = body.budget_usd_per_month;
  assert(
    typeof budget === 'number' && budget > 0 && budget <= 100 && Number(budget.toFixed(6)) === budget,
    'invalid_prose_access',
    'budget_usd_per_month (what prose may spend through devicebasedauth.org each month) must be more than 0 and at most 100'
  );
  const payers = body.payers;
  assert(
    payers === undefined ||
      (Array.isArray(payers) &&
        payers.length > 0 &&
        payers.length <= 3 &&
        new Set(payers).size === payers.length &&
        payers.every(p => PAYERS.includes(p))),
    'invalid_prose_access',
    'payers lists link, linked or balance in order of preference'
  );
  const limits = {
    spend_usd_per_month: budget,
    max_output_tokens: LLM_POLICY.maxOutputTokens,
    tools: PROSE_TOOLS.map(name => `function:${name}`),
    ...(payers ? { payers } : {})
  };
  return normalizeJobAccess({
    aud: ['devicebasedauth.org'],
    grants: [{ actions: ['dba:models:invoke'], resources: [`claude/${LLM_POLICY.model}`], limits }],
    ...(body.lifetime_seconds === undefined ? {} : { lifetime_seconds: body.lifetime_seconds })
  });
}

const caller = auth => ({ ...(auth.key_id ? { key_id: auth.key_id } : {}), ...(auth.dba ? { dba: auth.dba.verifications || true } : {}) });
const paidFailure = (error, paid) => {
  error.details = { ...error.details, cost_microdollars: paid.cost_microdollars || 0 };
  return error;
};

async function confirmLink(env, account, dbaAccount) {
  assert(
    dbaAccount && env.DBA_LINKS && (await doRpc(env, 'DBA_LINKS', dbaAccount, 'get')).account === account,
    'account_not_linked',
    'Confirm this account’s devicebasedauth.org link before setting up prose',
    409
  );
}

/** The opened identity and current credential of active prose access, or a 409 saying what to do. */
export async function proseCredential(env, account) {
  const { row, profile_id, dba_account } = await doRpc(env, 'ACCOUNTS', account, 'prose-access-get');
  assert(row, 'prose_access_needed', 'Set up prose access first (POST /api/prose/access): prose runs through devicebasedauth.org with your approval', 409);
  assert(
    row.phase === 'active',
    row.phase === 'needs_reapproval' ? 'prose_access_refused' : 'prose_access_needed',
    row.phase === 'pending'
      ? 'Approve prose access on devicebasedauth.org, then POST /api/prose/access/finish'
      : 'Set up prose access again (POST /api/prose/access)',
    409
  );
  assert(row.meta.exp * 1000 > Date.now(), 'prose_access_expired', 'Prose access ended; set it up again (POST /api/prose/access)', 409);
  assert(row.issuer === dbaIssuer(env), 'prose_link_changed', 'The devicebasedauth.org issuer changed; set up prose access again', 409);
  assert(row.dba_account === dba_account, 'prose_link_changed', 'The account link changed; set up prose access again', 409);
  const identity = await openJobIdentity(env, profile_id, PROSE_IDENTITY, row.identity);
  const { credential } = JSON.parse(await decryptSecret(env, profile_id, PROSE_STATE, row.sealed));
  return { identity, credential, jkt: row.identity.jkt, meta: row.meta };
}

/** One DPoP-signed POST with the prose credential, answering a single nonce challenge. */
async function signedPost(access, url, body, fetcher) {
  let nonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const proof = await createProof({ ...access.identity, method: 'POST', url, credential: access.credential, nonce });
    const response = await fetcher(url, {
      method: 'POST',
      headers: { Authorization: `DBA ${access.credential}`, DPoP: proof, 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(45000)
    });
    const challenge = response.headers.get('DPoP-Nonce');
    if (response.status === 401 && challenge && !nonce && challenge.length <= 2048) {
      await response.body?.cancel();
      nonce = challenge;
      continue;
    }
    return response;
  }
}

/**
 * A broker caller for llm.js: posts an Anthropic Messages body to DBA, returns the vendor's
 * answer and DBA's charge. Refusals of the credential mark prose access for reapproval.
 */
export function proseBroker(env, account, access) {
  const url = `${dbaIssuer(env)}/api/v1/claude/messages`;
  return async body => {
    const response = await signedPost(access, url, body, env.LLM_FETCH || fetch);
    const dbaCost = Number(response.headers.get('DBA-Cost-Microdollars') || 0) || 0;
    if (response.ok) return { data: await response.json(), dba_cost_microdollars: dbaCost };
    let code = '';
    try {
      code = String((await response.json())?.code || '');
    } catch {
      /* not JSON */
    }
    if (response.status === 401) {
      await doRpc(env, 'ACCOUNTS', account, 'prose-access-refused', { jkt: access.jkt });
      throw new ApiError(409, 'prose_access_refused', 'devicebasedauth.org refused prose access; set it up again (POST /api/prose/access)', { dba_code: code });
    }
    if (response.status === 402 || response.status === 403) {
      throw new ApiError(
        response.status === 402 ? 402 : 409,
        'prose_broker_refused',
        `devicebasedauth.org refused the model call${code ? ` (${code})` : ''}: check the provider link, budget and payers of prose access`,
        { dba_code: code }
      );
    }
    throw new ApiError(502, 'prose_provider_error', 'Prose provider could not complete the request', { dba_code: code });
  };
}

async function startProseAccess(request, env, auth, args) {
  const access = proseAccessRequest(await readJson(request, 4096));
  const { dba_account } = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-get');
  await confirmLink(env, auth.account, dba_account);
  const started = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-begin', { ...args, access });
  if (!started.request) {
    return started.view ? { ...started.view, cost_microdollars: started.cost_microdollars ?? 0 } : started;
  }
  try {
    const enrollment = await startJobEnrollment(env, started.request);
    const saved = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-started', { id: args.id, enrollment });
    return {
      ...saved,
      cost_microdollars: started.cost_microdollars,
      balance_microdollars: started.balance_microdollars
    };
  } catch (error) {
    throw paidFailure(error, started);
  }
}

async function finishProseAccess(env, auth, args) {
  const paid = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-finish', args);
  if (!paid.enrollment) {
    return paid.view ? { ...paid.view, cost_microdollars: paid.cost_microdollars ?? 0 } : paid;
  }
  try {
    const { profile_id, dba_account } = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-get');
    await confirmLink(env, auth.account, dba_account);
    const identity = await openJobIdentity(env, profile_id, PROSE_IDENTITY, paid.identity);
    const polled = await pollJobEnrollment(env, paid.enrollment);
    const payload =
      polled.status === 'approved'
        ? await verifyJobCredential(
            env,
            { access: identity.access, requested_account: identity.requested_account, jkt: paid.identity.jkt },
            polled.credential
          )
        : null;
    const view = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-polled', {
      jkt: paid.identity.jkt,
      status: polled.status,
      ...(payload ? { credential: polled.credential, payload } : {})
    });
    return { ...view, cost_microdollars: paid.cost_microdollars, balance_microdollars: paid.balance_microdollars };
  } catch (error) {
    throw paidFailure(error, paid);
  }
}

async function renewProseAccess(env, auth, args, dry_run) {
  const paid = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-renew', args);
  if (dry_run) return paid;
  try {
    const access = await proseCredential(env, auth.account);
    const url = `${dbaIssuer(env)}/api/v1/credentials/${access.meta.cid}/renew`;
    let result = { status: 'failed' };
    for (let attempt = 0, nonce; attempt < 2; attempt++) {
      const proof = await createProof(
        /** @type {any} */ ({ ...access.identity, method: 'POST', url, credential: access.credential, nonce })
      );
      result = await renewJobCredential(env, { cid: access.meta.cid, credential: access.credential, proof });
      if (result.status !== 'nonce') break;
      nonce = result.nonce;
    }
    if (result.status === 'refused') {
      const view = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-refused', { jkt: access.jkt });
      return { ...view, cost_microdollars: paid.cost_microdollars };
    }
    assert(
      result.status === 'renewed',
      'prose_renewal_failed',
      'devicebasedauth.org did not renew prose access; try again',
      502
    );
    const payload = await verifyJobCredential(
      env,
      { access: access.identity.access, requested_account: access.identity.requested_account, jkt: access.jkt },
      result.credential,
      access.meta
    );
    const renewed = await doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-renewed', {
      jkt: access.jkt,
      credential: result.credential,
      payload
    });
    return { ...renewed, cost_microdollars: paid.cost_microdollars, balance_microdollars: paid.balance_microdollars };
  } catch (error) {
    throw paidFailure(error, paid);
  }
}

/** Public routes: each selects fixed RPC inputs, so private keys, tokens and credentials stay private. */
export async function proseAccess(route, request, env, auth) {
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  if (route.handler === 'prose-access-status') return doRpc(env, 'ACCOUNTS', auth.account, 'prose-access-status');
  if (route.handler === 'prose-access-remove') return removeProseAccess(env, auth.account);
  const id = request.headers.get('Idempotency-Key') || (dry_run ? 'preview' : null);
  assert(id, 'invalid_idempotency_key', 'Send an Idempotency-Key header for paid prose access');
  const args = { id, ...caller(auth), ...(dry_run ? { dry_run: true } : {}) };
  if (route.handler === 'prose-access-start') return startProseAccess(request, env, auth, args);
  if (route.handler === 'prose-access-finish') return finishProseAccess(env, auth, args);
  if (route.handler === 'prose-access-renew') return renewProseAccess(env, auth, args, dry_run);
  assert(false, 'not_found', 'Unknown prose access operation', 404);
}

/**
 * Forget prose access first, then revoke its credential at devicebasedauth.org (best effort, free).
 * Unlinking, relinking and closing the account do this too.
 */
export async function removeProseAccess(env, account) {
  const removed = await doRpc(env, 'ACCOUNTS', account, 'prose-access-remove');
  const row = removed.row;
  let revoked = false;
  if (row?.sealed && row.meta?.exp * 1000 > Date.now() && row.issuer === dbaIssuer(env)) {
    try {
      const identity = await openJobIdentity(env, removed.profile_id, PROSE_IDENTITY, row.identity);
      const { credential } = JSON.parse(await decryptSecret(env, removed.profile_id, PROSE_STATE, row.sealed));
      const url = `${dbaIssuer(env)}/api/v1/self/revoke`;
      for (let attempt = 0, nonce; attempt < 2; attempt++) {
        const proof = await createProof(/** @type {any} */ ({ ...identity, method: 'POST', url, credential, nonce }));
        const result = await revokeJobCredential(env, { credential, cid: row.meta.cid, proof });
        if (result.status !== 'nonce') {
          revoked = result.status === 'revoked';
          break;
        }
        nonce = result.nonce;
      }
    } catch { /* The credential still ends at its expiry; the owner can revoke it on devicebasedauth.org. */ }
  }
  return { status: 'off', revoked, cost_microdollars: 0 };
}
