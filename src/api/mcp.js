import { assert, readJson } from '../utils/errors.js';
import { USER_SCOPES } from '../utils/scopes.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { forwardAuth } from '../auth/middleware.js';
import { docsSearch } from '../services/docs-mcp.js';
import { moneyHeaders } from '../utils/money-response.js';
import { MCP_TOOLS } from './mcp-tools.js';

export { MCP_TOOLS, toolCatalog } from './mcp-tools.js';

/**
 * The J8 dry run over MCP (devicebasedauth.org spec/conventions.md, STATUS B17 VX8): a tools/call
 * whose _meta holds this key is answered with the tool's `?dry_run=1` quote and nothing runs.
 * Tools marked `dryRun` honour it; the catalog says so, and the meta on any other tool is refused.
 */
export const DRY_RUN_META = 'org.devicebasedauth/dry_run';
/** Where /mcp's RFC 9728 metadata lives; a 401 on /mcp points AI clients here. */
export const resourceMetadataUrl = env => `${env.APP_ORIGIN}/.well-known/oauth-protected-resource/mcp`;
/**
 * RFC 9728 protected-resource metadata for /mcp (devicebasedauth.org STATUS B17 VX6/AN2): AI
 * clients (Claude, ChatGPT, Claude Code) get their bearer token from devicebasedauth.org, which
 * issues a connector token for cronly.org (spec/credential.md §6d). Scope values are cronly's
 * catalog actions at DBA without the `cronly:` prefix; `session` is never granted to a connector.
 */
export function protectedResourceMetadata(env) {
  return new Response(
    JSON.stringify({
      resource: `${env.APP_ORIGIN}/mcp`,
      authorization_servers: [dbaIssuer(env)].filter(Boolean),
      scopes_supported: USER_SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'cronly MCP server',
      resource_documentation: `${env.APP_ORIGIN}/docs/agents.html`
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*'
      }
    }
  );
}

/** Route MCP tool calls through the same Worker and pass their billing headers back to the client. */
export async function mcpRoute(_route, request, env, auth, context) {
  let lastBalance;
  const result = await mcp(request, env, auth, async (path, method, body, options = {}) => {
    const inner = new Request(new URL(path, request.url), {
      method,
      headers: {
        Authorization: request.headers.get('Authorization'),
        'Content-Type': 'application/json',
        'Idempotency-Key': options.idempotency || request.headers.get('Idempotency-Key') || crypto.randomUUID()
      },
      body: method === 'GET' ? undefined : JSON.stringify(body)
    });
    // The outer request spent its DPoP proof. Reuse the verified identity only in this Worker.
    const response = await context.fetch(auth.dba ? forwardAuth(inner, auth) : inner, env);
    const innerCost = response.headers.get('X-Cost-Microdollars');
    const innerBalance = response.headers.get('X-Balance-Microdollars');
    if (innerCost !== null && Number.isSafeInteger(Number(innerCost))) context.cost += Number(innerCost);
    if (innerBalance !== null && Number.isSafeInteger(Number(innerBalance))) lastBalance = Number(innerBalance);
    return response;
  });
  for (const [name, value] of Object.entries(
    moneyHeaders({ cost_microdollars: context.cost, balance_microdollars: lastBalance })
  )) {
    result.headers.set(name, value);
  }
  return result;
}

/** Stateless Streamable HTTP MCP; each tool reuses the ordinary scoped API. */
export async function mcp(request, env, auth, invoke) {
  assert(
    !auth.session,
    'api_key_required',
    'MCP requires an API key, a devicebasedauth.org credential or connector token',
    403
  );
  const origin = request.headers.get('Origin');
  assert(!origin || origin === env.APP_ORIGIN, 'invalid_origin', 'Origin is not allowed', 403);
  if (request.method === 'GET') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const message = await readJson(request, 32768);
  assert(
    message.jsonrpc === '2.0' && typeof message.method === 'string',
    'invalid_rpc',
    'Invalid JSON-RPC message'
  );
  if (message.id === undefined) return new Response(null, { status: 202 });
  const reply = result => Response.json({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize')
    return reply({
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'cronly', version: '0.1.0' }
    });
  if (message.method === 'ping') return reply({});
  if (message.method === 'tools/list')
    return reply({
      tools: MCP_TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
        name,
        title,
        description,
        inputSchema,
        annotations: { title, ...annotations }
      }))
    });
  if (message.method !== 'tools/call')
    return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
  const tool = MCP_TOOLS.find(t => t.name === message.params?.name);
  if (!tool)
    return Response.json({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Unknown tool' } });
  try {
    return reply(await callTool(tool, message.params, env, invoke));
  } catch (error) {
    return reply({
      content: [{ type: 'text', text: JSON.stringify({ error: error.message, code: error.code }) }],
      isError: true
    });
  }
}

function toolPath(tool, args) {
  let path = tool.path.replace(/:([a-z_]+)/g, (_, key) => encodeURIComponent(args[key]));
  if (!tool.method) {
    const query = new URLSearchParams(args);
    if (query.size) path += `?${query}`;
  }
  return path;
}

async function verifyToolQuote(tool, path, args, body, invoke) {
  const quote = await invoke(`${path}?dry_run=1`, tool.method, body);
  const value = await quote.json();
  const executionMatches =
    !tool.executionQuote ||
    (value.execution_quote_microdollars === args.execution_limit_microdollars &&
      value.definition_hash === args.definition_hash);
  assert(
    quote.ok && value.quote_microdollars === args.quote_microdollars && executionMatches,
    'quote_changed',
    'Quote changed; review the new price',
    409
  );
}

async function callTool(tool, params, env, invoke) {
  const args = params.arguments || {};
  const body = tool.bodyFields
    ? Object.fromEntries(tool.bodyFields.filter(key => args[key] !== undefined).map(key => [key, args[key]]))
    : args;
  for (const field of tool.inputSchema.required) {
    assert(args[field] !== undefined, 'invalid_arguments', `Missing ${field}`);
  }
  const isDryRun = params?._meta?.[DRY_RUN_META] === true;
  if (tool.local === 'docs') {
    return isDryRun
      ? dryRun(tool)
      : { content: [{ type: 'text', text: JSON.stringify(await docsSearch(env, args)) }], isError: false };
  }
  const path = toolPath(tool, args);
  if (isDryRun) return dryRun(tool, path, args, invoke);
  if (tool.quoteFirst) await verifyToolQuote(tool, path, args, body, invoke);
  const response = await invoke(path, tool.method || 'GET', body, { idempotency: args.idempotency_key });
  const result = await response.json();
  // Preserve the original balance-tool account alias.
  if (tool.name === 'balance' && response.ok) result.id = result.account;
  return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !response.ok };
}

const isMicro = n => Number.isSafeInteger(n) && n >= 0;
/** A tool's quote without running it, as the J8 dry-run result (or a tool error). */
async function dryRun(tool, path, args, invoke) {
  if (!tool.dryRun)
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            error: `${tool.name} cannot be quoted without running it`,
            code: 'dry_run_unsupported'
          })
        }
      ],
      isError: true
    };
  const response = await invoke(`${path}?dry_run=1`, tool.method, args);
  const quote = await response.json();
  if (!response.ok || !isMicro(quote.price_microdollars))
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response.ok ? { error: 'No quote was given', code: 'dry_run_failed' } : quote)
        }
      ],
      isError: true
    };
  const data = {
    dry_run: true,
    operation: quote.operation ?? tool.name,
    price_microdollars: quote.price_microdollars,
    ...(isMicro(quote.balance_microdollars) ? { balance_microdollars: quote.balance_microdollars } : {}),
    ...(typeof quote.sufficient === 'boolean' ? { sufficient: quote.sufficient } : {})
  };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false };
}
