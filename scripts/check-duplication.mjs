#!/usr/bin/env node
/**
 * Duplicate-code detection with a shrinking baseline (like scripts/check-file-sizes.mjs).
 *
 *   node scripts/check-duplication.mjs                   check tracked JS/MJS sources against the baseline
 *   node scripts/check-duplication.mjs --update-baseline lower or drop baseline entries after deduplicating
 *   node scripts/check-duplication.mjs --write-baseline  grandfather current clone pairs (new rule adoption only)
 *   node scripts/check-duplication.mjs --json            emit machine-readable duplication metrics
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getJscpdReport } from 'jscpd';

export const BASELINE_PATH = 'scripts/duplication-baseline.json';
export const TARGET_DIRS = ['src', 'frontend/js', 'scripts'];
export const IGNORE_GLOBS = ['**/vendor/**', '**/docs-kit/**', '**/*.test.js', '**/node_modules/**'];
export const MIN_TOKENS = 50;
export const MIN_LINES = 5;

const UPDATE_HINT = 'npm run check:duplication -- --update-baseline';

function sortKeys(record) {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/** Normalize a jscpd file path to a repo-relative POSIX path. */
function normalizePath(filePath, root) {
  const full = resolve(root, filePath);
  return relative(root, full).replaceAll('\\', '/');
}

/**
 * Aggregate jscpd duplicate entries into `{ "a <-> b": totalDuplicatedLines }`.
 * @param {Array<{ firstFile: { name: string }, secondFile: { name: string }, lines: number }>} duplicates
 * @param {string} [root]
 * @returns {Record<string, number>}
 */
export function aggregateClones(duplicates, root = process.cwd()) {
  const pairs = {};
  for (const dup of duplicates) {
    const a = normalizePath(dup.firstFile.name, root);
    const b = normalizePath(dup.secondFile.name, root);
    const key = [a, b].sort().join(' <-> ');
    pairs[key] = (pairs[key] || 0) + dup.lines;
  }
  return sortKeys(pairs);
}

/**
 * Compare current clone pairs against the grandfathered baseline.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} baseline
 * @returns {{ added: Array<{ pair: string, lines: number }>, grew: Array<{ pair: string, lines: number, allowed: number }>, stale: Array<{ pair: string, allowed: number, lines: number, reason: 'fixed' | 'shrank' }> }}
 */
export function checkDuplication(current, baseline) {
  const added = [];
  const grew = [];
  const stale = [];
  for (const [pair, lines] of Object.entries(current)) {
    const allowed = baseline[pair];
    if (allowed === undefined) added.push({ pair, lines });
    else if (lines > allowed) grew.push({ pair, lines, allowed });
  }
  for (const [pair, allowed] of Object.entries(baseline)) {
    const lines = current[pair] ?? 0;
    if (lines === 0) stale.push({ pair, allowed, lines, reason: 'fixed' });
    else if (lines < allowed) stale.push({ pair, allowed, lines, reason: 'shrank' });
  }
  return { added, grew, stale };
}

/**
 * Tighten a baseline after deduplicating: entries only shrink or disappear, never grow or appear.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} baseline
 * @returns {Record<string, number>}
 */
export function tightenBaseline(current, baseline) {
  const next = {};
  for (const [pair, allowed] of Object.entries(baseline)) {
    const lines = current[pair] ?? 0;
    if (lines > 0) next[pair] = Math.min(lines, allowed);
  }
  return sortKeys(next);
}

/** Read the baseline file from disk. */
export function readBaseline(path = BASELINE_PATH) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return data.pairs || {};
}

/** Write the baseline file to disk in canonical sorted JSON. */
export function writeBaseline(pairs, path = BASELINE_PATH) {
  const doc = {
    note:
      'Grandfathered duplicate-code line counts by file pair; entries may only shrink or be removed. ' +
      `Run \`${UPDATE_HINT}\` after deduplicating.`,
    pairs: sortKeys(pairs)
  };
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
}

/** Run jscpd over the configured first-party JS/MJS directories. */
export async function scanRepository(root = process.cwd()) {
  const args = [
    '--min-tokens',
    String(MIN_TOKENS),
    '--min-lines',
    String(MIN_LINES),
    '--ignore',
    IGNORE_GLOBS.join(','),
    ...TARGET_DIRS.map(dir => resolve(root, dir))
  ];
  const report = await getJscpdReport(args);
  const duplicates = report?.duplicates || [];
  const total = report?.statistics?.total || {
    clones: duplicates.length,
    duplicatedLines: 0,
    duplicatedTokens: 0,
    lines: 0,
    percentage: 0,
    sources: 0
  };
  return {
    pairs: aggregateClones(duplicates, root),
    duplicates,
    total
  };
}

function formatFailure(result) {
  const lines = [];
  for (const item of result.added) {
    lines.push(`  new clone: ${item.pair} (${item.lines} duplicated lines)`);
  }
  for (const item of result.grew) {
    lines.push(`  grew: ${item.pair} (${item.lines} lines, baseline ${item.allowed})`);
  }
  for (const item of result.stale) {
    const detail = item.reason === 'fixed' ? 'fixed' : `shrank to ${item.lines}`;
    lines.push(`  stale baseline: ${item.pair} (${detail}, baseline ${item.allowed}) — run ${UPDATE_HINT}`);
  }
  return lines.join('\n');
}

async function main(argv) {
  const writeAll = argv.includes('--write-baseline');
  const update = argv.includes('--update-baseline');
  const asJson = argv.includes('--json');

  const scan = await scanRepository();
  if (writeAll) {
    writeBaseline(scan.pairs);
    console.log(`Wrote ${Object.keys(scan.pairs).length} grandfathered clone pair(s) to ${BASELINE_PATH}.`);
    return 0;
  }
  const baseline = readBaseline();
  if (update) {
    const next = tightenBaseline(scan.pairs, baseline);
    writeBaseline(next);
    console.log(`Updated ${BASELINE_PATH}: ${Object.keys(next).length} pair(s) remaining.`);
    return 0;
  }

  const result = checkDuplication(scan.pairs, baseline);
  const ok = !result.added.length && !result.grew.length && !result.stale.length;
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          clones: scan.total.clones,
          duplicatedLines: scan.total.duplicatedLines,
          percentage: Number(scan.total.percentage.toFixed(2)),
          sources: scan.total.sources,
          baselinePairs: Object.keys(baseline).length,
          baselineLines: Object.values(baseline).reduce((sum, n) => sum + n, 0),
          ...result
        },
        null,
        2
      )
    );
    return ok ? 0 : 1;
  }
  if (!ok) {
    console.error('Duplicate-code check failed:\n' + formatFailure(result));
    return 1;
  }
  console.log(
    `✓ Duplication within baseline (${scan.total.clones} clones, ${scan.total.duplicatedLines} lines / ${scan.total.percentage.toFixed(2)}% across ${scan.total.sources} files).`
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
