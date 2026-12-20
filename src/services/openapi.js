import { PUBLIC, SESSION, ACCOUNT_SESSION } from '../utils/scopes.js';
const integerMoney = { type: 'integer', minimum: 0, description: 'Integer micro-dollars (1 USD = 1,000,000).' };
const short = description => ({ type: ['string', 'null'], maxLength: 256, ...(description ? { description } : {}) });
const epochMs = { type: ['integer', 'null'], description: 'Milliseconds since the Unix epoch.' };
const schemas = {
  OneShot: { type: 'object', required: ['at'], additionalProperties: false, properties: { at: { type: 'string', format: 'date-time', description: 'Explicit UTC instant ending in Z, future and within 30 days.' }, input: { type: 'object', maxProperties: 32, additionalProperties: { type: 'string', maxLength: 2048 }, description: 'At most 8 KiB total encoded JSON; not returned by metadata reads.' }, definition_hash: { type: 'string', description: 'Required when applying: copy definition_hash from the reviewed dry-run quote.' }, execution_limit_microdollars: { ...integerMoney, description: 'Required when applying: explicit ceiling from the reviewed execution_quote_microdollars. An increased price or changed definition is refused before charging.' } } },
  Error: { type: 'object', required: ['error', 'code'], properties: { error: { type: 'string' }, code: { type: 'string' }, cost_microdollars: integerMoney, balance_microdollars: integerMoney, required_microdollars: { ...integerMoney, description: 'Full operation price; needed_microdollars is the additional funding shortfall.' }, needed_microdollars: integerMoney, topup_url: { type: 'string', format: 'uri', description: 'Where to add money and cronly allowance: tally, the shared ledger.' }, deposit_url: { type: 'string', format: 'uri', description: 'Alias of topup_url.' } } },
  Value: { type: 'object', required: ['value'], properties: { value: { type: 'string', maxLength: 8192 } } },
  Job: { type: 'object', required: ['action', 'cron'], properties: { creator_key_id: { type: ['string', 'null'], readOnly: true, description: 'Authorizing credential for unattended runs; null records explicit account authority. A missing field is an unclassified legacy job whose unattended work pauses until adoption or a fresh scoped save. Only an account session can adopt.' }, action: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, cron: { type: ['string', 'null'] }, timezone: { type: 'string', default: 'UTC' }, overlap: { enum: ['skip', 'allow'] }, missed: { enum: ['skip', 'run_once'] }, enabled: { type: 'boolean' }, retries: { type: 'integer', minimum: 0, maximum: 3 }, budget: { type: 'object', properties: { day: integerMoney, month: integerMoney } } } },
  Action: { type: 'object', properties: { type: { enum: ['http', 'javascript', 'ai', 'agent_session', 'github', 'microsoft', 'google'] }, operation: { type: 'string', description: 'github/microsoft/google: an operation from the vendor table (e.g. create_issue, send_mail, append_sheet_row) or request (method, path, body); runs through devicebasedauth.org\'s proxy with the job\'s credential (audience github.com, graph.microsoft.com or googleapis.com)' }, params: { type: 'object', description: 'github/microsoft/google: the operation\'s parameters; may use {{var.*}}, run built-ins and {{input.*}}, never secrets' }, path: { type: 'string', maxLength: 1024, description: 'github/microsoft/google request: the vendor API path under the proxy' }, provider: { enum: ['anthropic', 'openai', 'google'], description: 'ai: the model family, called through devicebasedauth.org\'s broker with the job\'s credential and paid by the owner\'s provider link; agent_session: anthropic only' }, agent: { type: 'string', pattern: '^agent_[A-Za-z0-9]{1,100}$', description: 'agent_session: one of the owner\'s Claude Managed Agents (the job grant names it as claude-agents/<id>)' }, mode: { enum: ['start', 'result'], default: 'start', description: 'agent_session: start a session, or (result) finish one another run started with wait: false, named by the run input (a Subetha delivery of an Anthropic session webhook, or session_id)' }, agent_version: { type: 'integer', minimum: 1 }, environment_id: { type: 'string', pattern: '^env_[A-Za-z0-9]{1,100}$' }, outcome_rubric: { type: 'string', maxLength: 16384, description: 'agent_session: makes the prompt an outcome graded against this rubric' }, budget_cents: { type: 'integer', minimum: 1, maximum: 100000, description: 'agent_session: the session\'s spend cap at Anthropic' }, wait: { type: 'boolean', default: true, description: 'agent_session: wait (within timeout_seconds, 5–60, default 60) for the session to stop and return its final message' }, model: { type: 'string', maxLength: 100 }, prompt: { type: 'string', maxLength: 32768, description: 'ai: may use {{var.*}} and run built-ins, never secrets or input; the run input is sent separately as data' }, system: { type: 'string', maxLength: 8192 }, max_tokens: { type: 'integer', minimum: 1, maximum: 8192, default: 1024 }, output_schema: { type: 'object', description: 'ai: JSON Schema (type object) the output must match; the run fails otherwise' }, link: { type: 'string', pattern: '^lnk_[0-9A-Z]{16}$' }, url: { type: 'string' }, method: { enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] }, headers: { type: 'object', additionalProperties: { type: 'string' } }, body: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 1, maximum: 60, description: 'http: 1–30 (default 10); ai: 1–60 (default 30); agent_session: 5–60 (default 60)' }, follow_redirects: { type: 'boolean' }, source: { type: 'string', maxLength: 262144 }, cpu_ms: { type: 'integer', minimum: 10, maximum: 30000 }, subrequests: { type: 'integer', minimum: 0, maximum: 50 } } },
  Config: { type: 'object', properties: { variables: { type: 'object', additionalProperties: { type: 'string' } }, secrets: { type: 'object', description: 'Metadata only; set secret values with the write-only endpoint.' }, actions: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Action' } }, jobs: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Job' } } } },
  ProseAccess: { type: 'object', required: ['budget_usd_per_month'], additionalProperties: false, properties: { budget_usd_per_month: { type: 'number', exclusiveMinimum: 0, maximum: 100, description: 'What prose may spend through devicebasedauth.org each month (its broker fee, and tokens when the balance pays).' }, payers: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { enum: ['link', 'linked', 'balance'] }, description: 'Who pays the model, in order of preference; default: your own provider link.' }, lifetime_seconds: { type: 'integer', minimum: 3600, maximum: 2592000, default: 2592000 } } },
  JobAccess: { type: 'object', required: ['access'], additionalProperties: false, properties: { access: { type: 'object', required: ['aud', 'grants'], properties: { aud: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { enum: ['hashbin.org', 'subetha.us', 'devicebasedauth.org'] } }, grants: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object', description: 'One grant per audience, explicit actions and finite limits.spend_usd_per_month; approval may only narrow it. On devicebasedauth.org only dba:models:invoke, with models as resources (claude/claude-haiku-*), for ai actions.' } }, lifetime_seconds: { type: 'integer', minimum: 3600, maximum: 2592000, default: 2592000 } } } } },
  DbaLinkFinish: { type: 'object', required: ['code', 'state'], properties: { code: { type: 'string', maxLength: 2048, description: 'Authorization code from the devicebasedauth.org redirect.' }, state: { type: 'string', maxLength: 256 } }, additionalProperties: false },
  // GET /api/runs/:id → result (src/services/run-result.js): bounded, so viewers need nothing else.
  RunResult: { type: 'object', required: ['id', 'job', 'status', 'output'], properties: { id: short(), job: short(), status: { enum: ['queued', 'running', 'success', 'failure', 'expired'] }, trigger: { enum: ['manual', 'schedule', 'webhook', 'once'] }, created_at: epochMs, scheduled_at: { type: ['string', 'null'], format: 'date-time' }, finished_at: epochMs, duration_ms: { type: ['integer', 'null'] }, cost_microdollars: { ...integerMoney, type: ['integer', 'null'] }, http_status: { type: ['integer', 'null'] }, error: short(), reason: short(),
    output: { type: ['object', 'null'], description: 'Null until the action produced something. Untrusted text: render it as text.', properties: { type: { enum: ['http', 'javascript', 'ai', 'agent_session', 'provider'] }, text: { type: 'string', maxLength: 8192, description: 'Response body (HTTP) or return value (JavaScript), secrets redacted.' }, content_type: short('The HTTP response Content-Type; null for JavaScript.'), truncated: { type: 'boolean', description: 'Some output was left out.' }, console: { type: 'string', maxLength: 8192, description: 'JavaScript console output.' } } } } },
  Response: { type: 'object', properties: { cost_microdollars: integerMoney, balance_microdollars: integerMoney, quote_microdollars: integerMoney, price_microdollars: integerMoney, operation: { type: 'string' }, sufficient: { type: 'boolean' } } }
};
const proofSchema = {
  type: 'object', required: ['format', 'hostname', 'account', 'challenge', 'expires_at'],
  properties: {
    format: { const: 'dba-domain-proof/1' },
    hostname: { type: 'string', description: 'Exact hostname of this deployment.' },
    account: { type: 'string' },
    challenge: { type: 'string' },
    expires_at: { type: 'integer', description: 'Unix seconds.' }
  }
};

function describeDomainProof(operation, path, method) {
  const publicRead = path.startsWith('/.well-known/');
  const content = { 'application/json': { schema: proofSchema } };
  operation.summary = publicRead ? 'Read public DBA domain proof' : { GET: 'Inspect DBA domain proof', PUT: 'Publish DBA domain proof', DELETE: 'Remove DBA domain proof' }[method];
  operation.description = publicRead
    ? 'Serves the active proof without credentials, only on the exact configured origin. Proofs expire automatically.'
    : 'Requires the operator publishing key in X-DBA-Domain-Proof-Key, only on the exact configured origin. Proofs expire automatically. Remove a proof using its current ETag.';
  operation.security = publicRead ? [] : [{ DomainProofPublisher: [] }];
  if (!publicRead) operation['x-access'] = 'operator publishing key';
  operation.responses = {
    404: { description: 'Proof missing, expired, or origin unavailable.' },
    ...(!publicRead ? { 401: { description: 'Publishing key missing or invalid.' } } : {})
  };
  delete operation.parameters;
  if (method === 'DELETE') {
    operation.parameters = [{ name: 'If-Match', in: 'header', required: true, schema: { type: 'string' }, description: 'ETag of the proof to remove.' }];
    operation.responses[204] = { description: 'Proof removed or already absent.' };
    operation.responses[412] = { description: 'A different proof is now published.' };
    operation.responses[428] = { description: 'A proof ETag is required.' };
  } else {
    operation.responses[200] = { description: 'The proof document.', headers: { ETag: { schema: { type: 'string' } } }, content };
  }
  if (method === 'PUT') {
    operation.requestBody = { required: true, content };
    operation.responses[400] = { description: 'Invalid, expired or wrong-host proof.' };
  }
}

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
      if (route.handler === 'prose-access-start') schema = { $ref: '#/components/schemas/ProseAccess' };
      if (route.handler === 'dba-link-finish') schema = { $ref: '#/components/schemas/DbaLinkFinish' };
      if (route.handler === 'one-shots') schema = { $ref: '#/components/schemas/OneShot' };
      operation.requestBody = { content: { 'application/json': { schema } } };
    }
    if (route.handler === 'oauth-resource') operation.responses[200] = { description: 'RFC 9728 protected-resource metadata for /mcp: authorization_servers names devicebasedauth.org, which issues AI clients connector tokens (Bearer, typ at+jwt) accepted only on /mcp.', content: { 'application/json': { schema: { type: 'object', required: ['resource', 'authorization_servers'] } } } };
    if (route.handler === 'site-event-jwks') operation.responses[200] = { description: 'Public ES256 keys that verify cronly site-event+jwt envelopes (devicebasedauth.org spec/site-events.md). Empty keys when signing is not configured. Never contains private key material.', content: { 'application/json': { schema: { type: 'object', required: ['keys'], properties: { keys: { type: 'array', maxItems: 4 } } } } } };
    if (route.handler.startsWith('job-access-')) operation.description = 'Server-as-device job access. Setup/finish/renew/rotation prepay a broker operation; paid POSTs require Idempotency-Key. Metadata/approval URL only: private keys, credentials and poll tokens are never returned. HTTP runs add the proof surcharge. DELETE stops locally before bounded upstream retirement; needs_attention retains a key through safe expiry. Automatic renewal uses the saved job creator and caps at two-thirds lifetime.';
    if (route.handler.startsWith('prose-access-')) operation.description = 'Prose runs through devicebasedauth.org\'s Claude broker with one credential you approve there for dba:models:invoke on the prose model, its read-only tools and a monthly budget; cronly holds no model key and charges a flat prose fee. Setup, finish and renew each prepay a broker operation and require Idempotency-Key; setup returns approval_url. DELETE forgets the credential and revokes it (free). Private keys, credentials and poll tokens are never returned.';
    if (route.handler === 'prose') operation.description = 'A flat prose fee (proseBase). Needs active prose access (POST /api/prose/access): without it, 409 prose_access_needed before any hold. The model and devicebasedauth.org\'s broker fee are paid by your provider link or DBA balance (dba_cost_microdollars reports DBA\'s charge); a refusal by devicebasedauth.org is free.';
    if (route.handler === 'job-access-keys') {
      operation.description = 'Up to 32 retained broker key metadata rows, including deleted/unlinked jobs. No encrypted or plaintext key material. Normal metered API read; requires secrets:write.';
      operation.parameters.push({ name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 100 }, description: 'Pass next_cursor until null, even when items is empty.' });
    }
    if (route.handler === 'adopt-job') operation.description = 'Explicitly adopt this job to account authority. Clerk/account sessions only; API keys and DBA device sessions cannot adopt. Quoted and billed as one change.';
    if (route.handler === 'one-shots') operation.description = 'Durable once-at-UTC execution of a saved job. Creation and cancellation are prepaid changes (100 microdollars each); execution is separately reserved at dispatch, capped at the creation quote. POST requires Idempotency-Key; dry_run quotes without writing. At most 100 retained rows per job; 30-day horizon and 30-day terminal retention. Job/action edits refuse dispatch. Cancellation after its durable dispatch claim returns 409 because the run may execute. No inherited action retries. GET returns metadata only. A completion callback is never authority to bypass a DBA minimum wait.';
    if (route.handler === 'quote') for (const name of ['op', 'job', 'resource', 'prefix']) operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    // Lists of jobs narrow to a name prefix; grants limited to `job:` resources see only their jobs.
    if (['runs', 'job-list'].includes(route.handler)) operation.parameters.push({ name: 'prefix', in: 'query', schema: { type: 'string', pattern: '^[a-z0-9-]{1,64}$' }, description: 'Only jobs whose names start with this. Ignored by runs when job is set. A devicebasedauth.org grant limited to job resources (job:pages--*) sees only the jobs it allows.' });
    if (route.handler === 'run-detail') operation.responses[200] = { description: '{ run, result }: result is the bounded RunResult; run is the full stored record and may gain fields.', content: { 'application/json': { schema: { type: 'object', properties: { result: { $ref: '#/components/schemas/RunResult' }, run: { type: 'object' }, cost_microdollars: integerMoney, balance_microdollars: integerMoney } } } } };
    if (route.handler === 'triggers' && route.method === 'POST') operation.requestBody = { required: false, content: { 'application/json': { schema: { type: 'object', properties: { rate_per_minute: { type: 'integer', minimum: 1, maximum: 60, default: 10 }, verify: { oneOf: ['github', 'subetha'].map(source => ({ type: 'object', required: [source], additionalProperties: false, properties: { [source]: { const: true } } })) } } } } } };
    if (route.handler === 'job-list') operation.responses[200] = { description: 'Jobs sorted by name: { items: [{ name, value: Job, runtime: { next_fire, paused, last_outcome } | null }], prefix }.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Response' } } } };
    if (['runs', 'costs', 'upcoming'].includes(route.handler)) for (const name of ['from', 'to', 'job', 'status', 'group', 'limit', 'format', 'before', 'cursor']) operation.parameters.push({ name, in: 'query', schema: { type: 'string' } });
    if (route.handler === 'runs') {
      operation.parameters.find(parameter => parameter.name === 'cursor').description = 'With job set, pass next_cursor to fetch older runs without skipping equal timestamps. Keep the same filters. NDJSON returns X-Next-Cursor.';
      operation.parameters.find(parameter => parameter.name === 'before').description = 'Legacy exclusive timestamp in milliseconds. Prefer cursor because retries can share a timestamp.';
    }
    operation.responses[200].headers = { 'X-Cost-Microdollars': { description: 'Charged cost, or the original receipt cost on replay.', schema: integerMoney }, 'X-Balance-Microdollars': { description: 'Balance when exposed in the public JSON.', schema: integerMoney } };
    if (route.handler === 'domain-proof') describeDomainProof(operation, path, route.method);
    (paths[path] ||= {})[route.method.toLowerCase()] = operation;
  }
  return { openapi: '3.1.0', info: { title: 'cronly API', version: '0.1.0', description: 'Prepaid cron actions. Quote first, apply separately. Session reads are free; API reads are metered.' }, servers: [{ url: 'https://cronly.org' }], paths,
    components: { securitySchemes: { DomainProofPublisher: { type: 'apiKey', in: 'header', name: 'X-DBA-Domain-Proof-Key' }, ApiKey: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'ApiKey crk_…; scoped and optionally capped per UTC day.' }, ClerkSession: { type: 'http', scheme: 'bearer', bearerFormat: 'Clerk JWT' }, DeviceCredential: { type: 'apiKey', in: 'header', name: 'Authorization', description: 'devicebasedauth.org device credential: `DBA <credential>` plus a `DPoP: <proof>` header signed by the device key, or a short-lived `Bearer <token>` whose JWS typ is dba-access+jwt. Granted actions cronly:<scope> become scopes; reads are metered like API keys; the grant\'s spend_usd_per_month is a UTC-month cap. The DBA account must be linked (POST /api/dba/link/start).' } }, schemas } };
}
