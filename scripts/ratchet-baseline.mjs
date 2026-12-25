/** Shared helpers for shrinking JSON baselines (only shrink or drop; never grow). */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Return a shallow copy of an object with keys sorted alphabetically. */
export function sortKeys(record) {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/** Read a JSON baseline file and return the named map field. */
export function readBaselineField(path, field) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  return data[field] || {};
}

/** Write a canonical JSON baseline file. */
export function writeBaselineDoc(path, doc) {
  writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
}

/**
 * Compare a flat `key -> count` map against a grandfathered baseline.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} baseline
 */
export function diffNumericBaseline(current, baseline) {
  const added = [];
  const grew = [];
  const stale = [];
  for (const [key, value] of Object.entries(current)) {
    const allowed = baseline[key];
    if (allowed === undefined) added.push({ key, value });
    else if (value > allowed) grew.push({ key, value, allowed });
  }
  for (const [key, allowed] of Object.entries(baseline)) {
    const value = current[key] ?? 0;
    if (value === 0) stale.push({ key, allowed, value, reason: 'fixed' });
    else if (value < allowed) stale.push({ key, allowed, value, reason: 'shrank' });
  }
  return { added, grew, stale };
}

/**
 * Tighten a flat `key -> count` baseline: lower or drop entries, never add or raise.
 * @param {Record<string, number>} current
 * @param {Record<string, number>} baseline
 */
export function tightenNumericBaseline(current, baseline) {
  const next = {};
  for (const [key, allowed] of Object.entries(baseline)) {
    const value = current[key] ?? 0;
    if (value > 0) next[key] = Math.min(value, allowed);
  }
  return sortKeys(next);
}

/** Format a ratchet failure list with consistent added/grew/stale lines. */
export function formatRatchetFailure(diff, { addedLabel, describe, countOf, updateHint }) {
  const lines = [];
  for (const item of diff.added) {
    lines.push(`  ${addedLabel}: ${describe(item)} (${countOf(item)})`);
  }
  for (const item of diff.grew) {
    lines.push(`  grew: ${describe(item)} (${countOf(item)}, baseline ${item.allowed})`);
  }
  for (const item of diff.stale) {
    const detail = item.reason === 'fixed' ? 'fixed' : `shrank to ${countOf(item)}`;
    lines.push(`  stale baseline: ${describe(item)} (${detail}, baseline ${item.allowed}) — run ${updateHint}`);
  }
  return lines.join('\n');
}

/**
 * Standard CLI runner for a shrinking-baseline checker script.
 * Supports `--write-baseline`, `--update-baseline`, and `--json`.
 */
export async function runRatchetCli(argv, hooks) {
  const writeAll = argv.includes('--write-baseline');
  const update = argv.includes('--update-baseline');
  const asJson = argv.includes('--json');

  const scan = await hooks.scan();
  if (writeAll) {
    hooks.write(scan.current);
    const n = Object.keys(scan.current).length;
    console.log(`Wrote ${n} grandfathered ${hooks.itemNoun}(s) to ${hooks.baselinePath}.`);
    return 0;
  }
  const baseline = hooks.read();
  if (update) {
    const next = hooks.tighten(scan.current, baseline);
    hooks.write(next);
    const n = Object.keys(next).length;
    console.log(`Updated ${hooks.baselinePath}: ${n} ${hooks.itemNoun}(s) remaining.`);
    return 0;
  }

  const diff = hooks.check(scan.current, baseline);
  const ok = !diff.added.length && !diff.grew.length && !diff.stale.length;
  if (asJson) {
    console.log(JSON.stringify(hooks.jsonReport(scan, baseline, diff, ok), null, 2));
    return ok ? 0 : 1;
  }
  if (!ok) {
    console.error(`${hooks.failureTitle}:\n${hooks.formatFailure(diff)}`);
    return 1;
  }
  console.log(hooks.okMessage(scan));
  return 0;
}

/** Invoke runRatchetCli when the calling module is executed directly as a script. */
export function runRatchetIfMain(metaUrl, hooks) {
  if (process.argv[1] && metaUrl === pathToFileURL(process.argv[1]).href) {
    runRatchetCli(process.argv.slice(2), hooks).then(code => {
      process.exitCode = code;
    });
  }
}

/**
 * Invoke a simple `--json` / human-summary checker when executed directly as a script.
 * @param {string} metaUrl
 * @param {{
 *   check: () => any,
 *   failureTitle: string,
 *   formatFailure: (result: any) => string,
 *   okMessage: (result: any) => string,
 *   jsonReport?: (result: any) => any
 * }} hooks
 */
export async function runCheckIfMain(metaUrl, { check, failureTitle, formatFailure, okMessage, jsonReport }) {
  if (!process.argv[1] || metaUrl !== pathToFileURL(process.argv[1]).href) return;
  const asJson = process.argv.slice(2).includes('--json');
  const result = await check();
  if (asJson) {
    console.log(JSON.stringify(jsonReport ? jsonReport(result) : result, null, 2));
  } else if (!result.ok) {
    console.error(`${failureTitle}:\n${formatFailure(result)}`);
  } else {
    console.log(okMessage(result));
  }
  process.exitCode = result.ok ? 0 : 1;
}
