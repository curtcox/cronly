import { it, expect } from 'vitest';
import { runResult, RESULT_TEXT_MAX } from './run-result.js';

const base = { id: 'a:pages--a:manual:k:1', job: 'pages--a', trigger: 'manual', created_at: 1000, scheduled_at: '2026-11-28T00:00:00.000Z' };
const KEYS = ['id', 'job', 'status', 'trigger', 'created_at', 'scheduled_at', 'finished_at', 'duration_ms', 'cost_microdollars', 'http_status', 'error', 'error_code', 'reason', 'output'];

it('states an HTTP run with its output, content type and timing', () => {
  const result = runResult({
    ...base,
    status: 'success',
    finished_at: 1500,
    duration_ms: 420,
    cost_microdollars: 61,
    http_status: 200,
    response_excerpt: '{"ok":true}',
    content_type: 'application/json',
    response_truncated: false,
    request: 'not shown',
    response_headers: '{}',
    key_id: 'crd_1',
    input: { n: 1 }
  });
  expect(Object.keys(result)).toEqual(KEYS);
  expect(result).toEqual({ ...base, status: 'success', finished_at: 1500, duration_ms: 420, cost_microdollars: 61, http_status: 200, error: null, error_code: null, reason: null, output: { type: 'http', text: '{"ok":true}', content_type: 'application/json', truncated: false } });
});

it('bounds every text field and marks cut output', () => {
  const result = runResult({ ...base, id: 'i'.repeat(1000), status: 'failure', error: 'e'.repeat(1000), response_excerpt: 'x'.repeat(RESULT_TEXT_MAX * 2), response_truncated: false, content_type: 't'.repeat(1000) });
  expect(result.id).toHaveLength(256);
  expect(result.error).toHaveLength(256);
  expect(result.output).toMatchObject({ truncated: true, text: 'x'.repeat(RESULT_TEXT_MAX) });
  expect(result.output.content_type).toHaveLength(256);
  // A log halved to fit storage is cut too.
  expect(runResult({ ...base, status: 'success', response_excerpt: 'short', response_truncated: false, truncated: true }).output.truncated).toBe(true);
});

it('reads older runs without recorded content type or truncation', () => {
  expect(runResult({ ...base, status: 'success', response_excerpt: 'hi', response_headers: '{"content-type":"text/html; charset=utf-8","x":"y"}' }).output).toEqual({ type: 'http', text: 'hi', content_type: 'text/html; charset=utf-8', truncated: false });
  // Headers cut at 2 KB are no longer JSON.
  expect(runResult({ ...base, status: 'success', response_excerpt: 'x'.repeat(8192), response_headers: '{"content-type":"text/csv","x":"' + 'y'.repeat(50) }).output).toMatchObject({ content_type: 'text/csv', truncated: true });
  expect(runResult({ ...base, status: 'success', response_excerpt: '' }).output.content_type).toBe(null);
});

it('states JavaScript output and runs without output', () => {
  expect(runResult({ ...base, status: 'success', return_value: '42', console: 'log line' }).output).toEqual({ type: 'javascript', text: '42', content_type: null, truncated: false, console: 'log line' });
  for (const run of [{ ...base, status: 'queued', reserved_microdollars: 61 }, { ...base, status: 'expired', error: 'Result was not received before the deadline' }]) {
    const result = runResult(run);
    expect(Object.keys(result)).toEqual(KEYS);
    expect(result.output).toBe(null);
    expect(result.finished_at).toBe(null);
  }
});
