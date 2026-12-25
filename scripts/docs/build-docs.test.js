import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildDocs, driftProblems, ROOT } from './build-docs.mjs';
import { collectErrorCodes, buildDocsSite } from './docs-site.mjs';
import { manifestProblems } from '../../frontend/docs-kit/manifest.js';
import { PRICES } from '../../src/utils/pricing.js';

describe('docs manifest and search index (DBA B18 DX6)', () => {
  it('builds without problems and matches the committed files (node scripts/docs/build-docs.mjs)', async () => {
    const { files, problems } = await buildDocs();
    expect(problems).toEqual([]);
    expect(driftProblems(files)).toEqual([]);
  });
  it('publishes a valid dba-docs/1 manifest covering every route, price and tool', async () => {
    const { files } = await buildDocs();
    const head = JSON.parse(files.get('frontend/docs/manifest.json'));
    const parts = head.shards ? head.shards.map(path => JSON.parse(files.get(`frontend${path}`))) : [head];
    const entries = parts.flatMap(part => { expect(manifestProblems(part)).toEqual([]); return part.entries; });
    const ids = new Set(entries.map(entry => entry.id));
    const spec = JSON.parse(readFileSync(join(ROOT, 'frontend/openapi.json'), 'utf8'));
    for (const methods of Object.values(spec.paths)) for (const op of Object.values(methods)) expect(ids.has(`cronly:op/${op.operationId}`), op.operationId).toBe(true);
    for (const tool of JSON.parse(readFileSync(join(ROOT, 'frontend/mcp/tools.json'), 'utf8')).tools) expect(ids.has(`cronly:tool/${tool.name}`)).toBe(true);
    expect(entries.find(entry => entry.id === 'cronly:op/post__api_keys').billable).toBe(null);
    expect(entries.find(entry => entry.id === 'cronly:price/run').microdollars).toBe(PRICES.run);
    expect(head.origin).toBe('https://cronly.org');
  });
  it('indexes entries and guide sections, with the sibling origins for federated search', async () => {
    const { files } = await buildDocs();
    const head = JSON.parse(files.get('frontend/docs/search-index.json'));
    expect(head.siblings).toContain('https://devicebasedauth.org');
    const records = (head.shards || []).flatMap(path => JSON.parse(files.get(`frontend${path}`)).records).concat(head.records || []);
    expect(records.find(record => record.id === 'cronly:op/get__api_runs').exact).toContain('GET /api/runs');
    expect(records.some(record => record.kind === 'section' && record.id.startsWith('cronly:guide/getting-started#'))).toBe(true);
    for (const name of files.keys()) expect(Buffer.byteLength(files.get(name)), name).toBeLessThan(64 * 1024);
  });
  it('collects error codes with the status on the same line', () => {
    const path = join(ROOT, 'src/utils/errors.js');
    const codes = collectErrorCodes([path]);
    expect(codes.get('body_too_large')).toMatchObject({ status: 413 });
  });
  it('serves the manifest and index to the other sites', () => {
    const headers = readFileSync(join(ROOT, 'frontend/_headers'), 'utf8');
    expect(headers).toMatch(/\/docs\/manifest\*\n {2}Access-Control-Allow-Origin: \*/);
    expect(headers).toMatch(/\/docs\/search-index\*\n {2}Access-Control-Allow-Origin: \*/);
  });
});

describe('docs second pass: Markdown pages, cross-site links and llms docs (^docs-second)', () => {
  it('renders the Markdown pages at their old URLs, with their sections searchable', async () => {
    const { files } = await buildDocs();
    for (const name of ['index', 'agents']) expect(files.get(`frontend/docs/${name}.html`), name).toMatch(/<main class="legal">/);
    expect(files.get('frontend/docs/index.html')).toContain('<div data-docs-search></div>');
    const head = JSON.parse(files.get('frontend/docs/search-index.json'));
    const records = (head.shards || []).flatMap(path => JSON.parse(files.get(`frontend${path}`)).records);
    expect(records.some(record => record.id.startsWith('cronly:guide/agents#') && record.kind === 'section')).toBe(true);
  });
  it('links routes into the generated reference and other sites\' ids to absolute URLs', async () => {
    const { files } = await buildDocs();
    const agents = files.get('frontend/docs/agents.html');
    expect(agents).toMatch(/href="\/docs\/api\/operations(-\d+)?\.html#post__api_keys" data-ref="cronly:op\/post__api_keys"/);
    expect(agents).toContain('href="https://devicebasedauth.org/docs/concepts/broker.html" data-ref="dba:concept/broker"');
    expect(files.get('frontend/docs/concepts/trigger.html')).toContain('href="https://subetha.us/docs/cronly-webhooks.html"');
  });
  it('lists every MCP tool on the agents page', async () => {
    const page = readFileSync(join(ROOT, 'docs/pages/agents.md'), 'utf8');
    for (const tool of JSON.parse(readFileSync(join(ROOT, 'frontend/mcp/tools.json'), 'utf8')).tools) expect(page, tool.name).toContain(`(cronly:tool/${tool.name})`);
  });
  it('fails the build on a link to an id no manifest has', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cronly-docs-'));
    mkdirSync(join(root, 'pages'));
    writeFileSync(join(root, 'pages/bad.md'), '---\nid: cronly:guide/bad\ntitle: Bad\nsummary: A page with bad links.\n---\nSee [sign-in](dba:concept/sign-in) and [nothing](hashbin:concept/no-such-thing).\n');
    cpSync(join(ROOT, 'docs/site-manifests'), join(root, 'manifests'), { recursive: true });
    const { problems, files } = await buildDocsSite({ root, site: 'cronly', origin: 'https://cronly.org', siblings: [], entries: [], pagesDir: 'pages', siblingManifestsDir: 'manifests', layout: ({ body }) => `<main>${body}</main>` });
    expect(problems).toEqual(['cronly:guide/bad body: link to hashbin:concept/no-such-thing does not resolve']);
    expect(files.get('frontend/docs/bad.html')).toContain('href="https://devicebasedauth.org/docs/concepts/sign-in.html"');
  });
  it('writes the llms docs and links them from llms.txt', async () => {
    const { files } = await buildDocs();
    expect(files.get('frontend/llms-docs.txt')).toMatch(/^# cronly\.org docs for agents/);
    expect(files.get('frontend/llms-docs.txt')).toContain('### Trigger (cronly:concept/trigger)');
    expect(files.get('frontend/llms-docs-index.txt')).toContain('- cronly:tool/docs_search: Search the docs https://cronly.org/docs/api/tools.html#docs_search');
    const llms = readFileSync(join(ROOT, 'frontend/llms.txt'), 'utf8');
    expect(llms).toContain('https://cronly.org/llms-docs.txt');
    expect(llms).toContain('https://cronly.org/llms-docs-index.txt');
  });
});

describe('runnable examples (docs/examples/, the kit\'s node/examples.mjs)', () => {
  it('publishes each example as an entry, a page, a bundle, an index card, a search record and in llms-docs.txt', async () => {
    const { files, entries } = await buildDocs();
    const entry = entries.find(item => item.id === 'cronly:example/jobs-and-account');
    expect(entry).toMatchObject({ kind: 'example', url: '/docs/examples/jobs-and-account.html' });
    expect(JSON.parse(files.get('frontend/docs/manifest-example.json')).entries.map(item => item.id)).toContain(entry.id);
    expect(files.get('frontend/docs/examples/jobs-and-account.html')).toContain('<h2>What you should see</h2>');
    const bundle = JSON.parse(files.get('frontend/docs/examples/jobs-and-account.json'));
    expect(bundle).toMatchObject({ format: 'dba-docs-example/1', id: entry.id, cost: 2000 });
    expect(bundle.transcript.calls.length).toBeGreaterThan(0);
    expect(files.get('frontend/docs/examples/index.html')).toContain('href="jobs-and-account.html"');
    const head = JSON.parse(files.get('frontend/docs/search-index.json'));
    expect((head.shards || []).flatMap(path => JSON.parse(files.get(`frontend${path}`)).records).some(record => record.id === entry.id)).toBe(true);
    expect(files.get('frontend/llms-docs.txt')).toContain('### Your cronly account and jobs (cronly:example/jobs-and-account)');
  });
});
