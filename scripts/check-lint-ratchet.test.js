import { describe, expect, it } from 'vitest';
import {
  checkLintRatchet,
  readLintBaseline,
  scanLintDensity,
  tightenLintBaseline
} from './check-lint-ratchet.mjs';

describe('strict ESLint density and complexity ratchet', () => {
  it('flags new violations, growth, and stale baselines', () => {
    const baseline = {
      'src/a.js': { 'max-len': 3, complexity: 1 },
      'src/b.js': { 'max-statements-per-line': 2 }
    };
    const current = {
      'src/a.js': { 'max-len': 5 },
      'src/b.js': { 'max-statements-per-line': 1 },
      'src/new.js': { complexity: 1 }
    };
    expect(checkLintRatchet(current, baseline)).toEqual({
      added: [{ file: 'src/new.js', rule: 'complexity', count: 1 }],
      grew: [{ file: 'src/a.js', rule: 'max-len', count: 5, allowed: 3 }],
      stale: [
        { file: 'src/a.js', rule: 'complexity', allowed: 1, count: 0, reason: 'fixed' },
        { file: 'src/b.js', rule: 'max-statements-per-line', allowed: 2, count: 1, reason: 'shrank' }
      ]
    });
  });

  it('only lowers or drops entries when tightening the baseline', () => {
    const baseline = {
      'src/a.js': { 'max-len': 3, complexity: 1 },
      'src/b.js': { 'max-statements-per-line': 2 }
    };
    const current = {
      'src/a.js': { 'max-len': 6 },
      'src/b.js': { 'max-statements-per-line': 1 },
      'src/new.js': { complexity: 2 }
    };
    expect(tightenLintBaseline(current, baseline)).toEqual({
      'src/a.js': { 'max-len': 3 },
      'src/b.js': { 'max-statements-per-line': 1 }
    });
  });

  it('matches the repository baseline with no regressions or stale entries', async () => {
    const scan = await scanLintDensity();
    const baseline = readLintBaseline();
    expect(checkLintRatchet(scan.counts, baseline)).toEqual({ added: [], grew: [], stale: [] });
  });
});
