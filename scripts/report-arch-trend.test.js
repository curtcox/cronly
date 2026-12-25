import { describe, expect, it } from 'vitest';
import { collectArchTrend, formatArchTrendMarkdown } from './report-arch-trend.mjs';

describe('architecture trend reporter', () => {
  it('collects passing metrics across every architecture check and renders Markdown', async () => {
    const snapshot = await collectArchTrend();
    expect(snapshot.ok).toBe(true);
    expect(snapshot.file_sizes.baseline_entries).toBe(0);
    expect(snapshot.layers.violations).toBe(0);
    expect(snapshot.layers.cycles).toBe(0);
    expect(snapshot.types.first_party_errors).toBe(0);
    expect(snapshot.duplication.ok).toBe(true);
    expect(snapshot.lint_ratchet.ok).toBe(true);

    const markdown = formatArchTrendMarkdown(snapshot);
    expect(markdown).toContain('## Architecture & Tech-Debt Trend Report');
    expect(markdown).toContain('Duplication (`jscpd`)');
    expect(markdown).toContain('Import layers');
    expect(markdown).toContain('TypeScript (`checkJs`)');
    // Runs every architecture check: about 4 s of CPU, but far longer on a busy machine. Only a hang takes this long.
  }, 120_000);
});
