import { doRpc } from '../rpc/rpc-client.js';
import { dbaIssuer, dbaOidc } from '../services/dba-issuer.js';
import { signToken, verifyToken } from '../utils/crypto.js';
import { assert, readJson } from '../utils/errors.js';
import { terminalAuthorization, terminalPort } from './dba-terminal.js';
import { DBA_ACCOUNT, assertOidcCallback, reachDba } from './dba.js';

const STATE_TTL_MS = 15 * 60000;
export const SIGN_IN_TOKEN_PREFIX = 'crs_';
export const SIGN_IN_SESSION_SECONDS = 12 * 3600;
const TICKET_PREFIX = 'crds_';
const reach = operation => reachDba(operation, 'dba_signin_failed', 'devicebasedauth.org did not confirm sign-in; start again');

async function resolveOrCreateAccount(env, dbaAccount, subject) {
  const issuer = dbaIssuer(env);
  const current = await doRpc(env, 'DBA_LINKS', dbaAccount, 'get');
  if (current.account) {
    const holder = await doRpc(env, 'ACCOUNTS', current.account, 'dba-link-status');
    if (holder.dba_account === dbaAccount) return { account: current.account, created: false };
  }
  const account = `dba_${dbaAccount}`;
  let claimed = await doRpc(env, 'DBA_LINKS', dbaAccount, 'claim', { account });
  if (!claimed.claimed) {
    const holder = await doRpc(env, 'ACCOUNTS', claimed.account, 'dba-link-status');
    if (holder.dba_account === dbaAccount) return { account: claimed.account, created: false };
    claimed = await doRpc(env, 'DBA_LINKS', dbaAccount, 'claim', { account, replace: claimed.account });
    if (!claimed.claimed) return { account: claimed.account, created: false };
  }
  await doRpc(env, 'ACCOUNTS', account, 'init', { account });
  await doRpc(env, 'ACCOUNTS', account, 'dba-link-set', {
    dba_account: dbaAccount,
    subject,
    issuer
  });
  return { account, created: true };
}

/**
 * Start a devicebasedauth.org OIDC sign-in flow (`POST /api/auth/dba/start`).
 * Returns the authorization URL and a stateless HMAC-signed state ticket so abandoned
 * sign-ins write zero Durable Object rows.
 */
export async function dbaSignInStart(_route, request, env) {
  assert(env.TOKEN_SIGNING_KEY, 'sign_in_unavailable', 'Sign-in signing key is not configured', 503);
  const input = request.body ? await readJson(request, 8192) : {};
  const port = terminalPort(env, input.terminal_port);
  const { url, state } = await reach(() => dbaOidc(env).begin());
  const expires_at = Date.now() + STATE_TTL_MS;
  const ticket = await signToken(
    TICKET_PREFIX,
    { account: 'signin', id: state.state, oidc: state, exp: expires_at },
    env.TOKEN_SIGNING_KEY
  );
  return { ...await terminalAuthorization(env, url, state.state, port, expires_at), ticket, expires_at, cost_microdollars: 0 };
}

/**
 * Finish a devicebasedauth.org OIDC sign-in (`POST /api/auth/dba/finish`).
 * Resolves the linked cronly account or creates a DBA-only account (`dba_<acct>`) without Clerk,
 * then issues a revocable `crs_` account-session bearer token backed by `AccountDO`.
 */
export async function dbaSignInFinish(_route, request, env) {
  assert(env.TOKEN_SIGNING_KEY, 'sign_in_unavailable', 'Sign-in signing key is not configured', 503);
  const body = await readJson(request, 8192);
  assertOidcCallback(body);
  assert(
    typeof body.ticket === 'string' && body.ticket.length > 0 && body.ticket.length <= 2048,
    'invalid_state',
    'Expected the sign-in ticket'
  );
  const ticket = await verifyToken(body.ticket, TICKET_PREFIX, env.TOKEN_SIGNING_KEY);
  assert(
    ticket && ticket.oidc?.state === body.state && Number.isFinite(ticket.exp) && ticket.exp > Date.now(),
    'invalid_state',
    'This sign-in request expired or is invalid; start again'
  );
  const claims = await reach(() => dbaOidc(env).finish({ code: body.code, state: body.state }, ticket.oidc));
  const dbaAccount = claims.acct ?? claims.sub;
  assert(
    typeof dbaAccount === 'string' && DBA_ACCOUNT.test(dbaAccount),
    'dba_signin_failed',
    'devicebasedauth.org did not name an account',
    502
  );
  const { account, created } = await resolveOrCreateAccount(env, dbaAccount, claims.sub);
  const auth_time = Math.floor(Date.now() / 1000);
  const exp = auth_time + SIGN_IN_SESSION_SECONDS;
  const sid = `sis_${crypto.randomUUID().replaceAll('-', '')}`;
  await doRpc(env, 'ACCOUNTS', account, 'create-session', {
    id: sid,
    method: 'dba_signin',
    auth_time,
    expires_at: exp * 1000
  });
  const token = await signToken(
    SIGN_IN_TOKEN_PREFIX,
    { account, id: sid, method: 'dba_signin', auth_time, exp },
    env.TOKEN_SIGNING_KEY
  );
  return {
    token,
    expires_in: SIGN_IN_SESSION_SECONDS,
    account,
    dba_account: dbaAccount,
    created,
    cost_microdollars: 0
  };
}

/**
 * Revoke the current cronly sign-in session (`POST /api/auth/logout`), or with
 * `{ "everywhere": true }` every devicebasedauth.org sign-in to the account, so its owner can end
 * one left open in another browser. Clerk sessions, device keys and API keys are ended where they
 * were granted.
 */
export async function authLogout(_route, request, env, auth) {
  const { everywhere } = await readJson(request, 1024);
  assert(everywhere === undefined || typeof everywhere === 'boolean', 'invalid_request', 'everywhere must be true or false');
  if (everywhere) {
    await doRpc(env, 'ACCOUNTS', auth.account, 'end-session', { all: true });
    return { signed_out: true, everywhere: true, cost_microdollars: 0 };
  }
  if (auth.session_id) {
    await doRpc(env, 'ACCOUNTS', auth.account, 'end-session', { id: auth.session_id });
  }
  return { signed_out: true, cost_microdollars: 0 };
}
