/**
 * devicebasedauth.org ("DBA") credentials: device-bound keys presented as
 * `Authorization: DBA <credential>` + `DPoP: <proof>`, or short-lived access tokens presented as
 * `Authorization: Bearer <token>` (JWS typ `dba-access+jwt`), and connector tokens DBA gives AI
 * clients for cronly's MCP server (`Bearer`, typ `at+jwt`, `svc: "connector"`; only on /mcp). Ported from hashbin's
 * src/auth/dba.js and dba-auth.js; see todo/dba_integration.md and docs/devicebasedauth.md.
 *
 * Verification is offline with the vendored @devicebasedauth/verify: DBA's JWKS, status lists
 * and the cronly.org action catalog are cached per isolate, and failing to fetch any of them
 * fails closed. DPoP proofs are claimed once across every isolate (DBA_REPLAY), and revocations
 * DBA pushes to the webhook (DBA_REVOCATIONS) apply within 30 seconds.
 */
import { credentialFromRequest, networkLocation } from '../vendor/devicebasedauth/verifier.js';
import { createDohResolver, grantDnsNames } from '../vendor/devicebasedauth/dns.js';
import { createRttChallenger, rttChallengeNeeded } from '../vendor/devicebasedauth/rtt.js';
import { DBA_MAX_VERIFICATIONS } from '../utils/cost-policy.js';
import { USER_SCOPES } from '../utils/scopes.js';
import { assert } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';

import { DBA_NAMESPACE, dbaFetch, dbaVerifier, pushedDbaRevoked, requireDbaIssuer } from '../services/dba-issuer.js';

/** The DBA actions cronly understands: `cronly:<scope>` for every user scope, `cronly:session`, and online-only `cronly:account`. */
export const DBA_SCOPES = Object.freeze([...USER_SCOPES, 'session', 'account']);

const resolvers = new Map();
const challengers = new Map();
// Passing round trips a grant's latency.reuse_s lets us remember: "jkt peer" -> { rtt_ms, until (ms) }.
const rttReuse = new Map();
const RTT_REUSE_MAX = 10000;

/**
 * Host names in cronly's grants' `net.client.addresses.dns`, resolved over DNS-over-HTTPS
 * (1.1.1.1) and cached per isolate for the answer's TTL (30–300 s). A name that cannot be
 * resolved matches nothing, so DNS trouble only ever refuses. Names in other sites' grants are
 * theirs to resolve. Keyed by issuer only so each test's fake issuer gets a fresh cache.
 */
async function resolvedNames(env, payload) {
  const names = grantDnsNames(ourGrants(payload));
  if (!names.length) return {};
  const issuer = requireDbaIssuer(env);
  if (!resolvers.has(issuer)) resolvers.set(issuer, createDohResolver({ fetch: dbaFetch }));
  return { dns: await resolvers.get(issuer).resolveAll(names) };
}

/**
 * The timed-nonce challenger for `net.client.latency`, or null when DBA_RTT_SECRET (at least 32
 * characters, the same in every isolate, since a device's retry may land anywhere) is not set.
 * Without it latency rules are never measured, so grants with them refuse.
 */
function rttChallenger(env) {
  const secret = env.DBA_RTT_SECRET;
  if (typeof secret !== 'string' || secret.length < 32) return null;
  if (!challengers.has(secret)) challengers.set(secret, createRttChallenger(/** @type {any} */ ({ secret })));
  return challengers.get(secret);
}

/**
 * Time the device's round trip from the timed DPoP nonce its proof answers (DBA B10 N2): the
 * nonce is HMAC-sealed to its key and peer address, so only our own recent challenge counts. A
 * passing measurement a grant allows reusing (`latency.reuse_s`) stands in for later requests
 * from the same key and address. Returns { rtt, network (with rtt_ms when measured), fresh,
 * rounds (challenges answered), bind, reuseKey }, or null without a challenger or device key.
 */
async function timing(env, auth, request) {
  const rtt = auth.kind === 'device' ? rttChallenger(env) : null;
  if (!rtt) return null;
  const network = /** @type {Record<string, any>} */ (networkLocation(request) ?? {});
  const bind = { jkt: auth.payload.cnf.jkt, peer: network.ip };
  const reuseKey = `${bind.jkt} ${bind.peer ?? ''}`;
  const remembered = rttReuse.get(reuseKey);
  if (remembered && remembered.until <= Date.now()) rttReuse.delete(reuseKey);
  const fresh = await rtt.check(auth.proof?.nonce, bind);
  const measured = fresh ?? (remembered && remembered.until > Date.now() ? { rtt_ms: remembered.rtt_ms } : null);
  // Each challenge this request answered was a refused request verified like this one.
  const rounds = fresh ? Math.min(fresh.samples, DBA_MAX_VERIFICATIONS - 1) : 0;
  return { rtt, network: measured ? { ...network, rtt_ms: measured.rtt_ms } : network, fresh, rounds, bind, reuseKey };
}

/** Remember a passing fresh measurement for as long as the grant that used it allows. */
function rememberRtt(timed, decision) {
  const reuse = decision.grant?.net?.client?.latency?.reuse_s ?? 0;
  if (!timed?.fresh || reuse <= 0) return;
  if (rttReuse.size >= RTT_REUSE_MAX) rttReuse.delete(rttReuse.keys().next().value);
  rttReuse.set(timed.reuseKey, { rtt_ms: timed.fresh.rtt_ms, until: Date.now() + reuse * 1000 });
}

/** Grants state USD per month; cronly caps are integer µ$, rounded down so a cap never loosens. */
export function monthlyMicrodollars(usd) {
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? Math.floor(usd * 1000000 + 1e-6) : null;
}
/** The grants naming a `cronly:` action; other sites' grants (and their limits) are theirs. */
function ourGrants(payload) {
  return (payload.grants || []).filter(g => Array.isArray(g.actions) && g.actions.some(a => typeof a === 'string' && a.startsWith(`${DBA_NAMESPACE}:`)));
}
/** The tightest monthly cap on cronly's grants. */
function monthlyCap(payload) {
  const caps = ourGrants(payload).map(g => g.limits?.spend_usd_per_month).filter(v => typeof v === 'number');
  return caps.length ? monthlyMicrodollars(Math.min(...caps)) : null;
}

function evaluateDbaScopes(verifier, payload, context, timed, connector) {
  const location = timed ? { network: timed.network } : undefined;
  const offline = [];
  const online = [];
  const challenges = {};
  for (const scope of DBA_SCOPES) {
    const decision = verifier.decide(payload, { action: `${DBA_NAMESPACE}:${scope}`, location }, context);
    // `cronly:account` never grants offline: it reaches ACCOUNT_SESSION routes only after an online
    // DBA step-up decision (like hashbin:account).
    if (scope === 'account') {
      if (!connector && (decision.allow || decision.online_required)) online.push(scope);
    } else if (decision.allow) {
      offline.push(scope);
      rememberRtt(timed, decision);
    } else if (decision.online_required) {
      online.push(scope);
    } else if (timed) {
      const needed = rttChallengeNeeded(payload.grants, decision.reasons, timed.fresh);
      if (needed) challenges[scope] = needed;
    }
  }
  return { location, offline, online, challenges };
}

function assertValidServiceToken(payload, auth, service, offline, online) {
  assert(
    !service ||
      (payload.svc === 'joined-view' &&
        auth.kind === 'access' &&
        payload.exp - payload.iat <= 300 &&
        offline.every(s => s === 'account:read') &&
        !online.length),
    'invalid_service',
    'Only read-only joined-view service tokens are supported',
    403
  );
}

function attachDbaHelpers(dba, { verifier, payload, location, context, timed, challenges, session }) {
  // Scopes a timed challenge could still open; the route that needs one answers with it.
  const timedScopes = session ? [] : Object.keys(challenges);
  if (timedScopes.length) {
    Object.defineProperty(dba, 'timed_scopes', { value: timedScopes });
    Object.defineProperty(dba, 'challenge', {
      value: async scope => ({
        nonce: await timed.rtt.issue({
          ...timed.bind,
          samples: timed.fresh?.samples ?? 0,
          best_ms: timed.fresh?.rtt_ms
        }),
        rtt: challenges[scope]
      })
    });
  }
  // Grants restricted to `resources` were decided above without one, so they granted nothing.
  // A route acting on one job decides them again with its resource (src/auth/dba-online.js).
  // Non-enumerable, so forwarded MCP identities and serialized copies drop it and fail closed.
  if (!session) {
    Object.defineProperty(dba, 'decide', {
      value: (scope, resource) =>
        verifier.decide(payload, { action: `${DBA_NAMESPACE}:${scope}`, resource, location }, context)
    });
    // The resource patterns cronly's grants name; lists decide each as a resource to learn which
    // of their items a resource-scoped grant may see (src/auth/dba-online.js).
    const patterns = [...new Set(ourGrants(payload).flatMap(g => (Array.isArray(g.resources) ? g.resources : [])))];
    Object.defineProperty(dba, 'patterns', { value: patterns });
  }
}

async function verifyDbaRequest(verifier, request) {
  let auth;
  try {
    auth = await verifier.authenticateRequest(request);
  } catch {
    assert(false, 'dba_unavailable', 'Could not verify the devicebasedauth.org credential', 503);
  }
  assert(auth.ok, auth.code, auth.message || 'Invalid devicebasedauth.org credential', auth.status);
  return auth;
}

function buildDbaPayload(payload, auth, { connector, service, session, online, timed }) {
  // DBA decides online only for device credentials and access tokens (its /api/v1/authorize takes
  // typ "any", which never includes connector tokens), so a connector's online-only grants open nothing.
  const online_scopes = connector ? [] : session ? online.filter(s => s === 'account') : online;
  return {
    account: payload.acct,
    device_id: connector ? null : payload.sub,
    credential_id: payload.cid,
    kind: auth.kind,
    ...(service ? { service: payload.svc } : {}),
    ...(connector ? { client_id: payload.client_id } : {}),
    online_scopes,
    ...(timed?.rounds ? { verifications: 1 + timed.rounds } : {})
  };
}

function recordDbaAuthArgs(payload, status, { connector, service }) {
  return {
    ...(service ? { service: payload.svc } : {}),
    ...(connector ? { connector: payload.client_id.slice(0, 512) } : {}),
    dba_account: payload.acct,
    credential_id: payload.cid,
    device_id: connector ? null : payload.sub,
    device_name: typeof payload.device?.name === 'string' ? payload.device.name.slice(0, 64) : null,
    expires_at: payload.exp * 1000,
    monthly_spend_microdollars: monthlyCap(payload),
    status: { uri: status.uri, idx: status.idx }
  };
}

/**
 * Authenticate a DBA credential or access token. Returns null when the request carries neither,
 * so Clerk and API keys keep working.
 *
 * Each `cronly:<scope>` the grants allow offline now is a scope; ones allowed only online
 * (gates, step-up, use counts, require.online, gated catalog actions) are `dba.online_scopes`,
 * decided by DBA when a route needs one. `cronly:session` makes a device session: every scope
 * and SESSION routes, never ACCOUNT_SESSION ones. The credential id is the key id, so reads are
 * metered, holds count against the grant's monthly cap and queued retries re-check it.
 */
export async function authenticateDba(request, env) {
  if (!credentialFromRequest(request)) return null;
  const verifier = dbaVerifier(env);
  const auth = await verifyDbaRequest(verifier, request);
  const { payload, proof, confirmation } = auth;
  const status = payload.status.status_list;
  // Connector tokens (spec/credential.md §6d) are bearer tokens an AI client holds for an hour:
  // cronly takes them on its MCP endpoint only, where every tool call is a scoped API request.
  const connector = auth.kind === 'connector';
  assert(
    !connector || new URL(request.url).pathname === '/mcp',
    'connector_token_mcp_only',
    'devicebasedauth.org connector tokens are accepted only on /mcp',
    403
  );
  assert(!(await pushedDbaRevoked(env, status)), 'revoked', 'This devicebasedauth.org credential was revoked', 401);
  // The index names the account; the account's dba-authenticate must confirm it.
  const account = env.DBA_LINKS ? (await doRpc(env, 'DBA_LINKS', payload.acct, 'get')).account : null;
  assert(
    account,
    'account_not_linked',
    `Link devicebasedauth.org account ${payload.acct} to your cronly account first`,
    403,
    { dba_account: payload.acct }
  );
  // `net.client` address rules: CIDRs match CF-Connecting-IP inside decide; DNS names are
  // looked up first. Latency rules use the round trip a timed DPoP nonce measured (if any).
  const context = { request, proof, confirmation, resolved: await resolvedNames(env, payload) };
  const timed = await timing(env, auth, request);
  const { location, offline, online, challenges } = evaluateDbaScopes(verifier, payload, context, timed, connector);
  const service = payload.svc !== undefined && !connector;
  assertValidServiceToken(payload, auth, service, offline, online);
  // DBA never grants a connector cronly:session; should one carry it, it still opens no session.
  const session = !connector && offline.includes('session');
  await doRpc(env, 'ACCOUNTS', account, 'dba-authenticate', recordDbaAuthArgs(payload, status, { connector, service }));
  const dba = buildDbaPayload(payload, auth, { connector, service, session, online, timed });
  attachDbaHelpers(dba, { verifier, payload, location, context, timed, challenges, session });
  return {
    account,
    key_id: payload.cid,
    scopes: session ? [...USER_SCOPES] : offline.filter(scope => scope !== 'session'),
    session,
    ...(session ? { device_session: true } : {}),
    dba
  };
}
