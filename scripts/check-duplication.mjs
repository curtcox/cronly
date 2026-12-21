#!/usr/bin/env node
/**
 * Duplicate-code detection with a shrinking baseline (like scripts/check-file-sizes.mjs).
 *
 *   node scripts/check-duplication.mjs                   check tracked JS/MJS sources against the baseline
 *   node scripts/check-duplication.mjs --update-baseline lower or drop baseline entries after deduplicating
 *   node scripts/check-duplication.mjs --write-baseline  grandfather current clone pairs (new rule adoption only)
 *   node scripts/check-duplication.mjs --json            emit machine-readable duplication metrics
 */
import { relative, resolve } from 'node:path';
import { getJscpdReport } from 'jscpd';
import {
  diffNumericBaseline,
  formatRatchetFailure,
  readBaselineField,
  runRatchetIfMain,
  sortKeys,
  tightenNumericBaseline,
  writeBaselineDoc
} from './ratchet-baseline.mjs';

export const BASELINE_PATH = 'scripts/duplication-baseline.json';
export const TARGET_DIRS = ['src', 'frontend/js', 'scripts'];
export const IGNORE_GLOBS = ['**/vendor/**', '**/docs-kit/**', '**/*.test.js', '**/node_modules/**'];
export const MIN_TOKENS = 50;
export const MIN_LINES = 5;

const UPDATE_HINT = 'npm run check:duplication -- --update-baseline';

function normalizePath(filePath, root) {
  return relative(root, resolve(root, filePath)).replaceAll('\\', '/');
}

/** Aggregate jscpd duplicate entries into `{ "a <-> b": totalDuplicatedLines }`. */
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

/** Compare current clone pairs against the grandfathered baseline. */
export function checkDuplication(current, baseline) {
  const diff = diffNumericBaseline(current, baseline);
  return {
    added: diff.added.map(({ key, value }) => ({ pair: key, lines: value })),
    grew: diff.grew.map(({ key, value, allowed }) => ({ pair: key, lines: value, allowed })),
    stale: diff.stale.map(({ key, allowed, value, reason }) => ({ pair: key, allowed, lines: value, reason }))
  };
}

/** Tighten a baseline after deduplicating: entries only shrink or disappear, never grow or appear. */
export const tightenBaseline = tightenNumericBaseline;

/** Read the baseline file from disk. */
export const readBaseline = (path = BASELINE_PATH) => readBaselineField(path, 'pairs');

/** Write the baseline file to disk in canonical sorted JSON. */
export function writeBaseline(pairs, path = BASELINE_PATH) {
  writeBaselineDoc(path, {
    note:
      'Grandfathered duplicate-code line counts by file pair; entries may only shrink or be removed. ' +
      `Run \`${UPDATE_HINT}\` after deduplicating.`,
    pairs: sortKeys(pairs)
  });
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
  return { pairs: aggregateClones(duplicates, root), duplicates, total };
}

const formatFailure = result =>
  formatRatchetFailure(result, {
    addedLabel: 'new clone',
    describe: item => item.pair,
    countOf: item => `${item.lines} lines`,
    updateHint: UPDATE_HINT
  });

runRatchetIfMain(import.meta.url, {
  baselinePath: BASELINE_PATH,
  itemNoun: 'clone pair',
  scan: async () => {
    const result = await scanRepository();
    return { current: result.pairs, total: result.total };
  },
  read: () => readBaseline(),
  write: pairs => writeBaseline(pairs),
  tighten: tightenBaseline,
  check: checkDuplication,
  failureTitle: 'Duplicate-code check failed',
  formatFailure,
  okMessage: ({ total }) =>
    `✓ Duplication within baseline (${total.clones} clones, ${total.duplicatedLines} lines / ${total.percentage.toFixed(2)}% across ${total.sources} files).`,
  jsonReport: ({ total }, baseline, diff, ok) => ({
    ok,
    clones: total.clones,
    duplicatedLines: total.duplicatedLines,
    percentage: Number(total.percentage.toFixed(2)),
    sources: total.sources,
    baselinePairs: Object.keys(baseline).length,
    baselineLines: Object.values(baseline).reduce((sum, n) => sum + n, 0),
    ...diff
  })
});
