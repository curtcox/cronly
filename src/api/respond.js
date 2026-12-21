import { authorizeDba } from '../auth/dba-online.js';
import { dbaPreflight } from '../auth/dba-cors.js';
import { authenticate } from '../auth/middleware.js';
import { doRpc } from '../rpc/rpc-client.js';
import { refuseSensitiveToAgents } from '../services/agent-traffic.js';
import { JOB_PREFIX } from '../services/job-patterns.js';
import { topupUrl } from '../services/tally-client.js';
import { assert, errorResponse } from '../utils/errors.js';
import { moneyHeaders, quoteAliases } from '../utils/money-response.js';
import { PUBLIC, canAccess } from '../utils/scopes.js';
import { resourceMetadataUrl } from './mcp.js';
import { matchRoute } from './routes.js';

const hookHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'X-Cost-Microdollars, X-Balance-Microdollars'
};

async function admitRequest(request, env, path) {
  const limited =
    path.startsWith('/api/') ||
    path.startsWith('/webhooks/') ||
    path.startsWith('/hook/') ||
    path === '/.well-known/devicebasedauth.json' ||
    path === '/mcp';
  if (env.PUBLIC_LIMITER && limited) {
    const key = request.headers.get('CF-Connecting-IP') || 'local';
    const result = await env.PUBLIC_LIMITER.limit({ key });
    assert(result.success, 'rate_limited', 'Request rate exceeded', 429);
  }
  const idempotency = request.headers.get('Idempotency-Key');
  assert(
    !idempotency || idempotency.length <= 128,
    'invalid_idempotency_key',
    'Idempotency-Key must be at most 128 characters'
  );
  const preflight = dbaPreflight(request, path);
  if (preflight) return preflight;
  if (path.startsWith('/hook/') && request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key'
      }
    });
  }
}

function fetchAsset(request, assets, path) {
  // Resolve directory indexes internally so public docs URLs stay stable.
  const assetUrl = new URL(request.url);
  if (path.endsWith('/')) assetUrl.pathname += 'index.html';
  // The DBA redirect URI is extensionless; the workspace handles the callback.
  if (path === '/auth/dba/callback') assetUrl.pathname = '/app.html';
  return assets.fetch(new Request(assetUrl, request));
}

function assertValidUnfilteredRuns(params) {
  assert(params.get('cursor') === null, 'invalid_cursor', 'Filter by job to page retained runs');
  const prefix = params.get('prefix');
  assert(
    prefix === null || JOB_PREFIX.test(prefix),
    'invalid_prefix',
    'prefix must be 1–64 lowercase letters, numbers or hyphens'
  );
}

async function meterRead(request, env, auth, route, readQuote) {
  if (route.handler === 'dba-summary') {
    return doRpc(env, 'ACCOUNTS', auth.account, 'meter-summary', {
      id: `read:${crypto.randomUUID()}`,
      key_id: auth.key_id,
      service: auth.dba?.service === 'joined-view',
      dba: auth.dba?.verifications || !!auth.dba,
      dry_run: !!readQuote
    });
  }
  if (!auth || request.method !== 'GET') return { quote_microdollars: 0, cost_microdollars: 0 };

  const params = new URL(request.url).searchParams;
  const unfilteredRuns = route.handler === 'runs' && !params.get('job');
  if (auth.session ? !unfilteredRuns : !auth.key_id) return { quote_microdollars: 0, cost_microdollars: 0 };
  if (unfilteredRuns) assertValidUnfilteredRuns(params);

  const metered = await doRpc(env, 'ACCOUNTS', auth.account, 'meter-read', {
    id: `read:${crypto.randomUUID()}`,
    key_id: auth.key_id,
    resource: route.handler === 'runs' ? 'runs' : null,
    job: params.get('job'),
    prefix: params.get('prefix') || undefined,
    patterns: auth.job_patterns,
    dry_run: !!readQuote,
    ...(auth.dba ? { dba: auth.dba.verifications || true } : {})
  });
  auth.read_names = metered.names;
  return metered;
}

function operationResponse(request, path, route, data, balance, auth, cost) {
  const params = new URL(request.url).searchParams;
  if (route.handler === 'runs' && params.get('format') === 'ndjson') {
    return new Response(data.items.map(item => JSON.stringify(item)).join('\n') + '\n', {
      headers: {
        'content-type': 'application/x-ndjson',
        'X-Next-Before': String(data.next_before || ''),
        'X-Next-Cursor': data.next_cursor || '',
        'X-Cost-Microdollars': String(cost),
        'X-Balance-Microdollars': String(balance.balance_microdollars)
      }
    });
  }
  const operation = route.handler === 'quote' ? params.get('op') : route.handler;
  const quote = params.get('dry_run') === '1' || route.handler === 'quote';
  const result = {
    balance_microdollars: balance.balance_microdollars,
    ...data,
    cost_microdollars: cost + (Number.isSafeInteger(data?.cost_microdollars) ? data.cost_microdollars : 0),
    ...(quote ? quoteAliases(data, operation, auth ? balance : undefined) : {})
  };
  const headers = { ...moneyHeaders(result), ...(path.startsWith('/hook/') ? hookHeaders : {}) };
  return Response.json(result, { headers });
}

async function failedResponse(error, request, env, path, auth, cost) {
  let balance;
  if (auth) {
    try {
      const account = await doRpc(
        env,
        'ACCOUNTS',
        auth.account,
        path === '/api/dba/summary' ? 'dba-summary' : 'account'
      );
      balance = account.balance_microdollars;
    } catch {
      /* Preserve the original failure. */
    }
  }
  error.details = {
    ...error.details,
    cost_microdollars:
      cost + (Number.isSafeInteger(error.details?.cost_microdollars) ? error.details.cost_microdollars : 0),
    balance_microdollars: error.details?.balance_microdollars ?? balance
  };
  if (['insufficient_balance', 'dba_link_required'].includes(error.code)) {
    error.details.topup_url = topupUrl(env);
    error.details.deposit_url = error.details.topup_url;
  }
  const response = errorResponse(error);
  const headers = { ...moneyHeaders(error.details), ...(path.startsWith('/hook/') ? hookHeaders : {}) };
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  // MCP clients use the resource metadata to find the authorization server.
  if (response.status === 401 && path === '/mcp' && !response.headers.has('WWW-Authenticate')) {
    const invalid = request.headers.get('Authorization') ? ', error="invalid_token"' : '';
    response.headers.set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl(env)}"${invalid}`);
  }
  return response;
}

async function authorizeRoute(request, env, route, context) {
  refuseSensitiveToAgents(route, request);
  const auth = route.access === PUBLIC ? null : await authenticate(request, env);
  if (auth?.dba && !canAccess(auth, route.access)) {
    context.cost += await authorizeDba(request, env, auth, route);
  }
  assert(canAccess(auth, route.access), 'insufficient_scope', 'Credential does not allow this operation', 403);
  return auth;
}

async function readQuoteResponse(env, auth, route, quotedRead) {
  const balance = await doRpc(env, 'ACCOUNTS', auth.account, 'dba-summary');
  const result = { dry_run: true, ...quotedRead, ...quoteAliases(quotedRead, route.handler, balance) };
  return Response.json(result, { headers: moneyHeaders(result) });
}

/** Authorize and meter API requests before dispatching their declared handlers. */
export async function respond(request, env, path, fetch) {
  const context = { cost: 0, fetch };
  let auth = null;
  try {
    const early = await admitRequest(request, env, path);
    if (early) return early;
    const route = matchRoute(request.method, path);
    if (!route && !path.startsWith('/api/') && env.ASSETS && request.method === 'GET') {
      return fetchAsset(request, env.ASSETS, path);
    }
    assert(route, 'not_found', 'Not found', 404);
    auth = await authorizeRoute(request, env, route, context);

    // Protocol routes own their responses. MCP tool requests reenter ordinary metering.
    if (/** @type {any} */ (route).rawResponse) return await route.dispatch(route, request, env, auth, context);
    if (auth) await doRpc(env, 'ACCOUNTS', auth.account, 'rate-limit', { id: 'api', limit: 120 });
    const readQuote = Boolean(auth && request.method === 'GET' && new URL(request.url).searchParams.get('dry_run') === '1');
    const quotedRead = await meterRead(request, env, auth, route, readQuote);
    context.cost += quotedRead.cost_microdollars;
    if (readQuote) return readQuoteResponse(env, auth, route, quotedRead);

    const data = await route.dispatch(route, request, env, auth);
    const balance =
      route.handler === 'dba-summary' ? data : auth ? await doRpc(env, 'ACCOUNTS', auth.account, 'account') : {};
    return operationResponse(request, path, route, data, balance, auth, context.cost);
  } catch (error) {
    return failedResponse(error, request, env, path, auth, context.cost);
  }
}
