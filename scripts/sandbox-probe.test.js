import { afterEach, it, expect, vi } from 'vitest';
import probe, { PROBE_CASES } from './sandbox-probe-worker.js';
import { verifyProbe, requestProbe, unauthenticatedStatus } from './probe-sandbox-live.mjs';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('waits for secret propagation but never repeats requests that reached execution', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const pending = requestProbe('https://probe', 'smoke', 'private');
  await vi.runAllTimersAsync(); expect((await pending).status).toBe(200); expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 500 }));
  expect((await requestProbe('https://probe', 'cpu-limit', 'private')).status).toBe(500); expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockReset().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response(null, { status: 200 }));
  const early = requestProbe('https://probe', 'smoke', 'private');
  await vi.runAllTimersAsync(); expect((await early).status).toBe(200);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 401 }));
  const refused = requestProbe('https://probe', 'smoke', 'private');
  await vi.runAllTimersAsync(); expect((await refused).status).toBe(401); expect(fetch).toHaveBeenCalledTimes(8);
});

it('keeps the probe closed without a valid, unexpired credential and a fixed case', async () => {
  const limit = vi.fn(async () => ({ success: true }));
  const env = { PROBE_TOKEN: 'private', PROBE_EXPIRES_AT: String(Date.now() + 60000), PROBE_LIMITER: { limit } };
  const request = (path = 'smoke', token = 'private', method = 'POST') => new Request(`https://probe/${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  for (const changed of [{ PROBE_TOKEN: '' }, { PROBE_EXPIRES_AT: '' }, { PROBE_EXPIRES_AT: 'bad' }, { PROBE_EXPIRES_AT: String(Date.now() - 1) }]) expect((await probe.fetch(request(), { ...env, ...changed }, {})).status).toBe(401);
  expect((await probe.fetch(request('smoke', 'wrong'), env, {})).status).toBe(401);
  expect((await probe.fetch(request('arbitrary-source'), env, {})).status).toBe(404);
  expect((await probe.fetch(request('constructor'), env, {})).status).toBe(404);
  expect((await probe.fetch(request('smoke', 'private', 'GET'), env, {})).status).toBe(404);
  expect(limit).not.toHaveBeenCalled();
  limit.mockResolvedValueOnce({ success: false });
  expect((await probe.fetch(request(), env, {})).status).toBe(429);
  expect(Object.keys(PROBE_CASES)).toHaveLength(8);
});

it('requires explicit CPU/subrequest rejection rather than an arbitrary failed action', () => {
  for (const name of ['cpu-limit', 'subrequest-limit']) {
    expect(() => verifyProbe(name, { case: name, result: { status: 'failure' } })).toThrow();
    expect(() => verifyProbe(name, { case: name, runtime_error: { message: 'Invalid module' } })).toThrow();
  }
  expect(() => verifyProbe('cpu-limit', { case: 'cpu-limit', runtime_error: { message: 'Worker exceeded CPU time limit' } })).not.toThrow();
  expect(() => verifyProbe('subrequest-limit', { case: 'subrequest-limit', runtime_error: { message: 'Too many subrequests' } })).not.toThrow();
  expect(() => verifyProbe('subrequest-limit', { case: 'subrequest-limit', result: { status: 'success', return_value: JSON.stringify({ native_error: 'Too many subrequests by single Worker invocation.' }) } })).not.toThrow();
  expect(() => verifyProbe('cpu-limit', { case: 'cpu-limit', result: { status: 'success', return_value: '666666661666.567' } })).toThrow();
  expect(() => verifyProbe('cpu-control', { case: 'cpu-control', result: { status: 'failure' } })).toThrow();
  expect(() => verifyProbe('native-fetch', { case: 'native-fetch', result: { status: 'success', return_value: 'false', cpu_ms: 1 } })).toThrow();
});

it('rejects mixed concurrent logs and unredacted synthetic secrets', () => {
  const result = ['left', 'right'].map(marker => ({ status: 'success', cpu_ms: 0, return_value: JSON.stringify(marker), console: `${marker} «secret:token»` }));
  expect(() => verifyProbe('isolation', { case: 'isolation', result })).not.toThrow();
  for (const console of ['left right «secret:token»', 'left probe-private-marker «secret:token»']) expect(() => verifyProbe('isolation', { case: 'isolation', result: [{ ...result[0], console }, result[1]] })).toThrow();
});

it('accepts CPU times only when each run reports one and they follow the work done', () => {
  const times = { idle: 2, 'idle-again': 1, waiting: 1, 'busy-20': 40, 'busy-60': 120, 'limit-50': 50, 'limit-200': 200, 'self-call': 1 };
  const runs = changed => ({ case: 'cpu-time', result: Object.entries({ ...times, ...changed }).map(([name, cpu_ms]) => ({ name, cpu_ms, return_value: '"none"', traces: cpu_ms === null ? [] : [{ cpu_ms }] })) });
  expect(() => verifyProbe('cpu-time', runs())).not.toThrow();
  const broken = cpu_ms => ({ case: 'cpu-time', result: [...runs().result, { name: 'broken', cpu_ms, traces: [] }] });
  expect(() => verifyProbe('cpu-time', broken(0))).not.toThrow();
  expect(() => verifyProbe('cpu-time', broken(undefined))).toThrow();
  const lost = count => ({ case: 'cpu-time', result: [...runs().result, ...Array.from({ length: 40 }, (_, index) => ({ name: 'steady', cpu_ms: 300, ...(index < count ? { cpu_estimated: true, traces: [] } : { traces: [{ cpu_ms: 300 }] }) }))] });
  expect(() => verifyProbe('cpu-time', lost(2))).not.toThrow();
  expect(() => verifyProbe('cpu-time', lost(3))).toThrow(/3 of 48/);
  for (const changed of [{ idle: null }, { idle: undefined }, { waiting: 500 }, { 'busy-60': 30 }, { 'limit-200': 0 }]) expect(() => verifyProbe('cpu-time', runs(changed))).toThrow();
});

it('waits only while the new address is not live yet', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const open = unauthenticatedStatus('https://probe');
  await vi.runAllTimersAsync(); expect(await open).toBe(200); expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockReset().mockResolvedValue(new Response(null, { status: 404 }));
  const missing = unauthenticatedStatus('https://probe');
  await vi.runAllTimersAsync(); expect(await missing).toBe(404); expect(fetch).toHaveBeenCalledTimes(15);
});
