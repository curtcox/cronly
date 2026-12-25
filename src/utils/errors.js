/** A safe, public API error. */
export class ApiError extends Error {
  /** @type {Record<string, string> | undefined} */
  headers;
  /** @type {any} */
  lease;
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
/**
 * Reject an invalid request without leaking internal details. The type checker narrows from it, so
 * a value checked here is known to be present afterwards.
 * @param {unknown} condition
 * @param {string} code
 * @param {string} message
 * @param {number} [status]
 * @param {Record<string, any>} [details]
 * @returns {asserts condition}
 */
export function assert(condition, code, message, status = 400, details) {
  if (!condition) throw new ApiError(status, code, message, details);
}
/** Serialize only explicitly public error messages (and an ApiError's own response headers). */
export function errorResponse(error) {
  const headers = error instanceof ApiError && error.headers ? error.headers : {};
  return Response.json(
    {
      error: error instanceof ApiError ? error.message : 'Internal error',
      code: error.code || 'internal_error',
      ...(error.details || {})
    },
    { status: error.status || 500, headers }
  );
}
/** Read bounded UTF-8, including chunked webhook requests. */
export async function readText(request, maxBytes = 300000) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  let size = 0;
  const chunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ApiError(413, 'body_too_large', 'Request body too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}
/** Parse a bounded request object without trusting Content-Length. */
export async function readJson(request, maxBytes = 300000) {
  if (!request.body) return {};
  const text = await readText(request, maxBytes);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_json', 'Invalid JSON');
  }
  assert(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid_json', 'Expected a JSON object');
  return value;
}
