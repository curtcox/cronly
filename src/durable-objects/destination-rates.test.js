import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DestinationRates } from './destination-rates.js';
import { AccountDO } from './account-do.js';
import { MemoryStorage, namespace } from '../../test-utils/storage.js';
import { rpc } from '../rpc/rpc.js';

const START = Date.parse('2026-12-25T12:00:00Z');
const ROW = 'rate:destinations';
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); });
afterEach(() => vi.useRealTimers());

function setup() {
  const storage = new MemoryStorage(); const put = vi.spyOn(storage, 'put');
  const state = { storage, put, rates: new DestinationRates(), restart: () => { state.rates = new DestinationRates(); } };
  state.admit = (host = 'example.com') => storage.transaction(tx => state.rates.admit(tx, host, 'limited'));
  state.admitted = async (count, host) => {
    let ok = 0;
    for (let index = 0; index < count; index++) await state.admit(host).then(() => ok++, error => expect(error).toMatchObject({ status: 429, code: 'limited' }));
    return ok;
  };
  return state;
}

it('admits the six requests of a redirect chain to different hosts with one row write', async () => {
  const { admit, put } = setup();
  for (let hop = 0; hop < 6; hop++) await admit(`hop-${hop}.example.com`);
  expect(put).toHaveBeenCalledTimes(1);
  await admit(); expect(put).toHaveBeenCalledTimes(2);
});

it('limits each host to 60 requests a minute and writes nothing for a refusal', async () => {
  const { admitted, put } = setup();
  expect(await admitted(70)).toBe(60);
  expect(put).toHaveBeenCalledTimes(10);
  expect(await admitted(70, 'other.example.com')).toBe(60);
  vi.setSystemTime(START + 59999); expect(await admitted(1)).toBe(0);
  vi.setSystemTime(START + 60000); expect(await admitted(70)).toBe(60);
});

it('never admits more after a restart, and forgives the unknown spares when their window closes', async () => {
  for (const before of [1, 3, 6, 7, 58]) {
    const limiter = setup();
    expect(await limiter.admitted(before)).toBe(before);
    limiter.restart();
    const after = await limiter.admitted(70);
    expect(before + after).toBeLessThanOrEqual(60);
    expect(before + after).toBeGreaterThanOrEqual(55);
    vi.setSystemTime(START + 180000); limiter.restart();
    expect(await limiter.admitted(70)).toBe(60);
    vi.setSystemTime(START);
  }
});

it('counts spares used in a later window than the one that granted them after a restart', async () => {
  const limiter = setup();
  await limiter.admit();
  vi.setSystemTime(START + 61000); expect(await limiter.admitted(5)).toBe(5);
  expect(limiter.put).toHaveBeenCalledTimes(1);
  limiter.restart(); expect(await limiter.admitted(70)).toBe(55);
});

it('counts against the stored row when the transaction that granted spares rolls back', async () => {
  const { storage, admitted, put } = setup(); const limiter = setup();
  expect(await admitted(1)).toBe(1); expect(put).toHaveBeenCalledTimes(1); expect(storage.rows.has(ROW)).toBe(true);
  expect(await limiter.admitted(6)).toBe(6);
  await expect(limiter.storage.transaction(async tx => {
    await limiter.rates.admit(tx, 'example.com', 'limited');
    throw new Error('later write failed');
  })).rejects.toThrow('later write failed');
  const after = await limiter.admitted(70);
  expect(after).toBeLessThanOrEqual(54); expect(after).toBeGreaterThanOrEqual(49);
});

it('refuses new hosts once the row holds its maximum, so the value stays bounded', async () => {
  const { storage, admit, admitted } = setup();
  await admit();
  const row = await storage.get(ROW);
  row.hosts = { ...row.hosts, ...Object.fromEntries(Array.from({ length: 3999 }, (_, index) => [String(index).padStart(12, 'h'), 60])) };
  storage.rows.set(ROW, { ...row, id: 'restored' });
  expect(new TextEncoder().encode(JSON.stringify(row)).byteLength).toBeLessThan(100000);
  expect(await admitted(1, 'one-more.example.com')).toBe(0);
  expect(await admitted(1)).toBe(1);
});

it('keeps the row through maintenance until no window can still count its spares', async () => {
  const env = {}; env.ACCOUNTS = namespace(AccountDO, env);
  const account = (op, args) => rpc(env.ACCOUNTS, 'a', op, args); const { storage } = env.ACCOUNTS.get('a');
  await account('destination-request', { host: 'example.com' });
  vi.setSystemTime(START + 179000); await account('maintenance'); expect(await storage.get(ROW)).toBeDefined();
  vi.setSystemTime(START + 181000); await account('maintenance'); expect(await storage.get(ROW)).toBeUndefined();
  await account('destination-request', { host: 'example.com' });
});

it('never costs more than one row write for each run, however runs overlap', async () => {
  // A small seeded generator keeps a failure repeatable.
  let seed = 256; const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let round = 0; round < 200; round++) {
    const { admit, put } = setup(); const requests = []; const runs = 1 + Math.floor(random() * 12);
    for (let run = 0; run < runs; run++) {
      const start = random() * 600000; const length = random() * 70000;
      const count = 1 + Math.floor(random() * 6);
      for (let index = 0; index < count; index++) requests.push(START + round * 1e6 + start + random() * length);
    }
    for (const at of requests.sort((a, b) => a - b)) { vi.setSystemTime(at); await admit(`h${Math.floor(random() * 4)}`); }
    expect(put.mock.calls.length, `round ${round}`).toBeLessThanOrEqual(runs);
  }
});
