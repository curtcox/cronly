import { domainProof } from './api/domain-proof.js';
import { audienceSetup } from './api/audience-setup.js';
export { DomainProofDO } from './api/domain-proof.js';
import { jobAccess } from './api/job-access.js';
import { moneyHeaders, quoteAliases } from './utils/money-response.js';
import { devFund, topupUrl } from './durable-objects/tally.js';
import { consumeJobMaintenance } from './executor/job-maintenance.js';
import { isDbaKeyId } from './durable-objects/dba-account.js';
import { summaryCredentialIds } from './services/summary-credentials.js';
import { worstCaseCost } from './utils/cost-policy.js';
import { OPERATIONS, operationRule } from './utils/operation-registry.js';
import { runCostMonitor } from './services/cost-monitor.js';
import { openapi } from './services/openapi.js';
import { prose, applyProposal } from './api/prose.js';
import { proseAccess } from './api/prose-access.js';
import { putConfig } from './api/config.js';
import { mcp, protectedResourceMetadata, resourceMetadataUrl } from './api/mcp.js';
import { reports } from './api/reporting.js';
import { hook, triggers } from './auth/triggers.js';
import { runJob, toggleJob, testAction, adoptJob } from './api/jobs.js';
import { oneShotsApi } from './api/one-shots.js';
import { consume } from './executor/consumer.js';
import { rotateSecret } from './executor/rotate-secret.js';
import { definitions, keys } from './api/definitions.js';
import { clerkWebhook } from './auth/clerk-webhook.js';
import { dbaLink } from './api/dba.js';
import { accountLifecycle } from './api/account-lifecycle.js';
import { dbaEvent } from './api/dba-events.js';
import { dbaLeakedKeys } from './api/dba-leaked-keys.js';
import { authorizeDba, quoteView } from './auth/dba-online.js';
import { visibleJobs } from './auth/job-patterns.js';
import { dbaIssuer } from './auth/dba.js';
import { dbaPreflight, withDbaCors } from './auth/dba-cors.js';
import { explainCron } from './services/cron.js';
import { PUBLIC, SESSION, ACCOUNT_SESSION, USER_SCOPES, canAccess } from './auth/scopes.js';
import { authenticate, forwardAuth } from './auth/middleware.js';
import { errorResponse, assert, readJson } from './utils/errors.js';
import { rpc } from './utils/rpc.js';
import { price, PRICES } from './utils/pricing.js';
import { refuseSensitiveToAgents } from './services/agent-traffic.js';
import { siteEventJwksResponse } from './services/site-events.js';
import { deliverSiteEvent } from './services/site-event-producer.js';
export { SafetyDO } from './durable-objects/safety-do.js';
export { AccountDO } from './durable-objects/account-do.js';
export { JobDO } from './durable-objects/job-do.js';
export { DbaLinkDO } from './durable-objects/dba-link-do.js';
export { DbaRevocationsDO } from './durable-objects/dba-revocations-do.js';
export { ReplayCacheDO as DbaReplayCacheDO } from './vendor/devicebasedauth/replay-do.js';

// Routes are the sole dispatch source: an undeclared endpoint cannot execute.
export const API_ROUTES = [
  { method: 'GET', path: '/openapi.json', access: PUBLIC, handler: 'openapi' },
  { method: 'GET', path: '/api/public/config', access: PUBLIC, handler: 'public-config' },
  // The publishing handler checks its dedicated operator credential.
  { method: 'GET', path: '/api/dba/domain-proof', access: PUBLIC, handler: 'domain-proof' },
  { method: 'PUT', path: '/api/dba/domain-proof', access: PUBLIC, handler: 'domain-proof' },
  { method: 'DELETE', path: '/api/dba/domain-proof', access: PUBLIC, handler: 'domain-proof' },
  { method: 'GET', path: '/.well-known/devicebasedauth.json', access: PUBLIC, handler: 'domain-proof' },
  { method: 'GET', path: '/.well-known/dba-audience.json', access: PUBLIC, handler: 'audience-setup' },
  { method: 'GET', path: '/.well-known/dba-site.json', access: PUBLIC, handler: 'site-discovery' },
  // Public halves of cronly's own site-event keys (DBA B11 J7); empty until SITE_EVENT_KEYS is set.
  { method: 'GET', path: '/.well-known/jwks.json', access: PUBLIC, handler: 'site-event-jwks' },
  { method: 'GET', path: '/health', access: PUBLIC, handler: 'health' },
  // RFC 9728 metadata for /mcp: AI clients get connector tokens from devicebasedauth.org (B4, DBA B17 VX6/AN2).
  ...['', '/mcp'].map(suffix => ({ method: 'GET', path: `/.well-known/oauth-protected-resource${suffix}`, access: PUBLIC, handler: 'oauth-resource' })),
  ...['upcoming', 'projection', 'costs', 'runs'].map(handler => ({ method: 'GET', path: `/api/${handler}`, access: 'read', handler })),
  { method: 'GET', path: '/api/runs/:id', access: 'read', handler: 'run-detail' },
  { method: 'GET', path: '/api/jobs', access: 'read', handler: 'job-list' },
  { method: 'GET', path: '/api/prose/access', access: 'read', handler: 'prose-access-status' },
  { method: 'POST', path: '/api/prose/access', access: 'change', handler: 'prose-access-start' },
  { method: 'DELETE', path: '/api/prose/access', access: 'change', handler: 'prose-access-remove' },
  ...['finish', 'renew'].map(operation => ({ method: 'POST', path: `/api/prose/access/${operation}`, access: 'change', handler: `prose-access-${operation}` })),
  { method: 'POST', path: '/api/prose/:mode', access: 'prose', handler: 'prose' },
  { method: 'POST', path: '/api/changes/:id/apply', access: 'change', handler: 'apply-proposal' },
  { method: 'PUT', path: '/api/config', access: 'change', handler: 'config-write' },
  ...['GET', 'POST'].map(method => ({ method, path: '/mcp', access: USER_SCOPES, handler: 'mcp' })),
  { method: 'GET', path: '/api/config', access: 'read', handler: 'config-read' },
  { method: 'GET', path: '/api/dba/summary', access: ['account:read', 'read'], handler: 'dba-summary' },
  { method: 'GET', path: '/api/account', access: 'read', handler: 'account' },
  // The owner's own data, and closing the account (DBA B11 J8; account sessions only).
  { method: 'GET', path: '/api/account/export', access: ACCOUNT_SESSION, handler: 'account-export' },
  { method: 'DELETE', path: '/api/account', access: ACCOUNT_SESSION, handler: 'account-close' },
  { method: 'GET', path: '/api/quote', access: PUBLIC, handler: 'quote' },
  // Local development: funds the account in a local tally (money itself lives in tally).
  { method: 'POST', path: '/api/dev/deposit', access: SESSION, handler: 'dev-deposit' },
  { method: 'POST', path: '/webhooks/clerk', access: PUBLIC, handler: 'clerk-webhook' },
  { method: 'GET', path: '/api/audit', access: 'read', handler: 'audit' },
  ...['GET', 'POST'].map(method => ({ method, path: '/api/jobs/:name/triggers', access: method === 'GET' ? 'read' : 'change', handler: 'triggers' })),
  { method: 'DELETE', path: '/api/jobs/:name/triggers/:id', access: 'change', handler: 'triggers' },
  ...['GET', 'POST'].map(method => ({ method, path: '/hook/:token', access: PUBLIC, handler: 'hook' })),
  ...['pause', 'resume'].map(op => ({ method: 'POST', path: `/api/jobs/:name/${op}`, access: 'change', handler: `${op}-job` })),
  { method: 'POST', path: '/api/actions/:name/test', access: 'run', handler: 'test-action' },
  { method: 'GET', path: '/api/job-keys', access: 'secrets:write', handler: 'job-access-keys' },
  { method: 'GET', path: '/api/jobs/:name/dba', access: 'read', handler: 'job-access-status' },
  { method: 'POST', path: '/api/jobs/:name/dba', access: 'change', handler: 'job-access-start' },
  { method: 'DELETE', path: '/api/jobs/:name/dba', access: 'change', handler: 'job-access-remove' },
  ...['finish', 'renew', 'rotate'].map(operation => ({ method: 'POST', path: `/api/jobs/:name/dba/${operation}`, access: operation === 'rotate' ? 'secrets:write' : 'change', handler: `job-access-${operation}` })),
  { method: 'POST', path: '/api/jobs/:name/adopt', access: ACCOUNT_SESSION, handler: 'adopt-job' },
  { method: 'POST', path: '/api/jobs/:name/run', access: 'run', handler: 'run-job' },
  { method: 'POST', path: '/api/jobs/:name/once', access: 'run', handler: 'one-shots' },
  { method: 'GET', path: '/api/jobs/:name/once', access: 'read', handler: 'one-shots' },
  { method: 'GET', path: '/api/jobs/:name/once/:id', access: 'read', handler: 'one-shots' },
  { method: 'DELETE', path: '/api/jobs/:name/once/:id', access: 'run', handler: 'one-shots' },
  { method: 'POST', path: '/api/secrets/:name/rotate', access: 'secrets:write', handler: 'rotate-secret' },
  { method: 'GET', path: '/api/keys', access: SESSION, handler: 'keys' },
  { method: 'POST', path: '/api/keys', access: ACCOUNT_SESSION, handler: 'keys' },
  { method: 'DELETE', path: '/api/keys/:id', access: ACCOUNT_SESSION, handler: 'keys' },
  { method: 'GET', path: '/api/dba/link', access: SESSION, handler: 'dba-link-status' },
  { method: 'POST', path: '/api/dba/link/start', access: ACCOUNT_SESSION, handler: 'dba-link-start' },
  { method: 'POST', path: '/api/dba/link/finish', access: ACCOUNT_SESSION, handler: 'dba-link-finish' },
  { method: 'DELETE', path: '/api/dba/link', access: ACCOUNT_SESSION, handler: 'dba-link-delete' },
  // devicebasedauth.org's revocation webhook: public, but only an issuer-signed event applies.
  { method: 'POST', path: '/api/dba/events', access: PUBLIC, handler: 'dba-events' },
  // DBA GH8: cronly keys GitHub's secret scanning found in public; only an issuer-signed notice applies.
  { method: 'POST', path: '/api/dba/leaked-keys', access: PUBLIC, handler: 'dba-leaked-keys' },
  { method: 'POST', path: '/api/cron/explain', access: PUBLIC, handler: 'cron-explain' },
  ...['variables', 'secrets', 'actions', 'jobs'].flatMap(kind => ['GET', 'PUT', 'DELETE'].map(method => ({ method, path: `/api/${kind}/:name`, access: method === 'GET' ? 'read' : kind === 'secrets' ? 'secrets:write' : 'change', handler: 'definitions', kind })))
];
/** Match declared routes with named segments only. */
export function matchRoute(method, path) {
  for (const route of API_ROUTES) {
    if (route.method !== method) continue;
    const names = [];
    const pattern = route.path.split('/').map(part => { if (part.startsWith(':')) { names.push(part.slice(1)); return '([^/]+)'; } return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('/');
    const match = path.match(new RegExp(`^${pattern}$`));
    if (match) return { ...route, params: { ...(route.kind ? { kind: route.kind } : {}), ...Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])])) } };
  }
  return null;
}
async function handle(route, request, env, auth) {
  const url = new URL(request.url); const dryRun = url.searchParams.get('dry_run') === '1';
  switch (route.handler) {
    case 'one-shots': return oneShotsApi(route, request, env, auth);
    case 'job-access-keys': case 'job-access-status': case 'job-access-start': case 'job-access-remove': case 'job-access-finish': case 'job-access-renew': case 'job-access-rotate': return jobAccess(route, request, env, auth);
    case 'prose-access-status': case 'prose-access-start': case 'prose-access-remove': case 'prose-access-finish': case 'prose-access-renew': return proseAccess(route, request, env, auth);
    case 'prose': return prose(route, request, env, auth);
    case 'apply-proposal': return applyProposal(route, request, env, auth);
    case 'config-write': return putConfig(request, env, auth);
    case 'config-read': case 'upcoming': case 'projection': case 'costs': case 'runs': case 'run-detail': case 'job-list': return reports(route, request, env, auth);
    case 'hook': return hook(route, request, env);
    case 'triggers': return triggers(route, request, env, auth);
    case 'pause-job': case 'resume-job': return toggleJob(route, request, env, auth);
    case 'test-action': return testAction(route, request, env, auth);
    case 'adopt-job': return adoptJob(route, request, env, auth);
    case 'run-job': return runJob(route, request, env, auth);
    case 'rotate-secret': return rotateSecret(request, env, auth, route.params.name);
    case 'definitions': return definitions(route, request, env, auth);
    case 'keys': return keys(route, request, env, auth);
    case 'dba-link-status': case 'dba-link-start': case 'dba-link-finish': case 'dba-link-delete': return dbaLink(route, request, env, auth);
    case 'clerk-webhook': return clerkWebhook(request, env);
    case 'account-export': case 'account-close': return accountLifecycle(route, request, env, auth, dryRun);
    case 'audit': return rpc(env.ACCOUNTS, auth.account, 'list', { prefix: 'audit:', reverse: true, cursor: url.searchParams.get('cursor') });
    case 'cron-explain': { const body = await readJson(request); return { ...explainCron(body.cron, body.timezone), cost_microdollars: 0 }; }
    case 'openapi': return openapi(API_ROUTES);
    case 'public-config': {
      const costs = Object.fromEntries(Object.entries(OPERATIONS)
        .filter(([, rule]) => rule.publicCost)
        .map(([op]) => [op, Math.ceil(worstCaseCost(op))]));
      costs.dba_request = Math.ceil(worstCaseCost('read', {}, { dba: true }) - worstCaseCost('read'));
      return { local: env.ENVIRONMENT === 'local', clerk_publishable_key: env.CLERK_PUBLISHABLE_KEY || null, dba_issuer: dbaIssuer(env), prices: PRICES, costs };
    }
    case 'health': return { status: 'ok', environment: env.ENVIRONMENT, git_sha: env.GIT_SHA || 'local' };
    case 'quote': {
      const op = url.searchParams.get('op'); const rule = operationRule(op);
      assert(rule?.quote, 'invalid_operation', 'Unknown operation');
      let action = {}; let dba = false; let unattended = false;
      // Callers limited to job resources (devicebasedauth.org) quote only the jobs they may see.
      const job = url.searchParams.get('job');
      if (rule.quote === 'read' && url.searchParams.get('resource') === 'runs') {
        const caller = await authenticate(request, env); const view = quoteView(caller, ['read'], { job, prefix: url.searchParams.get('prefix') || undefined });
        action.job_count = job ? 1 : visibleJobs((await rpc(env.ACCOUNTS, caller.account, 'read-plan')).names, view).length;
      }
      if (job && rule.quote === 'job') {
        const caller = await authenticate(request, env); quoteView(caller, ['read', 'run'], { job });
        const config = await rpc(env.ACCOUNTS, caller.account, 'config'); assert(Object.hasOwn(config.jobs, job), 'not_found', 'Job not found', 404); action = config.actions[config.jobs[job].action];
        // As runs.js prices it: a DBA caller's own manual run verifies in the Worker; anything else
        // attributed to a DBA credential re-checks it inside JobDO (unattended).
        const foreground = rule.foregroundDba && !!caller.dba;
        dba = foreground ? caller.dba.verifications || true : isDbaKeyId(caller.key_id || config.jobs[job].creator_key_id);
        unattended = !foreground;
      }
      return { quote_microdollars: price(op, action, { dba, unattended }), cost_microdollars: 0 };
    }
    case 'dba-summary': return rpc(env.ACCOUNTS, auth.account, 'dba-summary', { credentials: summaryCredentialIds(url.searchParams.get('credentials')) });
    case 'site-discovery': return {"name": "cronly.org", "namespace": "cronly", "origin": "https://cronly.org", "summary_url": "https://cronly.org/api/dba/summary", "openapi_url": "https://cronly.org/openapi.json", "llms_url": "https://cronly.org/llms.txt", "mcp_url": "https://cronly.org/mcp", "link_url": "https://cronly.org/app.html#account", "deposit_url": topupUrl(env), "events_jwks_url": "https://cronly.org/.well-known/jwks.json", "service_tokens": ["joined-view"], "credential_spend_version": 1, "credential_spend_covers_recurring": true};
    case 'account': return rpc(env.ACCOUNTS, auth.account, 'account');
    case 'dev-deposit': {
      assert(env.ENVIRONMENT === 'local', 'not_found', 'Not found', 404);
      const body = await readJson(request); const amount = body.amount_microdollars;
      assert(Number.isSafeInteger(amount) && amount > 0, 'invalid_money', 'Expected positive integer micro-dollars');
      if (dryRun) return { quote_microdollars: 0, cost_microdollars: 0, development_credit_microdollars: amount };
      const { tally_account: account } = await rpc(env.ACCOUNTS, auth.account, 'account');
      assert(account, 'dba_link_required', 'Link a devicebasedauth.org account to pay for cronly', 402);
      await devFund(env, account, amount, request.headers.get('Idempotency-Key') || crypto.randomUUID());
      const { balance_microdollars } = await rpc(env.ACCOUNTS, auth.account, 'tally-refresh');
      return { development_credit_microdollars: amount, balance_microdollars, cost_microdollars: 0 };
    }
  }
}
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
    let cost = 0; let auth = null;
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
      if (route.handler === 'domain-proof') return await domainProof(request, env, env.APP_ORIGIN);
      if (route.handler === 'audience-setup') return audienceSetup(request, env, env.APP_ORIGIN);
      if (route.handler === 'oauth-resource') return protectedResourceMetadata(env);
      if (route.handler === 'site-event-jwks') return siteEventJwksResponse(env);
      if (route.handler === 'dba-events') { await dbaEvent(request, env); return new Response(null, { status: 204 }); }
      if (route.handler === 'dba-leaked-keys') return await dbaLeakedKeys(request, env);
      auth = route.access === PUBLIC ? null : await authenticate(request, env);
      // Resource-scoped grants (job:<name>) and grants only devicebasedauth.org can decide (billed) come next.
      if (auth?.dba && !canAccess(auth, route.access)) cost += await authorizeDba(request, env, auth, route);
      assert(canAccess(auth, route.access), 'insufficient_scope', 'Credential does not allow this operation', 403);
      if (route.handler === 'mcp') {
        let lastBalance;
        const result = await mcp(request, env, auth, async (path, method, body, options = {}) => {
          const inner = new Request(new URL(path, request.url), { method, headers: { Authorization: request.headers.get('Authorization'), 'Content-Type': 'application/json', 'Idempotency-Key': options.idempotency || request.headers.get('Idempotency-Key') || crypto.randomUUID() }, body: method === 'GET' ? undefined : JSON.stringify(body) });
          // The parent spent its DPoP proof; verified identity is reused in-process only.
          const response = await worker.fetch(auth.dba ? forwardAuth(inner, auth) : inner, env);
          const innerCost = response.headers.get('X-Cost-Microdollars');
          const innerBalance = response.headers.get('X-Balance-Microdollars');
          if (innerCost !== null && Number.isSafeInteger(Number(innerCost))) cost += Number(innerCost);
          if (innerBalance !== null && Number.isSafeInteger(Number(innerBalance))) lastBalance = Number(innerBalance);
          return response;
        });
        for (const [name, value] of Object.entries(moneyHeaders({ cost_microdollars: cost, balance_microdollars: lastBalance }))) result.headers.set(name, value);
        return result;
      }
      if (auth) await rpc(env.ACCOUNTS, auth.account, 'rate-limit', { id: 'api', limit: 120 });
      const readQuote = auth && request.method === 'GET' && new URL(request.url).searchParams.get('dry_run') === '1';
      let quotedRead = { quote_microdollars: 0, cost_microdollars: 0 };
      if (route.handler === 'dba-summary') {
        const metered = await rpc(env.ACCOUNTS, auth.account, 'meter-summary', { id: `read:${crypto.randomUUID()}`, key_id: auth.key_id, service: auth.dba?.service === 'joined-view', dba: auth.dba?.verifications || !!auth.dba, dry_run: !!readQuote });
        cost += metered.cost_microdollars; quotedRead = metered;
      } else if (auth?.key_id && request.method === 'GET') {
        const metered = await rpc(env.ACCOUNTS, auth.account, 'meter-read', { id: `read:${crypto.randomUUID()}`, key_id: auth.key_id, resource: route.handler === 'runs' ? 'runs' : null, job: new URL(request.url).searchParams.get('job'), prefix: new URL(request.url).searchParams.get('prefix') || undefined, patterns: auth.job_patterns, dry_run: !!readQuote, ...(auth.dba ? { dba: auth.dba.verifications || true } : {}) }); cost += metered.cost_microdollars; auth.read_names = metered.names; quotedRead = metered;
      }
      if (readQuote) {
        const balance = await rpc(env.ACCOUNTS, auth.account, 'dba-summary');
        const result = { dry_run: true, ...quotedRead, ...quoteAliases(quotedRead, route.handler, balance) };
        return Response.json(result, { headers: moneyHeaders(result) });
      }
      const data = await handle(route, request, env, auth);
      const balance = route.handler === 'dba-summary' ? data : auth ? await rpc(env.ACCOUNTS, auth.account, 'account') : {};
      if (route.handler === 'runs' && new URL(request.url).searchParams.get('format') === 'ndjson') return new Response(data.items.map(item => JSON.stringify(item)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson', 'X-Next-Before': String(data.next_before || ''), 'X-Next-Cursor': data.next_cursor || '', 'X-Cost-Microdollars': String(cost), 'X-Balance-Microdollars': String(balance.balance_microdollars) } });
      const result = { balance_microdollars: balance.balance_microdollars, ...data, cost_microdollars: cost + (Number.isSafeInteger(data?.cost_microdollars) ? data.cost_microdollars : 0), ...((new URL(request.url).searchParams.get('dry_run') === '1' || route.handler === 'quote') ? quoteAliases(data, urlOperation(request, route), auth ? balance : undefined) : {}) };
      return Response.json(result, { headers: { ...moneyHeaders(result), ...(path.startsWith('/hook/') ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'X-Cost-Microdollars, X-Balance-Microdollars' } : {}) } });
    } catch (error) {
      let balance; if (auth) { try { balance = (await rpc(env.ACCOUNTS, auth.account, path === '/api/dba/summary' ? 'dba-summary' : 'account')).balance_microdollars; } catch { /* Preserve the original failure. */ } }
      error.details = { ...error.details, cost_microdollars: cost + (Number.isSafeInteger(error.details?.cost_microdollars) ? error.details.cost_microdollars : 0), balance_microdollars: error.details?.balance_microdollars ?? balance };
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
