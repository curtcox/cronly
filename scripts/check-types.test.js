import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTypes, parseTscOutput } from './check-types.mjs';

describe('JSDoc TypeScript checking', () => {
  it('fails when a project config is missing instead of passing with nothing checked', async () => {
    const result = await checkTypes({ projects: ['tsconfig.missing.json'] });
    expect(result.ok).toBe(false);
    expect(result.errors[0].message).toContain('tsconfig.missing.json');
  });

  it('filters vendored diagnostics while preserving first-party errors', () => {
    const sample = [
      "src/vendor/devicebasedauth/verifier.js(10,5): error TS2339: Property 'x' does not exist.",
      "frontend/docs-kit/docs-mcp.js(62,24): error TS2339: Property 'shards' does not exist.",
      "src/api/jobs.js(12,18): error TS2345: Argument of type '\"bogus\"' is not assignable."
    ].join('\n');
    const parsed = parseTscOutput(sample);
    expect(parsed.ignoredVendor).toBe(2);
    expect(parsed.firstParty).toEqual([
      {
        file: 'src/api/jobs.js',
        line: 12,
        column: 18,
        code: 'TS2345',
        message: 'Argument of type \'"bogus"\' is not assignable.'
      }
    ]);
  });

  it('passes with zero first-party errors on the repository', async () => {
    const result = await checkTypes();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects invalid operation names, cross-binding DO RPC names and unchecked missing values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cronly-tsc-probe-'));
    try {
      const toSrc = target => relative(dir, join(process.cwd(), target)).replaceAll('\\', '/');
      const probeFile = join(dir, 'probe.js');
      const cfgFile = join(dir, 'tsconfig.json');
      writeFileSync(
        probeFile,
        [
          `import { price, meterQuote } from '${toSrc('src/utils/pricing.js')}';`,
          `import { metered } from '${toSrc('src/durable-objects/metered.js')}';`,
          `import { doRpc } from '${toSrc('src/rpc/rpc-client.js')}';`,
          "price('not_a_real_op');",
          "meterQuote('not_a_real_op');",
          "metered(null, 'not_a_real_op', {});",
          "doRpc({}, 'JOBS', 'id', 'config');",
          "doRpc({}, 'ACCOUNTS', 'id', 'bogus-rpc');",
          "/** @param {Map<string, string>} m */ export const size = m => m.get('a').length;"
        ].join('\n')
      );
      writeFileSync(
        cfgFile,
        JSON.stringify({
          // The repository's own options, so weakening them fails here.
          extends: join(process.cwd(), 'tsconfig.json'),
          include: [],
          exclude: [],
          files: [probeFile, join(process.cwd(), 'types/runtime.d.ts')]
        })
      );
      const result = await checkTypes({ projects: [cfgFile] });
      const probeErrors = result.errors.filter(e => e.file.endsWith('probe.js'));
      expect(probeErrors.map(e => e.line)).toEqual([4, 5, 6, 7, 8, 9]);
      expect(probeErrors.slice(0, 5).every(e => e.code === 'TS2345')).toBe(true);
      expect(probeErrors[5].code).toBe('TS2532');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
