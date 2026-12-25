import { PUBLIC, SESSION, ACCOUNT_SESSION } from '../utils/scopes.js';
import { describeDomainProof } from './openapi-domain-proof.js';
import { integerMoney, schemas } from './openapi-schemas.js';

const REQUEST_BODY_SCHEMA = Object.freeze({
  'config-write': '#/components/schemas/Config',
  'job-access-start': '#/components/schemas/JobAccess',
  'prose-access-start': '#/components/schemas/ProseAccess',
  'dba-link-finish': '#/components/schemas/DbaLinkFinish',
  'one-shots': '#/components/schemas/OneShot'
});

const OPERATION_DESCRIPTION = Object.freeze({
  'dba-signin-start':
    'Start a devicebasedauth.org OIDC sign-in flow without Clerk. Returns the DBA authorization URL and a ' +
    'short-lived signed state ticket. Optional terminal_port forwards the callback to an IPv4 loopback listener; ' +
    'the terminal verifies terminal_state before calling finish. Abandoned sign-ins write no Durable Object state.',
  'dba-link-start':
    'Start linking the authenticated account. Optional terminal_port lets a local terminal receive the callback ' +
    'and complete the link with the same account authorization and normal price.',
  'dba-callback':
    'Registered OIDC redirect. The normal callback opens the workspace; a signed terminal state redirects to ' +
    'the localhost listener selected when the authorization was started.',
  'dba-signin-finish':
    'Finish a devicebasedauth.org OIDC sign-in with { code, state, ticket }. Resolves an existing linked cronly ' +
    'account or creates a DBA-only account (dba_<acct>) without Clerk and returns a revocable crs_ account-session token.',
  'auth-logout':
    'Revoke the current cronly sign-in session (crs_ token) immediately, or with { "everywhere": true } every ' +
    'devicebasedauth.org sign-in to the account.',
  prices:
    'Generated price list from the cost model (PRINCIPLES.md §4.1.6, §4.2.3, §4.2.4), labeled with operator and ' +
    'platform: worst-case cost, floor-to-50%-ceiling band, published price and margin for every SKU and surcharge.',
  books:
    'Aggregate public books for the last twelve UTC months (cronly-books/1): settled revenue, expected kept share, ' +
    'measured infrastructure costs, own fixed costs, surplus, margin, and operating reserve target (excluding user ' +
    'balances). Totals only; no account appears.',
  prose:
    'A flat prose fee (proseBase). Needs active prose access (POST /api/prose/access): without it, 409 ' +
    "prose_access_needed before any hold. The model and devicebasedauth.org's broker fee are paid by your " +
    "provider link or DBA balance (dba_cost_microdollars reports DBA's charge); a refusal by devicebasedauth.org " +
    'is free.',
  'job-access-keys':
    'Up to 32 retained broker key metadata rows, including deleted/unlinked jobs. No encrypted or plaintext key ' +
    'material. Normal metered API read; requires secrets:write.',
  'adopt-job':
    'Explicitly adopt this job to account authority. Clerk/account sessions only; API keys and DBA device sessions ' +
    'cannot adopt. Quoted and billed as one change.',
  'one-shots':
    'Durable once-at-UTC execution of a saved job. Creation and cancellation are prepaid (58 microdollars each, plus ' +
    'DBA verification when applicable); execution is separately reserved at dispatch, capped at the creation quote. POST ' +
    'requires Idempotency-Key; dry_run quotes without writing. At most 100 retained rows per job; 30-day horizon ' +
    'and 30-day terminal retention. Job/action edits refuse dispatch. Cancellation after its durable dispatch ' +
    'claim returns 409 because the run may execute. No inherited action retries. GET returns metadata only. A ' +
    'completion callback is never authority to bypass a DBA minimum wait.'
});

const JOB_ACCESS_DESCRIPTION =
  'Server-as-device job access. Setup/finish/renew/rotation prepay a broker operation; paid POSTs require ' +
  'Idempotency-Key. Metadata/approval URL only: private keys, credentials and poll tokens are never returned. ' +
  'HTTP runs add the proof surcharge. DELETE stops locally before bounded upstream retirement; needs_attention ' +
  'retains a key through safe expiry. Automatic renewal uses the saved job creator and caps at two-thirds ' +
  'lifetime.';

const PROSE_ACCESS_DESCRIPTION =
  "Prose runs through devicebasedauth.org's Claude broker with one credential you approve there for " +
  'dba:models:invoke on the prose model, its read-only tools and a monthly budget; cronly holds no model key ' +
  'and charges a flat prose fee. Setup, finish and renew each prepay a broker operation and require ' +
  'Idempotency-Key; setup returns approval_url. DELETE forgets the credential and revokes it (free). Private ' +
  'keys, credentials and poll tokens are never returned.';

function securityForAccess(access) {
  if (access === PUBLIC) return [];
  if (access === ACCOUNT_SESSION) return [{ ClerkSession: [] }, { DbaSignIn: [] }];
  if (access === SESSION) return [{ ClerkSession: [] }, { DbaSignIn: [] }, { DeviceCredential: [] }];
  return [{ ApiKey: [] }, { DeviceCredential: [] }, { ClerkSession: [] }, { DbaSignIn: [] }];
}

function requestBodyForRoute(route) {
  if (route.handler === 'triggers' && route.method === 'POST') {
    return {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              rate_per_minute: { type: 'integer', minimum: 1, maximum: 60, default: 10 },
              verify: {
                oneOf: ['github', 'subetha'].map(source => ({
                  type: 'object',
                  required: [source],
                  additionalProperties: false,
                  properties: { [source]: { const: true } }
                }))
              }
            }
          }
        }
      }
    };
  }
  if (!['PUT', 'POST'].includes(route.method)) return undefined;
  /** @type {Record<string, any>} */
  let schema = { type: 'object' };
  if (['dba-signin-start', 'dba-link-start'].includes(route.handler)) {
    schema.properties = { terminal_port: { type: 'integer', minimum: 1024, maximum: 65535 } };
    if (route.handler === 'dba-link-start') {
      schema.properties.approval_timeout_seconds = { type: 'integer', minimum: 1, maximum: 345600 };
    }
  } else if (route.handler === 'definitions') {
    const kindSchema = route.kind === 'jobs' ? 'Job' : route.kind === 'actions' ? 'Action' : 'Value';
    schema = { $ref: `#/components/schemas/${kindSchema}` };
  } else if (Object.hasOwn(REQUEST_BODY_SCHEMA, route.handler)) {
    schema = { $ref: REQUEST_BODY_SCHEMA[route.handler] };
  }
  return { content: { 'application/json': { schema } } };
}

function applyRouteParameters(operation, route) {
  if (['PUT', 'POST', 'DELETE'].includes(route.method) && route.path.startsWith('/api/')) {
    operation.parameters.push(
      {
        name: 'dry_run',
        in: 'query',
        schema: { enum: ['1'] },
        description: 'Validate and quote without applying or charging.'
      },
      { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 128 } }
    );
  }
  if (route.handler === 'job-access-keys') {
    operation.parameters.push({
      name: 'cursor',
      in: 'query',
      schema: { type: 'string', maxLength: 100 },
      description: 'Pass next_cursor until null, even when items is empty.'
    });
  }
  if (route.handler === 'quote') {
    for (const name of ['op', 'job', 'resource', 'prefix']) {
      operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    }
  }
  // Lists of jobs narrow to a name prefix; grants limited to `job:` resources see only their jobs.
  if (['runs', 'job-list'].includes(route.handler)) {
    operation.parameters.push({
      name: 'prefix',
      in: 'query',
      schema: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' },
      description:
        'Only jobs whose names start with this. Ignored by runs when job is set. A devicebasedauth.org grant ' +
        'limited to job resources (job:pages--*) sees only the jobs it allows.'
    });
  }
  if (['runs', 'costs', 'upcoming'].includes(route.handler)) {
    for (const name of ['from', 'to', 'job', 'status', 'group', 'limit', 'format', 'before', 'cursor']) {
      operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    }
  }
  if (route.handler === 'runs') {
    operation.parameters.find(parameter => parameter.name === 'cursor').description =
      'With job set, pass next_cursor to fetch older runs without skipping equal timestamps. Keep the same filters. NDJSON returns X-Next-Cursor.';
    operation.parameters.find(parameter => parameter.name === 'before').description =
      'Legacy exclusive timestamp in milliseconds. Prefer cursor because retries can share a timestamp.';
  }
}

function customSuccessResponse(handler) {
  if (handler === 'oauth-resource') {
    return {
      description:
        'RFC 9728 protected-resource metadata for /mcp: authorization_servers names devicebasedauth.org, which ' +
        'issues AI clients connector tokens (Bearer, typ at+jwt) accepted only on /mcp.',
      content: {
        'application/json': { schema: { type: 'object', required: ['resource', 'authorization_servers'] } }
      }
    };
  }
  if (handler === 'site-event-jwks') {
    return {
      description:
        'Public ES256 keys that verify cronly site-event+jwt envelopes (devicebasedauth.org spec/site-events.md). ' +
        'Empty keys when signing is not configured. Never contains private key material.',
      content: {
        'application/json': {
          schema: { type: 'object', required: ['keys'], properties: { keys: { type: 'array', maxItems: 4 } } }
        }
      }
    };
  }
  if (handler === 'run-detail') {
    return {
      description: '{ run, result }: result is the bounded RunResult; run is the full stored record and may gain fields.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              result: { $ref: '#/components/schemas/RunResult' },
              run: { type: 'object' },
              cost_microdollars: integerMoney,
              balance_microdollars: integerMoney
            }
          }
        }
      }
    };
  }
  if (handler === 'job-list') {
    return {
      description:
        'Jobs sorted by name: { items: [{ name, value: Job, runtime: { next_fire, paused, last_outcome } | null }], prefix }.',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Response' } } }
    };
  }
  return null;
}

function routeDescription(handler) {
  if (Object.hasOwn(OPERATION_DESCRIPTION, handler)) return OPERATION_DESCRIPTION[handler];
  if (handler.startsWith('job-access-')) return JOB_ACCESS_DESCRIPTION;
  if (handler.startsWith('prose-access-')) return PROSE_ACCESS_DESCRIPTION;
  return undefined;
}

function describeOperation(route, path) {
  /** @type {Record<string, any>} */
  const operation = {
    operationId: `${route.method.toLowerCase()}_${route.path.replace(/[^a-z0-9]/gi, '_')}`,
    summary: route.handler,
    'x-access': route.access,
    security: securityForAccess(route.access),
    parameters: [...route.path.matchAll(/:([a-z_]+)/g)].map(([, name]) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' }
    })),
    responses: {
      200: {
        description: 'Successful result; money is integer micro-dollars.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Response' } } }
      },
      400: {
        description: 'Validation error',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } }
      },
      401: { description: 'Invalid credential' },
      403: { description: 'Insufficient scope' },
      402: { description: 'Insufficient balance or budget' },
      409: { description: 'Stale proposal, overlap or idempotency conflict' },
      429: { description: 'Rate limit exceeded' }
    }
  };
  applyRouteParameters(operation, route);
  const requestBody = requestBodyForRoute(route);
  if (requestBody) operation.requestBody = requestBody;
  const description = routeDescription(route.handler);
  if (description) operation.description = description;
  const custom200 = customSuccessResponse(route.handler);
  if (custom200) operation.responses[200] = custom200;
  operation.responses[200].headers = {
    'X-Cost-Microdollars': {
      description: 'Charged cost, or the original receipt cost on replay.',
      schema: integerMoney
    },
    'X-Balance-Microdollars': { description: 'Balance when exposed in the public JSON.', schema: integerMoney }
  };
  if (route.handler === 'domain-proof') describeDomainProof(operation, path, route.method);
  if (route.handler === 'dba-callback') {
    operation.responses[200] = { description: 'Workspace HTML for a normal browser callback' };
    operation.responses[303] = { description: 'Redirect to the terminal listener' };
  }
  return operation;
}

/** Generate the served and checked-in contract from the only dispatch table, for the instance at `origin`. */
export function openapi(routes, origin = 'https://cronly.org') {
  const paths = {};
  for (const route of routes) {
    if (route.path === '/mcp') continue;
    const path = route.path.replace(/:([a-z_]+)/g, '{$1}');
    const operation = describeOperation(route, path);
    (paths[path] ||= {})[route.method.toLowerCase()] = operation;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'cronly API',
      version: '0.1.0',
      description:
        'Prepaid cron actions. Quote first, apply separately. Single-object session reads are free across Clerk, ' +
        'DBA sign-in, and device sessions; unfiltered GET /api/runs and API-key/non-session reads are metered.'
    },
    servers: [{ url: origin }],
    paths,
    components: {
      securitySchemes: {
        DomainProofPublisher: { type: 'apiKey', in: 'header', name: 'X-DBA-Domain-Proof-Key' },
        ApiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'Authorization',
          description: 'ApiKey crk_…; scoped and optionally capped per UTC day.'
        },
        ClerkSession: { type: 'http', scheme: 'bearer', bearerFormat: 'Clerk JWT' },
        DbaSignIn: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'crs_ account session token (POST /api/auth/dba/finish)'
        },
        DeviceCredential: {
          type: 'apiKey',
          in: 'header',
          name: 'Authorization',
          description:
            'devicebasedauth.org device credential: `DBA <credential>` plus a `DPoP: <proof>` header signed by the device ' +
            'key, or a short-lived `Bearer <token>` whose JWS typ is dba-access+jwt. Granted actions cronly:<scope> ' +
            'become scopes; cronly:session opens SESSION routes with free single-object reads; cronly:account reaches ' +
            'ACCOUNT_SESSION routes one request at a time with online step-up approval; spend_usd_per_month is a UTC-month cap.'
        }
      },
      schemas
    }
  };
}
