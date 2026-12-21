import { DOCS_SEARCH_TOOL } from '../services/docs-mcp.js';

const object = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});
const string = { type: 'string' };
// Annotation hints, all four explicit (devicebasedauth.org STATUS B17 VX8): AI clients ask the user
// before anything that is not read-only. Running a job reaches whatever URL its action names.
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const paid = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
export const MCP_TOOLS = [
  {
    name: 'list_one_shots',
    title: 'List one-shots',
    annotations: read,
    thirdParty: [],
    scope: 'read',
    description: 'Read retained one-shot metadata for a job; inputs are not returned.',
    inputSchema: object({ name: string }, ['name']),
    path: '/api/jobs/:name/once'
  },
  {
    name: 'quote_one_shot',
    title: 'Quote one-shot',
    annotations: read,
    thirdParty: [],
    scope: 'run',
    description:
      'Validate a future UTC timestamp and input, and quote scheduling plus separate execution without applying.',
    inputSchema: object({ name: string, at: string, input: { type: 'object', additionalProperties: string } }, [
      'name',
      'at'
    ]),
    bodyFields: ['at', 'input'],
    path: '/api/jobs/:name/once?dry_run=1',
    method: 'POST'
  },
  {
    name: 'schedule_one_shot',
    title: 'Schedule one-shot',
    annotations: { ...paid, idempotentHint: true, openWorldHint: true },
    thirdParty: [],
    scope: 'run',
    description:
      'Schedule once using explicit scheduling/execution quotes and an idempotency key. ' +
      'Execution is separately prepaid when due; cancellation can be too late.',
    inputSchema: object(
      {
        name: string,
        at: string,
        input: { type: 'object', additionalProperties: string },
        quote_microdollars: { type: 'integer' },
        execution_limit_microdollars: { type: 'integer' },
        definition_hash: string,
        idempotency_key: { type: 'string', minLength: 1, maxLength: 128 }
      },
      ['name', 'at', 'quote_microdollars', 'execution_limit_microdollars', 'definition_hash', 'idempotency_key']
    ),
    bodyFields: ['at', 'input', 'definition_hash', 'execution_limit_microdollars'],
    path: '/api/jobs/:name/once',
    method: 'POST',
    quoteFirst: true,
    executionQuote: true
  },
  {
    name: 'cancel_one_shot',
    title: 'Cancel one-shot',
    annotations: { ...paid, destructiveHint: true, idempotentHint: true },
    thirdParty: [],
    scope: 'run',
    description:
      'Cancel a one-shot after checking its quoted cancellation price. Returns a refusal once dispatch has started.',
    inputSchema: object({ name: string, id: string, quote_microdollars: { type: 'integer' } }, [
      'name',
      'id',
      'quote_microdollars'
    ]),
    bodyFields: [],
    path: '/api/jobs/:name/once/:id',
    method: 'DELETE',
    quoteFirst: true
  },
  {
    name: 'list_jobs',
    title: 'List jobs',
    annotations: read,
    thirdParty: [],
    scope: 'read',
    description: 'Read jobs and account configuration.',
    inputSchema: object(),
    path: '/api/config'
  },
  {
    name: 'upcoming',
    title: 'Upcoming runs',
    annotations: read,
    thirdParty: [],
    scope: 'read',
    description: 'Read the next scheduled runs and maximum prices.',
    inputSchema: object({ from: string, to: string }),
    path: '/api/upcoming'
  },
  {
    name: 'recent_runs',
    title: 'Recent runs',
    annotations: read,
    thirdParty: ['items[].output.text', 'items[].error'],
    scope: 'read',
    description: 'Read retained run history.',
    inputSchema: object({ job: string, status: string }),
    path: '/api/runs'
  },
  {
    name: 'get_run',
    title: 'Get run',
    annotations: read,
    thirdParty: ['output.text', 'error'],
    scope: 'read',
    description: 'Read one run by ID.',
    inputSchema: object({ id: string }, ['id']),
    path: '/api/runs/:id'
  },
  {
    name: 'explain_cron',
    title: 'Explain cron',
    annotations: read,
    thirdParty: [],
    scope: null,
    description: 'Explain five-field cron deterministically for free.',
    inputSchema: object({ cron: string, timezone: string }, ['cron']),
    path: '/api/cron/explain',
    method: 'POST'
  },
  {
    name: 'prose_to_cron',
    title: 'Prose to cron',
    annotations: paid,
    thirdParty: [],
    scope: 'prose',
    description:
      'Translate prose to cron for the flat prose fee; needs prose access set up on devicebasedauth.org (POST /api/prose/access).',
    inputSchema: object({ text: string, timezone: string }, ['text']),
    path: '/api/prose/to-cron',
    method: 'POST',
    dryRun: true
  },
  {
    name: 'quote',
    title: 'Quote a price',
    annotations: read,
    thirdParty: [],
    scope: null,
    description: 'Get a maximum operation price before spending.',
    inputSchema: object({ op: string, job: string }, ['op']),
    path: '/api/quote'
  },
  {
    name: 'apply_change',
    title: 'Apply a change',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    thirdParty: [],
    scope: 'change',
    description: 'Quote a stored proposal, verify the supplied quote, then apply it.',
    inputSchema: object({ id: string, quote_microdollars: { type: 'integer' } }, ['id', 'quote_microdollars']),
    path: '/api/changes/:id/apply',
    method: 'POST',
    quoteFirst: true
  },
  {
    name: 'run_job',
    title: 'Run job',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    thirdParty: ['output.text'],
    scope: 'run',
    description: 'Start a job with prepaid credit and its budgets.',
    inputSchema: object({ name: string }, ['name']),
    path: '/api/jobs/:name/run',
    method: 'POST',
    dryRun: true
  },
  // Free and answered from the published docs files, never the account (task ^docs-second, DBA DX10).
  {
    name: 'docs_search',
    title: DOCS_SEARCH_TOOL.title,
    annotations: read,
    thirdParty: [],
    scope: null,
    description: DOCS_SEARCH_TOOL.description,
    inputSchema: DOCS_SEARCH_TOOL.inputSchema,
    local: 'docs'
  },
  {
    name: 'balance',
    title: 'Balance',
    annotations: read,
    thirdParty: [],
    scope: 'account:read',
    description: 'Read prepaid balance and holds without jobs or runs.',
    inputSchema: object(),
    path: '/api/dba/summary'
  }
];
/**
 * cronly's MCP tool catalog (dba-tools/1, devicebasedauth.org STATUS B17 VX8), copied into
 * devicebasedauth.org's spec/tools/ for the gateway and plugins. Scopes are cronly's own API scopes,
 * which are also the scope values an AI client asks devicebasedauth.org for (its connector token
 * then grants `cronly:<scope>`); resource_metadata_url is /mcp's RFC 9728 document (B17 VX6/AN2).
 */
export function toolCatalog() {
  return {
    format: 'dba-tools/1',
    site: 'cronly.org',
    mcp_url: 'https://cronly.org/mcp',
    resource_metadata_url: 'https://cronly.org/.well-known/oauth-protected-resource/mcp',
    tools: MCP_TOOLS.map(t => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
      securitySchemes: [{ type: 'oauth2', ...(t.scope ? { scopes: [t.scope] } : {}) }],
      third_party_content: t.thirdParty,
      ...(t.dryRun ? { dry_run: true } : {})
    })),
    removed: []
  };
}
