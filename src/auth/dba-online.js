/**
 * Online decisions for devicebasedauth.org grants that only DBA can decide: step-up, gates,
 * `limits.uses`, `require.online`, and actions whose cronly.org catalog policy requires gates
 * (ported from hashbin's authorizeDbaOnline). Only the scope the route needs is asked for.
 *
 * DBA bills cronly.org for every decision, including denials, so the `dba_decision` price is
 * held from the caller (under the credential's monthly cap) before DBA is asked, charged once DBA
 * has decided, and released when it could not.
 */
import { PUBLIC, SESSION, ACCOUNT_SESSION, USER_SCOPES, canAccess } from '../utils/scopes.js';
import { DBA_NAMESPACE, dbaVerifier } from '../services/dba-issuer.js';
import { ApiError, readText } from '../utils/errors.js';
import { references } from '../services/templates.js';
import { doRpc } from '../rpc/rpc-client.js';
import { JOB_PREFIX } from '../services/job-patterns.js';

/** An allow that a person answered (step-up), not one by timeout or without gates. */
const steppedUp = result =>
  Array.isArray(result.gates) &&
  result.gates.some(gate => gate?.by === 'answer') &&
  !result.gates.some(gate => gate?.by === 'timeout');

/** The scope a route needs that this credential could get only online, or null. */
export function onlineScopeFor(auth, access) {
  return neededScope(auth, access, auth?.dba?.online_scopes || [], { allowAccount: true });
}
/** The scope a route needs that a timed DPoP challenge (`net.client.latency`) could open, or null. */
export function timedScopeFor(auth, access) {
  return neededScope(auth, access, auth?.dba?.timed_scopes || []);
}
/** The scope in `online` (scopes the credential could still get) that would open this route. */
function neededScope(auth, access, online, { allowAccount = false } = {}) {
  if (!online.length || access === PUBLIC) return null;
  if (access === ACCOUNT_SESSION) return allowAccount && online.includes('account') ? 'account' : null;
  if (access === SESSION) return !auth.session && online.includes('session') ? 'session' : null;
  const anyOf = Array.isArray(access) ? access : [access];
  if (anyOf.some(scope => auth.scopes?.includes(scope))) return null;
  return anyOf.find(scope => online.includes(scope)) || (online.includes('session') ? 'session' : null);
}

const JOB_NAME = /^[a-z0-9-]{1,64}$/;
/** List routes whose items are jobs: a resource-scoped grant gets them filtered, not refused. */
export function isJobList(route, url) {
  return route.handler === 'job-list' || (route.handler === 'runs' && !url.searchParams.get('job'));
}
/**
 * The resource a request acts on, for grants restricted by `resources`: `job:<name>` for the
 * routes on one job (definition, run, pause/resume, triggers) and for runs filtered to one job;
 * `action:<name>` for the routes on one action (definition, test) and its test history
 * (`?job=_test:<name>`); `job:<prefix>*` for a job list or unfiltered runs with `?prefix=`. Null
 * everywhere else, so resource-scoped grants reach nothing more.
 */
export function dbaResource(route, url) {
  if (isJobList(route, url)) {
    const prefix = url.searchParams.get('prefix');
    return prefix && JOB_PREFIX.test(prefix) ? `job:${prefix}*` : null;
  }
  if (route.path.startsWith('/api/jobs/:name')) return named('job', route.params?.name);
  if (route.path.startsWith('/api/actions/:name')) return named('action', route.params?.name);
  return route.handler === 'runs' ? historyResource(url.searchParams.get('job')) : null;
}
const named = (type, name) => typeof name === 'string' && JOB_NAME.test(name) ? `${type}:${name}` : null;
/** A run history's resource: `_test:<action>` is that action's test history, anything else a job's. */
const historyResource = job => typeof job === 'string' && job.startsWith('_test:') ? named('action', job.slice('_test:'.length)) : named('job', job);

/**
 * Every resource a request acts on; a resource-scoped grant must allow each. A run's details act
 * on the run's job (or tested action), looked up first; a run that does not exist acts on
 * nothing, so the caller learns no more than for a run outside its grant. Saving a job also acts
 * on the action it names: jobs refer to actions by name, and a grant on `job:pages--*` alone
 * must not point a job at an account action it was not given (one using secrets, say).
 */
async function dbaResources(request, env, auth, route) {
  if (route.handler === 'run-detail') {
    let job;
    try {
      ({ job } = await doRpc(env, 'ACCOUNTS', auth.account, 'run-route', { id: route.params.id }));
    } catch (error) {
      if (error.code === 'not_found') return [];
      throw error;
    }
    const resource = historyResource(job);
    return resource ? [resource] : [];
  }
  const resource = dbaResource(route, new URL(request.url));
  if (!resource) return [];
  if (route.handler === 'definitions' && route.kind === 'jobs' && request.method === 'PUT') {
    const action = named('action', (await requestJson(request))?.action);
    // Without a valid action name the job is invalid anyway; nothing is granted for it.
    return action ? [resource, action] : [];
  }
  return [resource];
}
/** The JSON body of a request, read from a copy so the handler still reads the original. */
async function requestJson(request) {
  try {
    return JSON.parse(await readText(request.clone()));
  } catch {
    return null;
  }
}
/**
 * Actions saved through a grant limited to resources may not reach account data the grant was
 * not given: they must be HTTP actions (JavaScript actions receive every account variable and
 * secret) that use no `{{var.…}}` or `{{secret.…}}` (an app chooses where the request goes).
 */
async function assertScopedAction(request, route) {
  if (!(route.handler === 'definitions' && route.kind === 'actions' && request.method === 'PUT')) return;
  const value = await requestJson(request);
  const refused = message => new ApiError(403, 'resource_scoped_action', `Actions saved with a grant limited to resources ${message}`);
  if (!value || typeof value !== 'object' || !(value.type === undefined || value.type === 'http')) throw refused('must be HTTP actions');
  let refs;
  try {
    refs = references([value.url, value.headers, value.body]);
  } catch {
    return;
  }
  if (refs.some(ref => ref.type === 'var' || ref.type === 'secret')) throw refused('cannot use variables or secrets');
}
const routeScopes = route => (Array.isArray(route.access) ? route.access : [route.access]).filter(scope => USER_SCOPES.includes(scope));

/**
 * The job name patterns (`pages--*`) a credential's resource-scoped grants allow for `scope`
 * offline: each `job:` pattern its grants name, decided as a resource with the grant's other
 * constraints. Empty when none applies.
 */
export function dbaJobPatterns(auth, scope) {
  if (!auth?.dba?.decide || !auth.dba.patterns) return [];
  return auth.dba.patterns.filter(pattern => pattern.startsWith('job:') && auth.dba.decide(scope, pattern).allow).map(pattern => pattern.slice('job:'.length));
}

/**
 * What a caller may see for a quote, decided offline only (quotes are free, so they never buy a
 * DBA decision): `{ patterns: null }` for every job, or the job patterns a resource-scoped grant
 * allows. With `job`, that job must be allowed. Throws 403 `insufficient_scope` otherwise.
 * @param {any} auth
 * @param {string[]} scopes
 * @param {{ job?: string | null, prefix?: string | null }} [options]
 */
export function quoteView(auth, scopes, { job, prefix } = {}) {
  if (canAccess(auth, scopes)) return { prefix, patterns: null };
  const allows = resource => scopes.some(scope => auth?.dba?.decide?.(scope, resource).allow);
  if (job ? JOB_NAME.test(job) && allows(`job:${job}`) : prefix && JOB_PREFIX.test(prefix) && allows(`job:${prefix}*`)) return { prefix, patterns: null };
  const patterns = job ? [] : [...new Set(scopes.flatMap(scope => dbaJobPatterns(auth, scope)))];
  if (!patterns.length) throw new ApiError(403, 'insufficient_scope', `${scopes.join(' or ')} scope required`);
  return { prefix, patterns };
}

function authorizeJobListOffline(auth, route) {
  // A list the prefix alone does not open shows what the grants' own patterns allow offline
  // (narrowed to `?prefix=` by the handler), so `?prefix=pages-` under `job:pages--*` is not refused.
  for (const scope of routeScopes(route)) {
    const patterns = dbaJobPatterns(auth, scope);
    if (patterns.length) {
      auth.scopes = [...auth.scopes, scope];
      auth.job_patterns = patterns;
      return true;
    }
  }
  return false;
}

async function decideResourcesOnline(request, env, auth, online, resources) {
  let charged = 0;
  for (const [index, result] of online.results.entries()) {
    if (result.allow) continue;
    // A refusal reports every decision this request bought, not only its own.
    try {
      charged += await decideOnline(request, env, auth, online.scope, resources[index]);
    } catch (error) {
      if (charged && error.details) {
        error.details.cost_microdollars = (error.details.cost_microdollars || 0) + charged;
      }
      throw error;
    }
  }
  return charged;
}

/**
 * Authorize a devicebasedauth.org credential for a route its unrestricted offline grants do not
 * cover, cheapest first: grants restricted to the route's resources, decided offline (free); for
 * a job list its `?prefix=` does not open, the jobs its resource-scoped grants allow offline; a grant only
 * DBA can decide (`online_scopes`); then resource-restricted grants only DBA can decide, one
 * billed decision per resource that needs one. An allowed scope is added to `auth` for this
 * request, and a list allowed through resources sets `auth.job_patterns`, which its handler
 * filters by. Returns the µ$ charged; throws as `authorizeDbaOnline` does. Leaves `auth`
 * unchanged when nothing applies.
 */
export async function authorizeDba(request, env, auth, route) {
  if (canAccess(auth, route.access)) return 0;
  const list = isJobList(route, new URL(request.url));
  const resources = auth.dba.decide ? await dbaResources(request, env, auth, route) : [];
  const decisions = resources.length
    ? routeScopes(route).map(scope => ({
        scope,
        results: resources.map(resource => auth.dba.decide(scope, resource))
      }))
    : [];
  const allow = scope => {
    auth.scopes = [...auth.scopes, scope];
    if (list) auth.job_patterns = resources.map(resource => resource.slice('job:'.length));
  };
  const offline = decisions.find(decision => decision.results.every(result => result.allow));
  if (offline) {
    await assertScopedAction(request, route);
    allow(offline.scope);
    return 0;
  }
  if (list && authorizeJobListOffline(auth, route)) return 0;
  // A timed challenge is free to answer, so it goes before any billed online decision.
  const timed = timedScopeFor(auth, route.access);
  if (timed) await challengeRtt(auth, timed);
  if (onlineScopeFor(auth, route.access)) return authorizeDbaOnline(request, env, auth, route.access);
  const online = decisions.find(decision => decision.results.every(result => result.allow || result.online_required));
  if (!online) return 0;
  await assertScopedAction(request, route);
  const charged = await decideResourcesOnline(request, env, auth, online, resources);
  allow(online.scope);
  auth.dba.online_scopes = [];
  return charged;
}

/**
 * Ask DBA for the scope this route needs, if the credential could get it only online. On an
 * allow the scope (or the device session) is added to `auth`. Returns the µ$ charged; throws
 * 403 `gate_pending` (with DBA's `gate_request`) until the grant's gates settle, 403 `dba_denied`
 * when DBA refuses, and 403 `online_required` when cronly has no DBA_API_KEY.
 */
export async function authorizeDbaOnline(request, env, auth, access) {
  const scope = onlineScopeFor(auth, access);
  if (!scope) return 0;
  const charged = await decideOnline(request, env, auth, scope);
  if (scope === 'account') {
    Object.assign(auth, { session: true, device_session: false, account_session: true, scopes: [...USER_SCOPES] });
    auth.dba.online_scopes = [];
  } else if (scope === 'session') {
    Object.assign(auth, { session: true, device_session: true, scopes: [...USER_SCOPES] });
    auth.dba.online_scopes = auth.dba.online_scopes.filter(s => s === 'account');
  } else {
    auth.scopes = [...auth.scopes, scope];
    auth.dba.online_scopes = [];
  }
  return charged;
}

/**
 * Answer with a timed DPoP nonce (RFC 9449 §8, DBA B10 N2): the device retries at once with a
 * proof carrying it, and cronly takes the round trip as its latency. DBA's CLI and browser SDK
 * do this by themselves. Each answered challenge adds one `dbaRequest` to the request that passes.
 */
async function challengeRtt(auth, scope) {
  const { nonce, rtt } = await auth.dba.challenge(scope);
  // `rtt.samples_left` is how DBA's SDK tells a timed nonce (answer at once, use once) from a plain one.
  const error = new ApiError(
    401,
    'use_dpop_nonce',
    'This devicebasedauth.org grant limits round-trip time; retry at once with a DPoP proof carrying the DPoP-Nonce',
    { dpop_nonce: nonce, rtt }
  );
  error.headers = { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce", algs="ES256"', 'DPoP-Nonce': nonce };
  throw error;
}

/** One billed online decision of `scope` (on `resource`, if any); returns the µ$ charged on an allow, else throws. */
async function decideOnline(request, env, auth, scope, resource) {
  const action = `${DBA_NAMESPACE}:${scope}`;
  // Dry runs are free and change nothing, so they never buy a decision; they also must not
  // reveal anything the grant's gates have not approved.
  if (new URL(request.url).searchParams.get('dry_run') === '1') {
    throw new ApiError(
      403,
      'online_decision_required',
      `${action} needs a devicebasedauth.org decision, which dry runs do not make; send the request without dry_run`
    );
  }
  if (!env.DBA_API_KEY) {
    throw new ApiError(
      403,
      'online_required',
      `This devicebasedauth.org grant for ${action} needs an online check, which cronly.org has not enabled`
    );
  }
  const id = `dba-decision:${crypto.randomUUID()}`;
  const { amount } = await doRpc(env, 'ACCOUNTS', auth.account, 'reserve-dba-decision', { id, key_id: auth.key_id });
  let result;
  try {
    result = await dbaVerifier(env).verifyOnline(request, { action, ...(resource ? { resource } : {}) });
  } catch {
    await doRpc(env, 'ACCOUNTS', auth.account, 'settle', { id, actual: 0 });
    throw new ApiError(503, 'dba_unavailable', 'Could not reach devicebasedauth.org for an online check');
  }
  // DBA decided (and billed cronly) only when it allowed (200), refused the action (403) or the
  // credential (401). Anything else, including 429, 5xx and its 402 (reported as 503), is no decision.
  const decided = [200, 401, 403].includes(result.status);
  const charged = (await doRpc(env, 'ACCOUNTS', auth.account, 'settle', { id, actual: decided ? amount : 0 })).charged;
  const details = { cost_microdollars: charged };
  if (result.allow) {
    if (scope === 'account' && !steppedUp(result)) {
      throw new ApiError(
        403,
        'step_up_not_granted',
        'cronly:account needs the owner to approve on another device (require.step_up); this grant was allowed without it',
        details
      );
    }
    return charged;
  }
  if (result.code === 'gate_pending') {
    throw new ApiError(
      403,
      'gate_pending',
      "Waiting for this grant's gates to approve; retry with a fresh proof",
      { ...details, gate_request: result.gate_request }
    );
  }
  if (!decided) throw new ApiError(503, 'dba_unavailable', 'devicebasedauth.org could not decide', { ...details, dba_code: result.code });
  if (result.status === 401) {
    throw new ApiError(
      401,
      'invalid_auth',
      result.message || 'devicebasedauth.org refused the credential',
      { ...details, dba_code: result.code }
    );
  }
  throw new ApiError(
    403,
    'dba_denied',
    `devicebasedauth.org did not allow ${action}`,
    { ...details, dba_code: result.code || 'forbidden', reasons: result.reasons || [] }
  );
}
