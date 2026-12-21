import { signToken, verifyToken } from '../utils/crypto.js';
import { assert } from '../utils/errors.js';

const PREFIX = 'crdt_';
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;

/** Validate the optional loopback handoff before starting or charging for authorization. */
export function terminalPort(env, value) {
  if (value === undefined) return null;
  assert(validPort(value), 'invalid_terminal_port', 'terminal_port must be an integer from 1024 to 65535');
  assert(env.TOKEN_SIGNING_KEY, 'sign_in_unavailable', 'Sign-in signing key is not configured', 503);
  return value;
}

/** Bind the port and expiry to the OIDC state while retaining the registered redirect URI. */
export async function terminalAuthorization(env, url, state, port, expiresAt) {
  if (port === null) return { url };
  const redirect = new URL(url);
  const token = await signToken(PREFIX, { account: 'loopback', id: state, port, exp: expiresAt }, env.TOKEN_SIGNING_KEY);
  redirect.searchParams.set('state', token);
  return { url: redirect.href, terminal_state: state };
}

/** Return an OIDC callback to its local requester, or serve the existing browser workspace. */
export async function dbaCallback(_route, request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get('state') ?? '';
  if (!state.startsWith(PREFIX)) {
    assert(env.ASSETS, 'not_found', 'Not found', 404);
    url.pathname = '/app.html';
    return env.ASSETS.fetch(new Request(url, request));
  }
  const ticket = await verifyToken(state, PREFIX, env.TOKEN_SIGNING_KEY);
  assert(ticket?.account === 'loopback' && validPort(ticket.port) && ticket.exp > Date.now(),
    'invalid_state', 'This terminal authorization expired or is invalid; start again');
  const local = new URL(`http://127.0.0.1:${ticket.port}/dba/callback`);
  local.searchParams.set('state', ticket.id);
  for (const field of ['code', 'error']) {
    const value = url.searchParams.get(field);
    if (value) local.searchParams.set(field, value);
  }
  return new Response(null, {
    status: 303,
    headers: { Location: local.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }
  });
}
