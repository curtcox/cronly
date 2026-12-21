#!/usr/bin/env node
/**
 * JSDoc type-checking via `tsc --noEmit --checkJs`, verifying operation names (^op-registry),
 * Durable Object RPC bindings/operations (^do-ops), and first-party module contracts.
 *
 *   node scripts/check-types.mjs          check all first-party src/ modules
 *   node scripts/check-types.mjs --json   emit machine-readable type-check metrics
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCheckIfMain } from './ratchet-baseline.mjs';

export const VENDOR_PREFIXES = ['src/vendor/', 'frontend/docs-kit/'];

const DIAG_LINE = /^([^(\n]+)\((\d+),(\d+)\): error (TS\d+): (.+)$/;

/**
 * Parse `tsc --pretty false` output into structured diagnostic records, skipping vendored files.
 * @param {string} output
 * @param {string[]} [vendorPrefixes]
 */
export function parseTscOutput(output, vendorPrefixes = VENDOR_PREFIXES) {
  const all = [];
  const firstParty = [];
  let ignoredVendor = 0;

  for (const rawLine of output.split(/\r?\n/)) {
    const match = DIAG_LINE.exec(rawLine);
    if (!match) continue;
    const [, rawFile, line, column, code, message] = match;
    const file = rawFile.replaceAll('\\', '/');
    const entry = { file, line: Number(line), column: Number(column), code, message };
    all.push(entry);
    if (vendorPrefixes.some(prefix => file.startsWith(prefix))) {
      ignoredVendor += 1;
    } else {
      firstParty.push(entry);
    }
  }
  return { firstParty, ignoredVendor, totalRaw: all.length };
}

/** Run `tsc --noEmit --pretty false` for a project tsconfig and filter vendored diagnostics. */
export function checkTypes({ project = 'tsconfig.json', root = process.cwd() } = {}) {
  const tscBin = resolve(root, 'node_modules/.bin/tsc');
  if (!existsSync(tscBin)) {
    throw new Error(`TypeScript binary not found at ${tscBin}. Run npm install.`);
  }
  let output = '';
  try {
    output = execFileSync(tscBin, ['--noEmit', '--pretty', 'false', '-p', project], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (error) {
    output = `${error.stdout || ''}\n${error.stderr || ''}`;
  }
  const parsed = parseTscOutput(output);
  return {
    ok: parsed.firstParty.length === 0,
    errors: parsed.firstParty,
    ignoredVendor: parsed.ignoredVendor
  };
}

runCheckIfMain(import.meta.url, {
  check: () => checkTypes(),
  failureTitle: 'TypeScript checkJs failed',
  formatFailure: result =>
    result.errors.map(e => `  ${e.file}:${e.line}:${e.column} ${e.code}: ${e.message}`).join('\n'),
  okMessage: result =>
    `✓ TypeScript checkJs passed (0 first-party errors; ${result.ignoredVendor} vendored diagnostics ignored).`,
  jsonReport: result => ({
    ok: result.ok,
    errorCount: result.errors.length,
    ignoredVendor: result.ignoredVendor,
    errors: result.errors
  })
});
