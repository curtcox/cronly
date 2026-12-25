#!/usr/bin/env node
/**
 * JSDoc type-checking via `tsc --noEmit --checkJs`, verifying operation names (^op-registry),
 * Durable Object RPC bindings/operations (^do-ops), and first-party module contracts.
 *
 *   node scripts/check-types.mjs          check src/, scripts/, spec/, test-utils/ and frontend/js
 *   node scripts/check-types.mjs --json   emit machine-readable type-check metrics
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { runCheckIfMain } from './ratchet-baseline.mjs';

export const VENDOR_PREFIXES = ['src/vendor/', 'frontend/docs-kit/', 'frontend/vendor/'];

/** One project per runtime: the Worker, the pages, and the Node tools and test helpers. */
export const PROJECTS = ['tsconfig.json', 'tsconfig.frontend.json', 'tsconfig.tools.json'];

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

/** Resolves with tsc's output, whether or not it found errors. */
function runTsc(tscBin, project, root) {
  return new Promise(done => {
    execFile(
      tscBin,
      ['--noEmit', '--pretty', 'false', '-p', project],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (_error, stdout, stderr) => done(`${stdout}\n${stderr}`)
    );
  });
}

/** Run `tsc --noEmit --pretty false` for each project at the same time and filter vendored diagnostics. */
export async function checkTypes({ projects = PROJECTS, root = process.cwd() } = {}) {
  const tscBin = resolve(root, 'node_modules/.bin/tsc');
  if (!existsSync(tscBin)) {
    throw new Error(`TypeScript binary not found at ${tscBin}. Run npm install.`);
  }
  const outputs = await Promise.all(projects.map(project => runTsc(tscBin, project, root)));
  const parsed = parseTscOutput(outputs.join('\n'));
  // A bad config or a tsc that did not run reports no file, and must not pass as "no errors".
  const broken = outputs.flatMap(output => output.match(/^error TS\d+: .+$/gm) || []);
  return {
    ok: parsed.firstParty.length === 0 && broken.length === 0,
    errors: [
      ...broken.map(message => ({ file: 'tsc', line: 0, column: 0, code: 'config', message })),
      ...new Map(parsed.firstParty.map(e => [`${e.file}:${e.line}:${e.column}:${e.code}`, e])).values()
    ],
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
