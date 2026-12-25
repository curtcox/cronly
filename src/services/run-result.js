/**
 * The documented, bounded shape of one run for viewers (`GET /api/runs/:id` → `result`), so a
 * browser app needs nothing else to show a run: status, timing, cost and output text. The full
 * stored record stays available as `run`; this shape is the stable contract
 * (docs/browser-apps.md).
 */
export const RESULT_TEXT_MAX = 8192;
const SHORT_TEXT_MAX = 256;
const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : null;
const integer = value => Number.isSafeInteger(value) ? value : null;

/** The response's content type: recorded since S5, read back from the bounded headers before. */
function contentType(run) {
  if (run.content_type !== undefined) return text(run.content_type, SHORT_TEXT_MAX);
  if (typeof run.response_headers !== 'string') return null;
  try {
    return text(JSON.parse(run.response_headers)['content-type'], SHORT_TEXT_MAX);
  } catch { /* Cut at 2 KB; look for it. */ }
  const found = run.response_headers.match(/"content-type":"((?:[^"\\]|\\.)*)"/);
  return found ? text(found[1], SHORT_TEXT_MAX) : null;
}

/** What the action produced, or null when it produced nothing (queued, running, expired, braked). */
function output(run) {
  if (typeof run.return_value === 'string' || typeof run.console === 'string') {
    const value = run.return_value || '';
    const console = run.console || '';
    return {
      type: 'javascript',
      text: value.slice(0, RESULT_TEXT_MAX),
      content_type: null,
      truncated: run.truncated === true || value.length > RESULT_TEXT_MAX || console.length > RESULT_TEXT_MAX,
      console: console.slice(0, RESULT_TEXT_MAX)
    };
  }
  if (typeof run.response_excerpt !== 'string') return null;
  const excerpt = run.response_excerpt;
  // Runs before S5 did not record truncation; a full-length excerpt probably was.
  const cut = run.response_truncated ?? excerpt.length >= RESULT_TEXT_MAX;
  return {
    type: ['ai', 'agent_session', 'provider'].includes(run.output_type) ? run.output_type : 'http',
    text: excerpt.slice(0, RESULT_TEXT_MAX),
    content_type: contentType(run),
    truncated: cut === true || run.truncated === true || excerpt.length > RESULT_TEXT_MAX
  };
}

/**
 * One run as `{ id, job, status, trigger, created_at, scheduled_at, finished_at, duration_ms,
 * cost_microdollars, http_status, error, error_code, reason, output }`; `output` is `{ type, text,
 * content_type, truncated, console? }` or null. Text fields are untrusted and at most 8192
 * characters (identifiers and messages 256); absent values are null.
 */
export function runResult(run) {
  return {
    id: text(run.id, SHORT_TEXT_MAX), job: text(run.job, SHORT_TEXT_MAX), status: text(run.status, 32), trigger: text(run.trigger, 32),
    created_at: integer(run.created_at), scheduled_at: text(run.scheduled_at, 64), finished_at: integer(run.finished_at), duration_ms: integer(run.duration_ms),
    cost_microdollars: integer(run.cost_microdollars), http_status: integer(run.http_status),
    error: text(run.error, SHORT_TEXT_MAX), error_code: text(run.error_code, 64), reason: text(run.reason, SHORT_TEXT_MAX), output: output(run)
  };
}
