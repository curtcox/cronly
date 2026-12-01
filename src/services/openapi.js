import { PUBLIC, SESSION, ACCOUNT_SESSION } from '../auth/scopes.js';
const integerMoney = { type: 'integer', minimum: 0, description: 'Integer micro-dollars (1 USD = 1,000,000).' };
const short = description => ({ type: ['string', 'null'], maxLength: 256, ...(description ? { description } : {}) });
const epochMs = { type: ['integer', 'null'], description: 'Milliseconds since the Unix epoch.' };
const schemas = {
  Error: { type: 'object', required: ['error', 'code'], properties: { error: { type: 'string' }, code: { type: 'string' } } },
  Value: { type: 'object', required: ['value'], properties: { value: { type: 'string', maxLength: 8192 } } },
  Job: { type: 'object', required: ['action', 'cron'], properties: { creator_key_id: { type: ['string', 'null'], readOnly: true, description: 'Authorizing credential for unattended runs; null records explicit account authority. A missing field is an unclassified legacy job whose unattended work pauses until adoption or a fresh scoped save. Only an account session can adopt.' }, action: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, cron: { type: ['string', 'null'] }, timezone: { type: 'string', default: 'UTC' }, overlap: { enum: ['skip', 'allow'] }, missed: { enum: ['skip', 'run_once'] }, enabled: { type: 'boolean' }, retries: { type: 'integer', minimum: 0, maximum: 3 }, budget: { type: 'object', properties: { day: integerMoney, month: integerMoney } } } },
  Action: { type: 'object', properties: { type: { enum: ['http', 'javascript'] }, url: { type: 'string' }, method: { enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }, headers: { type: 'object', additionalProperties: { type: 'string' } }, body: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 1, maximum: 30 }, follow_redirects: { type: 'boolean' }, source: { type: 'string', maxLength: 262144 }, cpu_ms: { type: 'integer', minimum: 10, maximum: 30000 }, subrequests: { type: 'integer', minimum: 0, maximum: 50 } } },
  Config: { type: 'object', properties: { variables: { type: 'object', additionalProperties: { type: 'string' } }, secrets: { type: 'object', description: 'Metadata only; set secret values with the write-only endpoint.' }, actions: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Action' } }, jobs: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Job' } } } },
  JobAccess: { type: 'object', required: ['access'], additionalProperties: false, properties: { access: { type: 'object', required: ['aud', 'grants'], properties: { aud: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { enum: ['hashbin.org', 'subetha.us'] } }, grants: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', description: 'One grant per audience, explicit actions and finite limits.spend_usd_per_month; approval may only narrow it.' } }, lifetime_seconds: { type: 'integer', minimum: 3600, maximum: 2592000, default: 2592000 } } } } },
  DbaLinkFinish: { type: 'object', required: ['code', 'state'], properties: { code: { type: 'string', maxLength: 2048, description: 'Authorization code from the devicebasedauth.org redirect.' }, state: { type: 'string', maxLength: 256 } }, additionalProperties: false },
  // GET /api/runs/:id → result (src/services/run-result.js): bounded, so viewers need nothing else.
  RunResult: { type: 'object', required: ['id', 'job', 'status', 'output'], properties: { id: short(), job: short(), status: { enum: ['queued', 'running', 'success', 'failure', 'expired'] }, trigger: { enum: ['manual', 'schedule', 'webhook'] }, created_at: epochMs, scheduled_at: { type: ['string', 'null'], format: 'date-time' }, finished_at: epochMs, duration_ms: { type: ['integer', 'null'] }, cost_microdollars: { ...integerMoney, type: ['integer', 'null'] }, http_status: { type: ['integer', 'null'] }, error: short(), reason: short(),
    output: { type: ['object', 'null'], description: 'Null until the action produced something. Untrusted text: render it as text.', properties: { type: { enum: ['http', 'javascript'] }, text: { type: 'string', maxLength: 8192, description: 'Response body (HTTP) or return value (JavaScript), secrets redacted.' }, content_type: short('The HTTP response Content-Type; null for JavaScript.'), truncated: { type: 'boolean', description: 'Some output was left out.' }, console: { type: 'string', maxLength: 8192, description: 'JavaScript console output.' } } } } },
  Response: { type: 'object', properties: { cost_microdollars: integerMoney, balance_microdollars: integerMoney, quote_microdollars: integerMoney } }
};
/** Generate the served and checked-in contract from the only dispatch table. */
export function openapi(routes) {
  const paths = {};
  for (const route of routes) {
    if (route.path === '/mcp') continue;
    const path = route.path.replace(/:([a-z_]+)/g, '{$1}');
    const operation = { operationId: `${route.method.toLowerCase()}_${route.path.replace(/[^a-z0-9]/gi, '_')}`, summary: route.handler, 'x-access': route.access,
      security: route.access === PUBLIC ? [] : route.access === ACCOUNT_SESSION ? [{ ClerkSession: [] }] : route.access === SESSION ? [{ ClerkSession: [] }, { DeviceCredential: [] }] : [{ ApiKey: [] }, { DeviceCredential: [] }, { ClerkSession: [] }],
      parameters: [...route.path.matchAll(/:([a-z_]+)/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
      responses: { 200: { description: 'Successful result; money is integer micro-dollars.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Response' } } } }, 400: { description: 'Validation error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }, 401: { description: 'Invalid credential' }, 403: { description: 'Insufficient scope' }, 402: { description: 'Insufficient balance or budget' }, 409: { description: 'Stale proposal, overlap or idempotency conflict' }, 429: { description: 'Rate limit exceeded' } } };
    if (['PUT', 'POST', 'DELETE'].includes(route.method) && route.path.startsWith('/api/')) operation.parameters.push({ name: 'dry_run', in: 'query', schema: { enum: ['1'] }, description: 'Validate and quote without applying or charging.' }, { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 128 } });
    if (['PUT', 'POST'].includes(route.method)) {
      let schema = { type: 'object' };
      if (route.handler === 'definitions') schema = { $ref: `#/components/schemas/${route.kind === 'jobs' ? 'Job' : route.kind === 'actions' ? 'Action' : 'Value'}` };
      if (route.handler === 'config-write') schema = { $ref: '#/components/schemas/Config' };
      if (route.handler === 'job-access-start') schema = { $ref: '#/components/schemas/JobAccess' };
      if (route.handler === 'dba-link-finish') schema = { $ref: '#/components/schemas/DbaLinkFinish' };
      operation.requestBody = { content: { 'application/json': { schema } } };
    }
    if (route.handler === 'oauth-resource') operation.responses[200] = { description: 'RFC 9728 protected-resource metadata for /mcp: authorization_servers names devicebasedauth.org, which issues AI clients connector tokens (Bearer, typ at+jwt) accepted only on /mcp.', content: { 'application/json': { schema: { type: 'object', required: ['resource', 'authorization_servers'] } } } };
    if (route.handler.startsWith('job-access-')) operation.description = 'Server-as-device job access. Setup/finish/renew/rotation prepay a broker operation; paid POSTs require Idempotency-Key. Metadata/approval URL only: private keys, credentials and poll tokens are never returned. HTTP runs add the proof surcharge. DELETE stops locally before bounded upstream retirement; needs_attention retains a key through safe expiry. Automatic renewal uses the saved job creator and caps at two-thirds lifetime.';
    if (route.handler === 'job-access-keys') {
      operation.description = 'Up to 32 retained broker key metadata rows, including deleted/unlinked jobs. No encrypted or plaintext key material. Normal metered API read; requires secrets:write.';
      operation.parameters.push({ name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 100 }, description: 'Pass next_cursor until null, even when items is empty.' });
    }
    if (route.handler === 'adopt-job') operation.description = 'Explicitly adopt this job to account authority. Clerk/account sessions only; API keys and DBA device sessions cannot adopt. Quoted and billed as one change.';
    if (route.handler === 'quote') for (const name of ['op', 'job', 'resource', 'prefix']) operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    // Lists of jobs narrow to a name prefix; grants limited to `job:` resources see only their jobs.
    if (['runs', 'job-list'].includes(route.handler)) operation.parameters.push({ name: 'prefix', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, description: 'Only jobs whose names start with this. Ignored by runs when job is set. A devicebasedauth.org grant limited to job resources (job:pages--*) sees only the jobs it allows.' });
    if (route.handler === 'run-detail') operation.responses[200] = { description: '{ run, result }: result is the bounded RunResult; run is the full stored record and may gain fields.', content: { 'application/json': { schema: { type: 'object', properties: { result: { $ref: '#/components/schemas/RunResult' }, run: { type: 'object' }, cost_microdollars: integerMoney, balance_microdollars: integerMoney } } } } };
    if (route.handler === 'job-list') operation.responses[200] = { description: 'Jobs sorted by name: { items: [{ name, value: Job, runtime: { next_fire, paused, last_outcome } | null }], prefix }.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Response' } } } };
    if (['runs', 'costs', 'upcoming'].includes(route.handler)) for (const name of ['from', 'to', 'job', 'status', 'group', 'limit', 'format', 'before', 'cursor']) operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    if (route.handler === 'runs') {
      operation.parameters.find(parameter => parameter.name === 'cursor').description = 'With job set, pass next_cursor to fetch older runs without skipping equal timestamps. Keep the same filters. NDJSON returns X-Next-Cursor.';
      operation.parameters.find(parameter => parameter.name === 'before').description = 'Legacy exclusive timestamp in milliseconds. Prefer cursor because retries can share a timestamp.';
    }
    (paths[path] ||= {})[route.method.toLowerCase()] = operation;
  }
  return { openapi: '3.1.0', info: { title: 'cronly API', version: '0.1.0', description: 'Prepaid cron actions. Quote first, apply separately. Session reads are free; API reads are metered.' }, servers: [{ url: 'https://cronly.org' }], paths,
    components: { securitySchemes: { ApiKey: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'ApiKey crk_…; scoped and optionally capped per UTC day.' }, ClerkSession: { type: 'http', scheme: 'bearer', bearerFormat: 'Clerk JWT' }, DeviceCredential: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'devicebasedauth.org device credential: `DBA <credential>` plus a `DPoP: <proof>` header signed by the device key, or a short-lived `Bearer <token>` whose JWS typ is dba-access+jwt. Granted actions cronly:<scope> become scopes; reads are metered like API keys; the grant\'s spend_usd_per_month is a UTC-month cap. The DBA account must be linked (POST /api/dba/link/start).' } }, schemas } };
}
