// Set up an account's prose access (src/api/prose-access.js) against a fake devicebasedauth.org
// issuer: link the account, ask for access, approve it and finish. Broker calls go to
// env.LLM_FETCH, as in production they go to `${DBA_ISSUER}/api/v1/claude/messages`.
import worker from '../src/index.js';
import { DbaLinkDO } from '../src/durable-objects/dba-link-do.js';
import { namespace } from './storage.js';
import { fakeDbaIssuer } from './dba-issuer.js';
import { rpc } from '../src/rpc/rpc.js';
import { decodeJws } from '../src/vendor/devicebasedauth/jose.js';

/** Give `account` (signed in as `LocalDev <account>`) active prose access; returns the fake issuer and enrollment state. */
export async function withProseAccess(env, account, { finish = true, approve = 'approved', body = { budget_usd_per_month: 1 } } = {}) {
  const issuer = await fakeDbaIssuer();
  /** @type {any} */
  const state = { issuer, issued: null, approve, enrollments: [], revoked: [], renewals: 0 };
  env.DBA_ISSUER = issuer.issuer;
  env.DBA_LINKS ||= namespace(DbaLinkDO, env);
  env.JOB_DBA_FETCH = async (url, init = {}) => {
    const href = String(url);
    if (href.endsWith('/api/v1/enrollments')) {
      const { header, payload } = decodeJws(JSON.parse(init.body).request);
      state.enrollments.push(payload);
      state.issued = await issuer.issueForKey({
        publicJwk: header.jwk,
        acct: payload.requested_account,
        grants: payload.grants,
        aud: payload.aud,
        lifetime: payload.lifetime_seconds
      });
      return Response.json({
        enrollment_id: 'enr_prose123',
        approval_url: `${issuer.issuer}/approve.html#enr_ticket`,
        poll_url: `${issuer.issuer}/api/v1/enrollments/enr_prose123?poll_token=private-token`,
        expires_in: 900,
        interval: 5
      });
    }
    if (href.includes('?poll_token=')) {
      const body = state.approve === 'approved'
        ? { status: 'approved', credential: state.issued.credential }
        : { status: state.approve };
      return Response.json(body);
    }
    if (href.endsWith('/api/v1/self/revoke')) {
      state.revoked.push(init.headers.Authorization);
      return Response.json({ revoked: [state.issued.payload.cid] });
    }
    if (href.includes('/renew')) {
      state.renewals++;
      if (state.refuseRenewal) return Response.json({ error: 'revoked', code: 'revoked' }, { status: 403 });
      const now = Math.floor(Date.now() / 1000);
      const payload = { ...state.issued.payload, jti: `${state.issued.payload.cid}.2`, iat: now, nbf: now, exp: state.issued.payload.exp };
      state.issued = { payload, credential: await issuer.signDevice(payload) };
      return Response.json({ credential: state.issued.credential });
    }
    return issuer.fetch(url, init);
  };
  await rpc(env.ACCOUNTS, account, 'dba-link-set', { dba_account: `dba_${account}`, issuer: issuer.issuer });
  await rpc(env.DBA_LINKS, `dba_${account}`, 'claim', { account });
  state.started = await proseApi(env, account, '/api/prose/access', 'POST', body, { 'Idempotency-Key': 'prose-setup' });
  if (finish) state.finished = await proseApi(env, account, '/api/prose/access/finish', 'POST', undefined, { 'Idempotency-Key': 'prose-finish' });
  return state;
}

/** One API call as `LocalDev <account>`, answering with its HTTP status (`http`) and JSON. */
export async function proseApi(env, account, path, method = 'GET', body, headers = {}) {
  const response = await worker.fetch(new Request(`https://cronly.org${path}`, { method, headers: { Authorization: `LocalDev ${account}`, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { http: response.status, ...await response.json() };
}
