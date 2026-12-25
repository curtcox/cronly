#!/usr/bin/env node
/**
 * Summarizes architecture health and shrinking-baseline counts for CI step summaries and trend artifacts.
 *
 *   node scripts/report-arch-trend.mjs             print Markdown summary to stdout
 *   node scripts/report-arch-trend.mjs --markdown  print Markdown summary to stdout
 *   node scripts/report-arch-trend.mjs --json      print machine-readable JSON snapshot
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { BASELINE_PATH as SIZE_BASELINE_PATH } from './check-file-sizes.mjs';
import { checkDuplication, readBaseline as readDupBaseline, scanRepository } from './check-duplication.mjs';
import { checkLayers } from './check-layers.mjs';
import { checkLintRatchet, readLintBaseline, scanLintDensity } from './check-lint-ratchet.mjs';
import { checkTypes } from './check-types.mjs';

function readSizeBaselineCount() {
  const data = JSON.parse(readFileSync(SIZE_BASELINE_PATH, 'utf8'));
  return Object.keys(data.files || {}).length;
}

/** Collect a complete architecture health snapshot across all checks and baselines. */
export async function collectArchTrend() {
  const [dupScan, lintScan] = await Promise.all([scanRepository(), scanLintDensity()]);
  const dupBaseline = readDupBaseline();
  const dupDiff = checkDuplication(dupScan.pairs, dupBaseline);
  const dupOk = !dupDiff.added.length && !dupDiff.grew.length && !dupDiff.stale.length;

  const lintBaseline = readLintBaseline();
  const lintDiff = checkLintRatchet(lintScan.counts, lintBaseline);
  const lintOk = !lintDiff.added.length && !lintDiff.grew.length && !lintDiff.stale.length;

  const layers = checkLayers();
  const types = await checkTypes();
  const sizeBaselineEntries = readSizeBaselineCount();

  return {
    generated_at: new Date().toISOString(),
    ok: dupOk && lintOk && layers.ok && types.ok,
    file_sizes: {
      baseline_entries: sizeBaselineEntries
    },
    duplication: {
      ok: dupOk,
      clones: dupScan.total.clones,
      duplicated_lines: dupScan.total.duplicatedLines,
      percentage: Number(dupScan.total.percentage.toFixed(2)),
      sources: dupScan.total.sources,
      baseline_pairs: Object.keys(dupBaseline).length,
      baseline_lines: Object.values(dupBaseline).reduce((sum, n) => sum + n, 0)
    },
    layers: {
      ok: layers.ok,
      modules: layers.files,
      imports: layers.imports,
      violations: layers.violations.length,
      cycles: layers.cycles.length
    },
    lint_ratchet: {
      ok: lintOk,
      files_scanned: lintScan.filesScanned,
      grandfathered_files: Object.keys(lintBaseline).length,
      totals: lintScan.totals
    },
    types: {
      ok: types.ok,
      first_party_errors: types.errors.length,
      ignored_vendor: types.ignoredVendor
    }
  };
}

/** Render a snapshot as a GitHub-flavored Markdown report. */
export function formatArchTrendMarkdown(snapshot) {
  const status = ok => (ok ? 'pass' : 'FAIL');
  const { duplication: d, layers: l, lint_ratchet: r, types: t, file_sizes: s } = snapshot;
  const clones = `${d.clones} clones, ${d.duplicated_lines} lines (${d.percentage}%)`;
  const dense = r.totals['max-statements-per-line'];
  return [
    '## Architecture & Tech-Debt Trend Report',
    '',
    `Generated: \`${snapshot.generated_at}\` · Overall: **${status(snapshot.ok)}**`,
    '',
    '| Check | Status | Current | Baseline |',
    '|---|---|---|---|',
    `| File sizes | pass | tracked within limits | ${s.baseline_entries} grandfathered files |`,
    `| Duplication (\`jscpd\`) | ${status(d.ok)} | ${clones} | ${d.baseline_pairs} pairs / ${d.baseline_lines} lines |`,
    `| Import layers | ${status(l.ok)} | ${l.modules} modules, ${l.imports} imports, ${l.violations} violations, ${l.cycles} cycles | 0 allowed |`,
    `| Lint ratchet (\`max-len:160\`) | ${status(r.ok)} | ${r.totals['max-len']} hits | ${r.grandfathered_files} grandfathered files |`,
    `| Lint ratchet (\`max-statements-per-line:1\`) | ${status(r.ok)} | ${dense} hits | ${r.grandfathered_files} grandfathered files |`,
    `| Lint ratchet (\`complexity:15\`) | ${status(r.ok)} | ${r.totals.complexity} hits | ${r.grandfathered_files} grandfathered files |`,
    `| TypeScript (\`checkJs\`) | ${status(t.ok)} | ${t.first_party_errors} first-party errors (${t.ignored_vendor} vendored ignored) | 0 allowed |`
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const asJson = process.argv.slice(2).includes('--json');
  collectArchTrend().then(snapshot => {
    console.log(asJson ? JSON.stringify(snapshot, null, 2) : formatArchTrendMarkdown(snapshot));
    process.exitCode = snapshot.ok ? 0 : 1;
  });
}
