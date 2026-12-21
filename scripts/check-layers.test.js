import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkLayers, extractImports, findCycles, layerOf } from './check-layers.mjs';

describe('import layer enforcement', () => {
  it('classifies declared layers and rejects unknown directories', () => {
    expect(layerOf('index.js')).toBe('entry');
    expect(layerOf('platform.js')).toBe('entry');
    expect(layerOf('api/jobs.js')).toBe('api');
    expect(layerOf('durable-objects/account-do.js')).toBe('durable-objects');
    expect(layerOf('rpc/rpc-client.js')).toBe('rpc');
    expect(layerOf('utils/pricing.js')).toBe('utils');
    expect(layerOf('stray.js')).toBeNull();
    expect(layerOf('mystery/file.js')).toBeNull();
  });

  it('extracts static imports, re-exports, and dynamic imports', () => {
    const source = [
      "import a from './a.js';",
      "export { b } from './b.js';",
      "export * from './c.js';",
      "async function load() { return import('./d.js'); }",
      'async function bad(x) { return import(x); }'
    ].join('\n');
    const result = extractImports(source);
    expect(result.specifiers.map(s => s.value)).toEqual(['./a.js', './b.js', './c.js', './d.js']);
    expect(result.dynamicErrors).toHaveLength(1);
  });

  it('detects layer boundary violations, external escapes, and cycles in a synthetic tree', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cronly-layers-'));
    try {
      for (const sub of ['src/api', 'src/durable-objects', 'src/utils', 'src/services', 'other']) {
        mkdirSync(join(dir, sub), { recursive: true });
      }
      writeFileSync(join(dir, 'src/durable-objects/store.js'), "export const x = 1;\n");
      writeFileSync(join(dir, 'src/api/route.js'), "import { x } from '../durable-objects/store.js';\nexport const y = x;\n");
      writeFileSync(join(dir, 'src/utils/a.js'), "import { b } from './b.js';\nexport const a = b;\n");
      writeFileSync(join(dir, 'src/utils/b.js'), "import { a } from './a.js';\nexport const b = a;\n");
      writeFileSync(join(dir, 'other/secret.js'), 'export const s = 1;\n');
      writeFileSync(join(dir, 'src/services/escape.js'), "import { s } from '../../other/secret.js';\nexport const z = s;\n");

      const result = checkLayers(dir);
      expect(result.ok).toBe(false);
      expect(result.violations.some(v => v.includes("Layer 'api' may not import 'durable-objects'"))).toBe(true);
      expect(result.violations.some(v => v.includes("imports outside src/: 'other/secret.js'"))).toBe(true);
      expect(result.cycles).toEqual([['src/utils/a.js', 'src/utils/b.js', 'src/utils/a.js']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports canonical cycle paths once', () => {
    const graph = new Map([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['a']]
    ]);
    expect(findCycles(graph)).toEqual([['a', 'b', 'c', 'a']]);
  });

  it('verifies the real repository conforms to AGENTS.md layers with zero cycles', () => {
    const result = checkLayers();
    expect(result.violations).toEqual([]);
    expect(result.cycles).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.files).toBeGreaterThan(100);
  });
});
