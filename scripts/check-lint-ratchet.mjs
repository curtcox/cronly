#!/usr/bin/env node
/**
 * Stricter ESLint density and complexity ratchet with a shrinking baseline.
 *
 *   node scripts/check-lint-ratchet.mjs                   check first-party JS/MJS against the baseline
 *   node scripts/check-lint-ratchet.mjs --update-baseline lower or drop entries after cleaning up files
 *   node scripts/check-lint-ratchet.mjs --write-baseline  grandfather current counts (new rule adoption only)
 *   node scripts/check-lint-ratchet.mjs --json            emit machine-readable density/complexity metrics
 */
import { relative } from 'node:path';
import { ESLint } from 'eslint';
import globals from 'globals';
import {
  formatRatchetFailure,
  readBaselineField,
  runRatchetIfMain,
  sortKeys,
  writeBaselineDoc
} from './ratchet-baseline.mjs';

export const BASELINE_PATH = 'scripts/lint-baseline.json';
export const TARGET_DIRS = ['src', 'scripts', 'frontend/js', 'test-utils'];
/** @type {import('eslint').Linter.RulesRecord} */
export const STRICT_RULES = {
  'max-len': ['error', { code: 160, ignoreUrls: true }],
  'max-statements-per-line': ['error', { max: 1 }],
  complexity: ['error', 15]
};
const RULE_NAMES = Object.keys(STRICT_RULES).sort();
const UPDATE_HINT = 'npm run check:lint-ratchet -- --update-baseline';

function isFirstPartyNonTest(repoRel) {
  if (repoRel.endsWith('.test.js')) return false;
  if (repoRel.includes('/vendor/') || repoRel.startsWith('src/vendor/')) return false;
  if (repoRel.includes('/docs-kit/')) return false;
  return true;
}

/** Scan first-party non-test JS/MJS files under TARGET_DIRS using STRICT_RULES. */
export async function scanLintDensity(root = process.cwd()) {
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      { ignores: ['frontend/vendor/**'] },
      {
        files: ['**/*.js', '**/*.mjs'],
        languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.browser, ...globals.node } },
        linterOptions: { reportUnusedDisableDirectives: 'off' },
        rules: STRICT_RULES
      }
    ]
  });
  const results = await eslint.lintFiles(TARGET_DIRS);
  const counts = {};
  const totals = Object.fromEntries(RULE_NAMES.map(rule => [rule, 0]));
  let filesScanned = 0;

  for (const report of results) {
    const rel = relative(root, report.filePath).replaceAll('\\', '/');
    if (!isFirstPartyNonTest(rel)) continue;
    filesScanned += 1;
    const perRule = {};
    for (const msg of report.messages) {
      if (!msg.ruleId || !Object.hasOwn(STRICT_RULES, msg.ruleId)) continue;
      perRule[msg.ruleId] = (perRule[msg.ruleId] || 0) + 1;
      totals[msg.ruleId] += 1;
    }
    if (Object.keys(perRule).length > 0) counts[rel] = sortKeys(perRule);
  }
  return { counts: sortKeys(counts), totals, filesScanned };
}

/** Compare current per-file rule counts against the shrinking baseline. */
export function checkLintRatchet(current, baseline) {
  const added = [];
  const grew = [];
  const stale = [];

  for (const [file, rules] of Object.entries(current)) {
    const allowedFile = baseline[file] || {};
    for (const [rule, count] of Object.entries(rules)) {
      const allowed = allowedFile[rule];
      if (allowed === undefined) added.push({ file, rule, count });
      else if (count > allowed) grew.push({ file, rule, count, allowed });
    }
  }
  for (const [file, rules] of Object.entries(baseline)) {
    const actualFile = current[file] || {};
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = actualFile[rule] ?? 0;
      if (count === 0) stale.push({ file, rule, allowed, count, reason: 'fixed' });
      else if (count < allowed) stale.push({ file, rule, allowed, count, reason: 'shrank' });
    }
  }
  return { added, grew, stale };
}

/** Lower or drop baseline entries after cleanup; never add or raise entries. */
export function tightenLintBaseline(current, baseline) {
  const next = {};
  for (const [file, rules] of Object.entries(baseline)) {
    const actualFile = current[file] || {};
    const nextFile = {};
    for (const [rule, allowed] of Object.entries(rules)) {
      const count = actualFile[rule] ?? 0;
      if (count > 0) nextFile[rule] = Math.min(count, allowed);
    }
    if (Object.keys(nextFile).length > 0) next[file] = sortKeys(nextFile);
  }
  return sortKeys(next);
}

/** Read the lint baseline file from disk. */
export const readLintBaseline = (path = BASELINE_PATH) => readBaselineField(path, 'files');

/** Write the lint baseline file in canonical sorted JSON. */
export function writeLintBaseline(files, path = BASELINE_PATH) {
  writeBaselineDoc(path, {
    note:
      'Grandfathered counts for strict ESLint density/complexity rules; entries may only shrink or be removed. ' +
      `Run \`${UPDATE_HINT}\` after refactoring.`,
    rules: { 'max-len': 160, 'max-statements-per-line': 1, complexity: 15 },
    files: sortKeys(files)
  });
}

const formatFailure = result =>
  formatRatchetFailure(result, {
    addedLabel: 'new violation',
    describe: item => `${item.file} (${item.rule})`,
    countOf: item => String(item.count),
    updateHint: UPDATE_HINT
  });

runRatchetIfMain(import.meta.url, {
  baselinePath: BASELINE_PATH,
  itemNoun: 'file',
  scan: async () => {
    const result = await scanLintDensity();
    return { current: result.counts, totals: result.totals, filesScanned: result.filesScanned };
  },
  read: () => readLintBaseline(),
  write: files => writeLintBaseline(files),
  tighten: tightenLintBaseline,
  check: checkLintRatchet,
  failureTitle: 'Lint density/complexity ratchet failed',
  formatFailure,
  okMessage: ({ totals, filesScanned }) => {
    const summary = RULE_NAMES.map(rule => `${rule}=${totals[rule]}`).join(', ');
    return `✓ Lint density/complexity within baseline (${summary} across ${filesScanned} files).`;
  },
  jsonReport: ({ totals, filesScanned }, baseline, diff, ok) => ({
    ok,
    filesScanned,
    grandfatheredFiles: Object.keys(baseline).length,
    totals,
    ...diff
  })
});
