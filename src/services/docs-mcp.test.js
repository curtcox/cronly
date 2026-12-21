import { it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { mcp, toolCatalog } from '../api/mcp.js';
import { resetDocsCache } from './docs-mcp.js';

// The published docs files, served the way the assets binding serves frontend/.
const assets = (seen = []) => ({
  fetch: async request => {
    const path = new URL(request.url).pathname; seen.push(path);
    try { return new Response(readFileSync(new URL(`../../frontend${path}`, import.meta.url))); } catch { return new Response('not found', { status: 404 }); }
  }
});
const call = (env, args, meta) => {
  const req = new Request('https://cronly.org/mcp', {
    method: 'POST',
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'docs_search', arguments: args, ...(meta ? { _meta: meta } : {}) }
    })
  });
  return mcp(req, env, { session: false, scopes: ['read'] }, async () => {
    throw new Error('docs_search must not call the API');
  });
};
beforeEach(() => resetDocsCache());

it('docs_search answers from the published search index, free and without calling the API', async () => {
  const seen = [];
  const env = { APP_ORIGIN: 'https://cronly.org', ASSETS: assets(seen) };
  const response = await call(env, { query: 'GET /api/runs' });
  expect(response.headers.get('X-Cost-Microdollars')).toBe(null);
  const result = (await response.json()).result;
  expect(result.isError).toBe(false);
  const found = JSON.parse(result.content[0].text);
  expect(found.results[0]).toMatchObject({ id: 'cronly:op/get__api_runs', kind: 'operation', url: expect.stringMatching(/^https:\/\/cronly\.org\/docs\/api\/operations(-\d+)?\.html#get__api_runs$/) });
  expect(seen).toContain('/docs/search-index.json');
  const errors = JSON.parse((await (await call(env, { query: 'body_too_large', kind: 'error', limit: 3 })).json()).result.content[0].text);
  expect(errors.results.length).toBeLessThanOrEqual(3);
  expect(errors.results.every(entry => entry.kind === 'error')).toBe(true);
  expect(errors.results[0].id).toBe('cronly:error/body_too_large');
});

it('docs_search refuses bad arguments, dry runs and missing docs as tool errors', async () => {
  const env = { APP_ORIGIN: 'https://cronly.org', ASSETS: assets() };
  const text = async response => JSON.parse((await response.json()).result.content[0].text);
  expect(await text(await call(env, {}))).toMatchObject({ code: 'invalid_arguments' });
  expect(await text(await call(env, { query: 'x', kind: 'NOT A KIND' }))).toMatchObject({ code: 'invalid_arguments' });
  expect(await text(await call(env, { query: 'cron' }, { 'org.devicebasedauth/dry_run': true }))).toMatchObject({ code: 'dry_run_unsupported' });
  resetDocsCache();
  expect(await text(await call({ APP_ORIGIN: 'https://cronly.org' }, { query: 'cron' }))).toMatchObject({ code: 'docs_unavailable' });
});

it('lists docs_search in the catalog as free, read-only and needing no scope', () => {
  const tool = toolCatalog().tools.find(entry => entry.name === 'docs_search');
  expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  expect(tool.securitySchemes).toEqual([{ type: 'oauth2' }]);
  expect(tool.inputSchema.required).toEqual(['query']);
  expect(tool.dry_run).toBeUndefined();
});
