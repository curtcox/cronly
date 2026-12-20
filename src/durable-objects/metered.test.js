import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { expect, it, vi } from 'vitest';
import { MemoryStorage } from '../../test-utils/storage.js';
import { leaseFunds } from '../../test-utils/fake-tally.js';
import { price } from '../utils/pricing.js';
import { funds, settle } from './ledger.js';
import { metered } from './metered.js';

const now = Date.parse('2026-12-20T00:00:00Z');

it('quotes without preparing a ledger record or doing paid work', async () => {
  const prepare = vi.fn();
  const work = vi.fn();
  const options = { dry_run: true, action: { job_count: 3 }, dba: 2, prepare };
  expect(await metered(null, 'read', options, work)).toEqual({
    quote_microdollars: price('read', options.action, { dba: 2 }), cost_microdollars: 0
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(work).not.toHaveBeenCalled();
});

it('charges a batch atomically with its work and reuses the original receipt on retry', async () => {
  const storage = new MemoryStorage();
  await storage.transaction(tx => leaseFunds(tx, 'fund', 1000, now));
  const amount = 2 * price('change');
  const options = { id: 'batch', now, units: 2 };
  await expect(storage.transaction(tx => metered(tx, 'change', options, async receipt => {
    await tx.put('batch', receipt.charged);
    throw new Error('work failed');
  }))).rejects.toThrow('work failed');
  expect(await storage.get('batch')).toBeUndefined();
  expect(await storage.get('receipt:batch')).toBeUndefined();
  expect(await funds(storage)).toMatchObject({ balance_microdollars: 1000, held_microdollars: 0 });

  const paid = await storage.transaction(tx => metered(tx, 'change', options));
  expect(paid).toMatchObject({ kind: 'change', charged: amount });
  expect(await storage.transaction(tx => metered(tx, 'change', options))).toMatchObject({ charged: amount, duplicate: true });
  expect(await funds(storage)).toMatchObject({ balance_microdollars: 1000 - amount, held_microdollars: 0 });
});

it('reserves for a webhook before handing off work and settles under the existing run kind', async () => {
  const storage = new MemoryStorage();
  await storage.transaction(tx => leaseFunds(tx, 'fund', 1000, now));
  const amount = price('hook');
  const options = { id: 'hook', now, prepare: () => ({ execution: { trigger: 'webhook', action: {} } }) };
  const work = vi.fn();
  await expect(storage.transaction(tx => metered(tx, 'hook', { ...options, max_price: amount - 1 }, work)))
    .rejects.toMatchObject({ code: 'price_changed' });
  expect(work).not.toHaveBeenCalled();
  await storage.transaction(tx => metered(tx, 'hook', options, async hold => {
    expect(hold).toMatchObject({ kind: 'run', amount, settled: false });
    expect(await funds(tx)).toMatchObject({ balance_microdollars: 1000, held_microdollars: amount });
  }));
  expect(await storage.transaction(tx => settle(tx, 'hook', amount - 1, now)))
    .toMatchObject({ kind: 'run', charged: amount - 1 });
});

it('allows only the metered helper and ledger to access the raw charge function in production code', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const allowed = new Set(['durable-objects/ledger.js', 'durable-objects/metered.js']);
  const linter = new Linter();
  const config = {
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: {
      'no-restricted-imports': ['error', { patterns: [{ group: ['**/ledger.js'], importNames: ['charge'] }] }],
      'no-restricted-syntax': ['error', {
        selector: 'ImportExpression[source.value=/ledger[.]js$/]',
        message: 'Use a named ledger import so charge access can be checked.'
      }]
    }
  };
  const violations = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(root, path);
    if (allowed.has(file)) continue;
    for (const { line, message } of linter.verify(readFileSync(path, 'utf8'), config)) {
      violations.push(`${file}:${line} ${message}`);
    }
  }
  expect(violations).toEqual([]);
});
