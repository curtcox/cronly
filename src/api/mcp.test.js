import { it, expect } from 'vitest';
import { mcp, toolCatalog } from './mcp.js';
it('initializes stateless MCP, lists tools and denies foreign origins', async () => {
  const request = (body, origin) => new Request('https://cronly.org/mcp', { method: 'POST', headers: origin ? { Origin: origin } : {}, body: JSON.stringify(body) });
  const env = { APP_ORIGIN: 'https://cronly.org' }; const auth = { account: 'a', session: false, scopes: ['run'] };
  const response = await mcp(request({ jsonrpc: '2.0', id: 1, method: 'initialize' }), env, auth);
  expect(await response.json()).toMatchObject({ result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } });
  const tools = await mcp(request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), env, auth); expect((await tools.json()).result.tools).toHaveLength(15);
  await expect(mcp(request({ jsonrpc: '2.0', id: 3, method: 'ping' }, 'https://evil.example'), env, auth)).rejects.toMatchObject({ status: 403 });
  expect((await mcp(request({ jsonrpc: '2.0', method: 'notifications/initialized' }), env, auth)).status).toBe(202);
});
it('never applies a proposal when its reviewed quote changed', async () => {
  let calls = 0;
  const req = new Request('https://cronly.org/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'apply_change', arguments: { id: 'p', quote_microdollars: 100 } }
    })
  });
  const response = await mcp(req, { APP_ORIGIN: 'https://cronly.org' }, { session: false }, async () => {
    calls++;
    return Response.json({ quote_microdollars: 200 });
  });
  expect(calls).toBe(1); expect((await response.json()).result.isError).toBe(true);
});

it('binds one-shot review to its definition and price and forwards one stable operation key', async () => {
  const args = { name: 'j', at: '2026-12-03T12:00:00Z', input: { case: 'x' }, quote_microdollars: 100, execution_limit_microdollars: 79, definition_hash: 'reviewed', idempotency_key: 'stable' };
  const request = () => new Request('https://cronly.org/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'schedule_one_shot', arguments: args } }) });
  const calls = [];
  const invoke = async (path, method, body, options) => {
    calls.push({ path, method, body, options });
    return Response.json(path.includes('dry_run') ? { quote_microdollars: 100, execution_quote_microdollars: 79, definition_hash: 'reviewed' } : { once: { id: 'id' } });
  };
  const result = await mcp(request(), { APP_ORIGIN: 'https://cronly.org' }, { session: false }, invoke);
  expect((await result.json()).result.isError).toBe(false);
  expect(calls).toHaveLength(2); expect(calls[1].options).toEqual({ idempotency: 'stable' });
  expect(calls[1].body).toEqual({ at: args.at, input: args.input, definition_hash: 'reviewed', execution_limit_microdollars: 79 });
  let count = 0;
  const stale = await mcp(request(), { APP_ORIGIN: 'https://cronly.org' }, { session: false }, async () => { count++; return Response.json({ quote_microdollars: 100, execution_quote_microdollars: 79, definition_hash: 'changed' }); });
  expect((await stale.json()).result.isError).toBe(true); expect(count).toBe(1);
});

it('publishes a tool catalog with every hint explicit, matching frontend/mcp/tools.json (npm run docs:generate)', async () => {
  const { readFile } = await import('node:fs/promises');
  const catalog = toolCatalog();
  expect(JSON.parse(await readFile(new URL('../../frontend/mcp/tools.json', import.meta.url), 'utf8'))).toEqual(catalog);
  for (const tool of catalog.tools) for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) expect(typeof tool.annotations[hint], `${tool.name} ${hint}`).toBe('boolean');
  const listed = await (await mcp(new Request('https://cronly.org/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }), { APP_ORIGIN: 'https://cronly.org' }, { session: false }, async () => null)).json();
  expect(listed.result.tools.find(t => t.name === 'run_job').annotations).toMatchObject({ title: 'Run job', readOnlyHint: false, openWorldHint: true });
});
it('marks only the tools that answer the J8 dry run in the catalog', () => {
  expect(toolCatalog().tools.filter(t => t.dry_run).map(t => t.name).sort()).toEqual(['prose_to_cron', 'run_job']);
});
