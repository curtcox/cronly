import { resourceMetadataUrl } from './api/mcp.js';
import { matchRoute } from './api/routes.js';
import { authorizeDba } from './auth/dba-online.js';
import { dbaPreflight, withDbaCors } from './auth/dba-cors.js';
import { PUBLIC, canAccess } from './utils/scopes.js';
import { authenticate } from './auth/middleware.js';
import { topupUrl } from './services/tally-client.js';
import { consume } from './executor/consumer.js';
import { consumeJobMaintenance } from './executor/job-maintenance.js';
import { refuseSensitiveToAgents } from './services/agent-traffic.js';
import { runCostMonitor } from './services/cost-monitor.js';
import { deliverSiteEvent } from './executor/site-event-delivery.js';
import { assert, errorResponse } from './utils/errors.js';
import { moneyHeaders, quoteAliases } from './utils/money-response.js';
import { doRpc } from './rpc/rpc-client.js';

export { API_ROUTES, matchRoute } from './api/routes.js';
export { DomainProofDO } from './durable-objects/domain-proof-do.js';
export { SafetyDO } from './durable-objects/safety-do.js';
export { AccountDO } from './durable-objects/account-do.js';
export { JobDO } from './durable-objects/job-do.js';
export { DbaLinkDO } from './durable-objects/dba-link-do.js';
export { DbaRevocationsDO } from './durable-objects/dba-revocations-do.js';
export { ReplayCacheDO as DbaReplayCacheDO } from './vendor/devicebasedauth/replay-do.js';

const urlOperation = (request, route) => route.handler === 'quote' ? new URL(request.url).searchParams.get('op') : route.handler;
/** Main Worker: access checks happen before every handler. */
const worker = {
  async scheduled(_event, env, ctx) { ctx.waitUntil(runCostMonitor(env)); },
  async queue(batch, env, ctx) {
    for (const message of batch.messages) { try { if (message.body.kind === 'job-maintenance') await consumeJobMaintenance(message, env); else if (message.body.kind === 'site-event') await deliverSiteEvent(message, env); else await consume(message, env, ctx); } catch (error) { console.error('Queue operation failed', error.code || 'internal_error'); message.retry(); } }
  },
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    return withDbaCors(request, path, await worker.respond(request, env, path));
  },
  async respond(request, env, path) {
    const context = { cost: 0, fetch: worker.fetch };
    let auth = null;
    try {
      if (env.PUBLIC_LIMITER && (path.startsWith('/api/') || path.startsWith('/webhooks/') || path.startsWith('/hook/') || path === '/.well-known/devicebasedauth.json' || path === '/mcp')) { const limit = await env.PUBLIC_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'local' }); assert(limit.success, 'rate_limited', 'Request rate exceeded', 429); }
      const idempotency = request.headers.get('Idempotency-Key'); assert(!idempotency || idempotency.length <= 128, 'invalid_idempotency_key', 'Idempotency-Key must be at most 128 characters');
      const preflight = dbaPreflight(request, path); if (preflight) return preflight;
      if (path.startsWith('/hook/') && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key', 'Access-Control-Max-Age': '86400' } });
      const route = matchRoute(request.method, path);
      if (!route && !path.startsWith('/api/') && env.ASSETS && request.method === 'GET') {
        // Explicit HTML handling avoids canonical redirects; resolve directory
        // indexes internally so the home page and docs retain their public URLs.
        const assetUrl = new URL(request.url);
        if (path.endsWith('/')) assetUrl.pathname += 'index.html';
        // The registered devicebasedauth.org redirect URI is extensionless; the workspace handles it.
        if (path === '/auth/dba/callback') assetUrl.pathname = '/app.html';
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }
      assert(route, 'not_found', 'Not found', 404);
      // Sensitive routes stay with the person, never an agent browser (DBA B17 VX13).
      refuseSensitiveToAgents(route, request);
      auth = route.access === PUBLIC ? null : await authenticate(request, env);
      // Resource-scoped grants (job:<name>) and grants only devicebasedauth.org can decide (billed) come next.
      if (auth?.dba && !canAccess(auth, route.access)) context.cost += await authorizeDba(request, env, auth, route);
      assert(canAccess(auth, route.access), 'insufficient_scope', 'Credential does not allow this operation', 403);
      // Protocol routes own their responses. MCP tool requests reenter the ordinary metering path.
      if (route.rawResponse) return await route.dispatch(route, request, env, auth, context);
      if (auth) await doRpc(env, 'ACCOUNTS', auth.account, 'rate-limit', { id: 'api', limit: 120 });
      const readQuote = auth && request.method === 'GET' && new URL(request.url).searchParams.get('dry_run') === '1';
      let quotedRead = { quote_microdollars: 0, cost_microdollars: 0 };
      if (route.handler === 'dba-summary') {
        const metered = await doRpc(env, 'ACCOUNTS', auth.account, 'meter-summary', { id: `read:${crypto.randomUUID()}`, key_id: auth.key_id, service: auth.dba?.service === 'joined-view', dba: auth.dba?.verifications || !!auth.dba, dry_run: !!readQuote });
        context.cost += metered.cost_microdollars; quotedRead = metered;
      } else if (auth?.key_id && request.method === 'GET') {
        const metered = await doRpc(env, 'ACCOUNTS', auth.account, 'meter-read', { id: `read:${crypto.randomUUID()}`, key_id: auth.key_id, resource: route.handler === 'runs' ? 'runs' : null, job: new URL(request.url).searchParams.get('job'), prefix: new URL(request.url).searchParams.get('prefix') || undefined, patterns: auth.job_patterns, dry_run: !!readQuote, ...(auth.dba ? { dba: auth.dba.verifications || true } : {}) }); context.cost += metered.cost_microdollars; auth.read_names = metered.names; quotedRead = metered;
      }
      if (readQuote) {
        const balance = await doRpc(env, 'ACCOUNTS', auth.account, 'dba-summary');
        const result = { dry_run: true, ...quotedRead, ...quoteAliases(quotedRead, route.handler, balance) };
        return Response.json(result, { headers: moneyHeaders(result) });
      }
      const data = await route.dispatch(route, request, env, auth);
      const balance = route.handler === 'dba-summary' ? data : auth ? await doRpc(env, 'ACCOUNTS', auth.account, 'account') : {};
      if (route.handler === 'runs' && new URL(request.url).searchParams.get('format') === 'ndjson') return new Response(data.items.map(item => JSON.stringify(item)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson', 'X-Next-Before': String(data.next_before || ''), 'X-Next-Cursor': data.next_cursor || '', 'X-Cost-Microdollars': String(context.cost), 'X-Balance-Microdollars': String(balance.balance_microdollars) } });
      const result = { balance_microdollars: balance.balance_microdollars, ...data, cost_microdollars: context.cost + (Number.isSafeInteger(data?.cost_microdollars) ? data.cost_microdollars : 0), ...((new URL(request.url).searchParams.get('dry_run') === '1' || route.handler === 'quote') ? quoteAliases(data, urlOperation(request, route), auth ? balance : undefined) : {}) };
      return Response.json(result, { headers: { ...moneyHeaders(result), ...(path.startsWith('/hook/') ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Cost-Microdollars, X-Balance-Microdollars' } : {}) } });
    } catch (error) {
      let balance; if (auth) { try { balance = (await doRpc(env, 'ACCOUNTS', auth.account, path === '/api/dba/summary' ? 'dba-summary' : 'account')).balance_microdollars; } catch { /* Preserve the original failure. */ } }
      error.details = { ...error.details, cost_microdollars: context.cost + (Number.isSafeInteger(error.details?.cost_microdollars) ? error.details.cost_microdollars : 0), balance_microdollars: error.details?.balance_microdollars ?? balance };
      // Money is added in tally; deposit_url stays as an alias of topup_url (DBA spec/conventions.md).
      if (['insufficient_balance', 'dba_link_required'].includes(error.code)) { error.details.topup_url = topupUrl(env); error.details.deposit_url = error.details.topup_url; }
      const response = errorResponse(error);
      for (const [name, value] of Object.entries(moneyHeaders(error.details))) response.headers.set(name, value);
      if (new URL(request.url).pathname.startsWith('/hook/')) { response.headers.set('Access-Control-Allow-Origin', '*'); response.headers.set('Access-Control-Expose-Headers', 'X-Cost-Microdollars, X-Balance-Microdollars'); }
      // AI clients discover devicebasedauth.org (their authorization server) from this (RFC 9728 §5.1).
      if (response.status === 401 && path === '/mcp' && !response.headers.has('WWW-Authenticate')) response.headers.set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl(env)}"${request.headers.get('Authorization') ? ', error="invalid_token"' : ''}`);
      return response; }
  }
};

export default worker;
