import { describe, expect, it } from 'vitest';
import {
  aggregateClones,
  checkDuplication,
  readBaseline,
  scanRepository,
  tightenBaseline
} from './check-duplication.mjs';

describe('duplicate-code ratchet', () => {
  it('aggregates clones symmetrically by sorted file pair', () => {
    const pairs = aggregateClones(
      [
        { firstFile: { name: 'src/b.js' }, secondFile: { name: 'src/a.js' }, lines: 6 },
        { firstFile: { name: 'src/a.js' }, secondFile: { name: 'src/b.js' }, lines: 5 }
      ],
      process.cwd()
    );
    expect(pairs).toEqual({ 'src/a.js <-> src/b.js': 11 });
  });

  it('rejects new clones, growth, and stale baselines', () => {
    const baseline = {
      'src/a.js <-> src/b.js': 10,
      'src/c.js <-> src/d.js': 8,
      'src/e.js <-> src/f.js': 6
    };
    const current = {
      'src/a.js <-> src/b.js': 12,
      'src/c.js <-> src/d.js': 5,
      'src/x.js <-> src/y.js': 7
    };
    expect(checkDuplication(current, baseline)).toEqual({
      added: [{ pair: 'src/x.js <-> src/y.js', lines: 7 }],
      grew: [{ pair: 'src/a.js <-> src/b.js', lines: 12, allowed: 10 }],
      stale: [
        { pair: 'src/c.js <-> src/d.js', allowed: 8, lines: 5, reason: 'shrank' },
        { pair: 'src/e.js <-> src/f.js', allowed: 6, lines: 0, reason: 'fixed' }
      ]
    });
  });

  it('only tightens or removes entries when updating a baseline', () => {
    const baseline = {
      'src/a.js <-> src/b.js': 10,
      'src/c.js <-> src/d.js': 8,
      'src/e.js <-> src/f.js': 6
    };
    const current = {
      'src/a.js <-> src/b.js': 15,
      'src/c.js <-> src/d.js': 5,
      'src/new.js <-> src/other.js': 9
    };
    expect(tightenBaseline(current, baseline)).toEqual({
      'src/a.js <-> src/b.js': 10,
      'src/c.js <-> src/d.js': 5
    });
  });

  it('matches the repository baseline with no new, grown, or stale clones', async () => {
    const scan = await scanRepository();
    const baseline = readBaseline();
    expect(checkDuplication(scan.pairs, baseline)).toEqual({ added: [], grew: [], stale: [] });
  });
});
