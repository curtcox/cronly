import { account, audit, dbaSummary, devDeposit } from './account.js';
import { accountLifecycle } from './account-lifecycle.js';
import { audienceSetup } from './audience-setup.js';
import { putConfig } from './config.js';
import { dbaLink } from './dba.js';
import { authLogout, dbaSignInFinish, dbaSignInStart } from './dba-signin.js';
import { dbaCallback } from './dba-terminal.js';
import { dbaEvent } from './dba-events.js';
import { dbaLeakedKeys } from './dba-leaked-keys.js';
import { definitions, keys } from './definitions.js';
import { health, prices, publicConfig, siteDiscovery } from './discovery.js';
import { domainProof } from './domain-proof.js';
import { jobAccess } from './job-access.js';
import { adoptJob, cronExplain, runJob, testAction, toggleJob } from './jobs.js';
import { mcpRoute, protectedResourceMetadata } from './mcp.js';
import { oneShotsApi } from './one-shots.js';
import { applyProposal, prose } from './prose.js';
import { proseAccess } from './prose-access.js';
import { quote } from './quote.js';
import { reports } from './reporting.js';
import { clerkWebhook } from '../auth/clerk-webhook.js';
import { ACCOUNT_SESSION, PUBLIC, SESSION, USER_SCOPES } from '../utils/scopes.js';
import { hook, triggers } from '../auth/triggers.js';
import { rotateSecret } from '../executor/rotate-secret.js';
import { openapi } from '../services/openapi.js';
import { siteOrigin } from '../services/dba-issuer.js';
import { siteEventJwksResponse } from '../services/site-events.js';
import { booksResponse } from '../services/books.js';

const publishDomainProof = (_route, request, env) => domainProof(request, env, env.APP_ORIGIN);

// Each route declares its access and callable. The handler label is used in docs and quote responses.
export const API_ROUTES = [
  { method: 'GET', path: '/openapi.json', access: PUBLIC, handler: 'openapi', dispatch: (_route, _request, env) => openapi(API_ROUTES, siteOrigin(env)) },
  { method: 'GET', path: '/api/public/config', access: PUBLIC, handler: 'public-config', dispatch: publicConfig },
  { method: 'GET', path: '/api/prices', access: PUBLIC, handler: 'prices', dispatch: prices },
  {
    method: 'GET',
    path: '/api/books',
    access: PUBLIC,
    handler: 'books',
    rawResponse: true,
    dispatch: (_route, request, env) => booksResponse(request, env)
  },
  // The publishing handler checks its dedicated operator credential.
  ...['GET', 'PUT', 'DELETE'].map(method => ({
    method, path: '/api/dba/domain-proof', access: PUBLIC, handler: 'domain-proof', dispatch: publishDomainProof, rawResponse: true
  })),
  { method: 'GET', path: '/.well-known/devicebasedauth.json', access: PUBLIC, handler: 'domain-proof', dispatch: publishDomainProof, rawResponse: true },
  {
    method: 'GET', path: '/.well-known/dba-audience.json', access: PUBLIC, handler: 'audience-setup', rawResponse: true,
    dispatch: (_route, request, env) => audienceSetup(request, env, env.APP_ORIGIN)
  },
  { method: 'GET', path: '/.well-known/dba-site.json', access: PUBLIC, handler: 'site-discovery', dispatch: siteDiscovery },
  // Public halves of cronly's own site-event keys (DBA B11 J7); empty until SITE_EVENT_KEYS is set.
  {
    method: 'GET', path: '/.well-known/jwks.json', access: PUBLIC, handler: 'site-event-jwks', rawResponse: true,
    dispatch: (_route, _request, env) => siteEventJwksResponse(env)
  },
  { method: 'GET', path: '/health', access: PUBLIC, handler: 'health', dispatch: health },
  // RFC 9728 metadata for /mcp: AI clients get connector tokens from devicebasedauth.org (B4, DBA B17 VX6/AN2).
  ...['', '/mcp'].map(suffix => ({
    method: 'GET', path: `/.well-known/oauth-protected-resource${suffix}`, access: PUBLIC, handler: 'oauth-resource', rawResponse: true,
    dispatch: (_route, _request, env) => protectedResourceMetadata(env)
  })),
  ...['upcoming', 'projection', 'costs', 'runs'].map(handler => ({ method: 'GET', path: `/api/${handler}`, access: 'read', handler, dispatch: reports })),
  { method: 'GET', path: '/api/runs/:id', access: 'read', handler: 'run-detail', dispatch: reports },
  { method: 'GET', path: '/api/jobs', access: 'read', handler: 'job-list', dispatch: reports },
  { method: 'GET', path: '/api/prose/access', access: 'read', handler: 'prose-access-status', dispatch: proseAccess },
  { method: 'POST', path: '/api/prose/access', access: 'change', handler: 'prose-access-start', dispatch: proseAccess },
  { method: 'DELETE', path: '/api/prose/access', access: 'change', handler: 'prose-access-remove', dispatch: proseAccess },
  ...['finish', 'renew'].map(operation => ({
    method: 'POST', path: `/api/prose/access/${operation}`, access: 'change', handler: `prose-access-${operation}`, dispatch: proseAccess
  })),
  { method: 'POST', path: '/api/prose/:mode', access: 'prose', handler: 'prose', dispatch: prose },
  { method: 'POST', path: '/api/changes/:id/apply', access: 'change', handler: 'apply-proposal', dispatch: applyProposal },
  { method: 'PUT', path: '/api/config', access: 'change', handler: 'config-write', dispatch: (_route, request, env, auth) => putConfig(request, env, auth) },
  ...['GET', 'POST'].map(method => ({ method, path: '/mcp', access: USER_SCOPES, handler: 'mcp', dispatch: mcpRoute, rawResponse: true })),
  { method: 'GET', path: '/api/config', access: 'read', handler: 'config-read', dispatch: reports },
  { method: 'GET', path: '/api/dba/summary', access: ['account:read', 'read'], handler: 'dba-summary', dispatch: dbaSummary },
  { method: 'GET', path: '/api/account', access: 'read', handler: 'account', dispatch: account },
  // The owner's own data, and closing the account (DBA B11 J8; account sessions only).
  { method: 'GET', path: '/api/account/export', access: ACCOUNT_SESSION, handler: 'account-export', dispatch: accountLifecycle },
  { method: 'DELETE', path: '/api/account', access: ACCOUNT_SESSION, handler: 'account-close', dispatch: accountLifecycle },
  { method: 'GET', path: '/api/quote', access: PUBLIC, handler: 'quote', dispatch: quote },
  // Local development: funds the account in a local tally (money itself lives in tally).
  { method: 'POST', path: '/api/dev/deposit', access: SESSION, handler: 'dev-deposit', dispatch: devDeposit },
  { method: 'POST', path: '/webhooks/clerk', access: PUBLIC, handler: 'clerk-webhook', dispatch: (_route, request, env) => clerkWebhook(request, env) },
  { method: 'GET', path: '/api/audit', access: 'read', handler: 'audit', dispatch: audit },
  ...['GET', 'POST'].map(method => ({
    method, path: '/api/jobs/:name/triggers', access: method === 'GET' ? 'read' : 'change', handler: 'triggers', dispatch: triggers
  })),
  { method: 'DELETE', path: '/api/jobs/:name/triggers/:id', access: 'change', handler: 'triggers', dispatch: triggers },
  ...['GET', 'POST'].map(method => ({ method, path: '/hook/:token', access: PUBLIC, handler: 'hook', dispatch: hook })),
  ...['pause', 'resume'].map(op => ({ method: 'POST', path: `/api/jobs/:name/${op}`, access: 'change', handler: `${op}-job`, dispatch: toggleJob })),
  { method: 'POST', path: '/api/actions/:name/test', access: 'run', handler: 'test-action', dispatch: testAction },
  { method: 'GET', path: '/api/job-keys', access: 'secrets:write', handler: 'job-access-keys', dispatch: jobAccess },
  { method: 'GET', path: '/api/jobs/:name/dba', access: 'read', handler: 'job-access-status', dispatch: jobAccess },
  { method: 'POST', path: '/api/jobs/:name/dba', access: 'change', handler: 'job-access-start', dispatch: jobAccess },
  { method: 'DELETE', path: '/api/jobs/:name/dba', access: 'change', handler: 'job-access-remove', dispatch: jobAccess },
  ...['finish', 'renew', 'rotate'].map(operation => ({
    method: 'POST', path: `/api/jobs/:name/dba/${operation}`, access: operation === 'rotate' ? 'secrets:write' : 'change',
    handler: `job-access-${operation}`, dispatch: jobAccess
  })),
  { method: 'POST', path: '/api/jobs/:name/adopt', access: ACCOUNT_SESSION, handler: 'adopt-job', dispatch: adoptJob },
  { method: 'POST', path: '/api/jobs/:name/run', access: 'run', handler: 'run-job', dispatch: runJob },
  { method: 'POST', path: '/api/jobs/:name/once', access: 'run', handler: 'one-shots', dispatch: oneShotsApi },
  { method: 'GET', path: '/api/jobs/:name/once', access: 'read', handler: 'one-shots', dispatch: oneShotsApi },
  { method: 'GET', path: '/api/jobs/:name/once/:id', access: 'read', handler: 'one-shots', dispatch: oneShotsApi },
  { method: 'DELETE', path: '/api/jobs/:name/once/:id', access: 'run', handler: 'one-shots', dispatch: oneShotsApi },
  {
    method: 'POST', path: '/api/secrets/:name/rotate', access: 'secrets:write', handler: 'rotate-secret',
    dispatch: (route, request, env, auth) => rotateSecret(request, env, auth, route.params.name)
  },
  { method: 'GET', path: '/api/keys', access: SESSION, handler: 'keys', dispatch: keys },
  { method: 'POST', path: '/api/keys', access: ACCOUNT_SESSION, handler: 'keys', dispatch: keys },
  { method: 'DELETE', path: '/api/keys/:id', access: ACCOUNT_SESSION, handler: 'keys', dispatch: keys },
  { method: 'GET', path: '/auth/dba/callback', access: PUBLIC, handler: 'dba-callback', dispatch: dbaCallback, rawResponse: true },
  { method: 'POST', path: '/api/auth/dba/start', access: PUBLIC, handler: 'dba-signin-start', dispatch: dbaSignInStart },
  { method: 'POST', path: '/api/auth/dba/finish', access: PUBLIC, handler: 'dba-signin-finish', dispatch: dbaSignInFinish },
  { method: 'POST', path: '/api/auth/logout', access: SESSION, handler: 'auth-logout', dispatch: authLogout },
  { method: 'GET', path: '/api/dba/link', access: SESSION, handler: 'dba-link-status', dispatch: dbaLink },
  { method: 'POST', path: '/api/dba/link/start', access: ACCOUNT_SESSION, handler: 'dba-link-start', dispatch: dbaLink },
  { method: 'POST', path: '/api/dba/link/finish', access: ACCOUNT_SESSION, handler: 'dba-link-finish', dispatch: dbaLink },
  { method: 'DELETE', path: '/api/dba/link', access: ACCOUNT_SESSION, handler: 'dba-link-delete', dispatch: dbaLink },
  // devicebasedauth.org's revocation webhook: public, but only an issuer-signed event applies.
  {
    method: 'POST', path: '/api/dba/events', access: PUBLIC, handler: 'dba-events',
    dispatch: (_route, request, env) => dbaEvent(request, env), rawResponse: true
  },
  // DBA GH8: cronly keys GitHub's secret scanning found in public; only an issuer-signed notice applies.
  {
    method: 'POST', path: '/api/dba/leaked-keys', access: PUBLIC, handler: 'dba-leaked-keys',
    dispatch: (_route, request, env) => dbaLeakedKeys(request, env), rawResponse: true
  },
  { method: 'POST', path: '/api/cron/explain', access: PUBLIC, handler: 'cron-explain', dispatch: cronExplain },
  ...['variables', 'secrets', 'actions', 'jobs'].flatMap(kind => ['GET', 'PUT', 'DELETE'].map(method => ({
    method, path: `/api/${kind}/:name`, access: method === 'GET' ? 'read' : kind === 'secrets' ? 'secrets:write' : 'change',
    handler: 'definitions', dispatch: definitions, kind
  })))
];

/** Match declared routes with named segments only. */
export function matchRoute(method, path) {
  for (const route of API_ROUTES) {
    if (route.method !== method) continue;
    const names = [];
    const pattern = route.path
      .split('/')
      .map(part => {
        if (part.startsWith(':')) {
          names.push(part.slice(1));
          return '([^/]+)';
        }
        return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    const match = path.match(new RegExp(`^${pattern}$`));
    if (match) {
      return {
        ...route,
        params: {
          ...(route.kind ? { kind: route.kind } : {}),
          ...Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1])]))
        }
      };
    }
  }
  return null;
}
