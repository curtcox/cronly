import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkTypes, parseTscOutput } from './check-types.mjs';

describe('JSDoc TypeScript checking', () => {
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

  it('passes with zero first-party errors on the repository', () => {
    const result = checkTypes();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('rejects invalid operation names and cross-binding DO RPC names', () => {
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
          "doRpc({}, 'ACCOUNTS', 'id', 'bogus-rpc');"
        ].join('\n')
      );
      writeFileSync(
        cfgFile,
        JSON.stringify({
          compilerOptions: {
            noEmit: true,
            allowJs: true,
            checkJs: true,
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            skipLibCheck: true,
            strict: false,
            noImplicitAny: false,
            lib: ['ES2023', 'WebWorker']
          },
          files: [probeFile, join(process.cwd(), 'types/runtime.d.ts')]
        })
      );
      const result = checkTypes({ project: cfgFile });
      const probeErrors = result.errors.filter(e => e.file.endsWith('probe.js'));
      expect(probeErrors.map(e => e.line)).toEqual([4, 5, 6, 7, 8]);
      expect(probeErrors.every(e => e.code === 'TS2345')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
