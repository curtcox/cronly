import { assert, readJson } from '../utils/errors.js';
import { USER_SCOPES } from '../auth/scopes.js';
import { dbaIssuer } from '../auth/dba.js';
const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
// Annotation hints, all four explicit (devicebasedauth.org STATUS B17 VX8): AI clients ask the user
// before anything that is not read-only. Running a job reaches whatever URL its action names.
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const paid = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/**
 * The J8 dry run over MCP (devicebasedauth.org spec/conventions.md, STATUS B17 VX8): a tools/call
 * whose _meta holds this key is answered with the tool's `?dry_run=1` quote and nothing runs.
 * Tools marked `dryRun` honour it; the catalog says so, and the meta on any other tool is refused.
 */
export const DRY_RUN_META = 'org.devicebasedauth/dry_run';
export const MCP_TOOLS = [
  { name: 'list_jobs', title: 'List jobs', annotations: read, thirdParty: [], scope: 'read', description: 'Read jobs and account configuration.', inputSchema: object(), path: '/api/config' },
  { name: 'upcoming', title: 'Upcoming runs', annotations: read, thirdParty: [], scope: 'read', description: 'Read the next scheduled runs and maximum prices.', inputSchema: object({ from: string, to: string }), path: '/api/upcoming' },
  { name: 'recent_runs', title: 'Recent runs', annotations: read, thirdParty: ['items[].output.text', 'items[].error'], scope: 'read', description: 'Read retained run history.', inputSchema: object({ job: string, status: string }), path: '/api/runs' },
  { name: 'get_run', title: 'Get run', annotations: read, thirdParty: ['output.text', 'error'], scope: 'read', description: 'Read one run by ID.', inputSchema: object({ id: string }, ['id']), path: '/api/runs/:id' },
  { name: 'explain_cron', title: 'Explain cron', annotations: read, thirdParty: [], scope: null, description: 'Explain five-field cron deterministically for free.', inputSchema: object({ cron: string, timezone: string }, ['cron']), path: '/api/cron/explain', method: 'POST' },
  { name: 'prose_to_cron', title: 'Prose to cron', annotations: paid, thirdParty: [], scope: 'prose', description: 'Translate prose; reserve and bill the maximum model price.', inputSchema: object({ text: string, timezone: string }, ['text']), path: '/api/prose/to-cron', method: 'POST', dryRun: true },
  { name: 'quote', title: 'Quote a price', annotations: read, thirdParty: [], scope: null, description: 'Get a maximum operation price before spending.', inputSchema: object({ op: string, job: string }, ['op']), path: '/api/quote' },
  { name: 'apply_change', title: 'Apply a change', annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, thirdParty: [], scope: 'change', description: 'Quote a stored proposal, verify the supplied quote, then apply it.', inputSchema: object({ id: string, quote_microdollars: { type: 'integer' } }, ['id', 'quote_microdollars']), path: '/api/changes/:id/apply', method: 'POST', quoteFirst: true },
  { name: 'run_job', title: 'Run job', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, thirdParty: ['output.text'], scope: 'run', description: 'Start a job with prepaid credit and its budgets.', inputSchema: object({ name: string }, ['name']), path: '/api/jobs/:name/run', method: 'POST', dryRun: true },
  { name: 'balance', title: 'Balance', annotations: read, thirdParty: [], scope: 'account:read', description: 'Read prepaid balance and holds without jobs or runs.', inputSchema: object(), path: '/api/dba/summary' }
];
/** Where /mcp's RFC 9728 metadata lives; a 401 on /mcp points AI clients here. */
export const resourceMetadataUrl = env => `${env.APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`;
/**
 * RFC 9728 protected-resource metadata for /mcp (devicebasedauth.org STATUS B17 VX6/AN2): AI
 * clients (Claude, ChatGPT, Claude Code) get their bearer token from devicebasedauth.org, which
 * issues a connector token for cronly.org (spec/credential.md §6d). Scope values are cronly's
 * catalog actions at DBA without the `cronly:` prefix; `session` is never granted to a connector.
 */
export function protectedResourceMetadata(env) {
  return new Response(JSON.stringify({
    resource: `${env.APP_ORIGIN}/mcp`, authorization_servers: [dbaIssuer(env)].filter(Boolean), scopes_supported: USER_SCOPES,
    bearer_methods_supported: ['header'], resource_name: 'cronly MCP server', resource_documentation: `${env.APP_ORIGIN}/docs/agents.html`
  }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' } });
}
/** Stateless Streamable HTTP MCP; each tool reuses the ordinary scoped API. */
export async function mcp(request, env, auth, invoke) {
  assert(!auth.session, 'api_key_required', 'MCP requires an API key, a devicebasedauth.org credential or connector token', 403);
  const origin = request.headers.get('Origin'); assert(!origin || origin === env.APP_ORIGIN, 'invalid_origin', 'Origin is not allowed', 403);
  if (request.method === 'GET') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const message = await readJson(request, 32768);
  assert(message.jsonrpc === '2.0' && typeof message.method === 'string', 'invalid_rpc', 'Invalid JSON-RPC message');
  if (message.id === undefined) return new Response(null, { status: 202 });
  const reply = result => Response.json({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cronly', version: '0.1.0' } });
  if (message.method === 'ping') return reply({});
  if (message.method === 'tools/list') return reply({ tools: MCP_TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } })) });
  if (message.method !== 'tools/call') return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  const tool = MCP_TOOLS.find(t => t.name === message.params?.name);
  if (!tool) return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } });
  try {
    const args = message.params.arguments || {};
    for (const field of tool.inputSchema.required) assert(args[field] !== undefined, 'invalid_arguments', `Missing ${field}`);
    let path = tool.path.replace(/:([a-z_]+)/g, (_, key) => encodeURIComponent(args[key]));
    if (!tool.method) { const query = new URLSearchParams(args); if (query.size) path += `?${query}`; }
    if (message.params?._meta?.[DRY_RUN_META] === true) return reply(await dryRun(tool, path, args, invoke));
    if (tool.quoteFirst) {
      const quote = await invoke(`${path}?dry_run=1`, tool.method, args);
      assert(quote.ok && (await quote.json()).quote_microdollars === args.quote_microdollars, 'quote_changed', 'Quote changed; review the new price', 409);
    }
    const response = await invoke(path, tool.method || 'GET', args); const result = await response.json();
    if (tool.name === 'balance' && response.ok) result.id = result.account; // Preserve the original balance-tool account alias.
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], isError: !response.ok });
  } catch (error) { return reply({ content: [{ type: 'text', text: JSON.stringify({ error: error.message, code: error.code }) }], isError: true }); }
}

const isMicro = n => Number.isSafeInteger(n) && n >= 0;
/** A tool's quote without running it, as the J8 dry-run result (or a tool error). */
async function dryRun(tool, path, args, invoke) {
  if (!tool.dryRun) return { content: [{ type: 'text', text: JSON.stringify({ error: `${tool.name} cannot be quoted without running it`, code: 'dry_run_unsupported' }) }], isError: true };
  const response = await invoke(`${path}?dry_run=1`, tool.method, args); const quote = await response.json();
  if (!response.ok || !isMicro(quote.price_microdollars)) return { content: [{ type: 'text', text: JSON.stringify(response.ok ? { error: 'No quote was given', code: 'dry_run_failed' } : quote) }], isError: true };
  const data = { dry_run: true, operation: quote.operation ?? tool.name, price_microdollars: quote.price_microdollars,
    ...(isMicro(quote.balance_microdollars) ? { balance_microdollars: quote.balance_microdollars } : {}), ...(typeof quote.sufficient === 'boolean' ? { sufficient: quote.sufficient } : {}) };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
}

/**
 * cronly's MCP tool catalog (dba-tools/1, devicebasedauth.org STATUS B17 VX8), copied into
 * devicebasedauth.org's spec/tools/ for the gateway and plugins. Scopes are cronly's own API scopes,
 * which are also the scope values an AI client asks devicebasedauth.org for (its connector token
 * then grants `cronly:<scope>`); resource_metadata_url is /mcp's RFC 9728 document (B17 VX6/AN2).
 */
export function toolCatalog() {
  return {
    format: 'dba-tools/1', site: 'cronly.org', mcp_url: 'https://cronly.org/mcp', resource_metadata_url: 'https://cronly.org/.well-known/oauth-protected-resource/mcp',
    tools: MCP_TOOLS.map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, securitySchemes: [{ type: 'oauth2', ...(t.scope ? { scopes: [t.scope] } : {}) }], third_party_content: t.thirdParty, ...(t.dryRun ? { dry_run: true } : {}) })),
    removed: []
  };
}
