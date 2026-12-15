import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDocs, driftProblems, ROOT } from './build-docs.mjs';
import { collectErrorCodes } from './docs-site.mjs';
import { manifestProblems } from '../../frontend/docs-kit/manifest.js';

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
    expect(entries.find(entry => entry.id === 'cronly:price/run').microdollars).toBe(84);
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
