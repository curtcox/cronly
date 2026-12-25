import { destinationHostname, validateDestination } from '../services/destinations.js';
import { render } from '../services/templates.js';
import { redact } from '../services/secrets.js';
import { doRpc } from '../rpc/rpc-client.js';
import { jobAudience } from '../utils/job-templates.js';
import { jobHttpSigner } from './job-http.js';
import { assert } from '../utils/errors.js';
/**
 * Read a capped stream; include lookahead so truncation cannot expose a secret prefix. Returns the
 * redacted text and whether any of the body was left out (beyond the read cap or `max`).
 */
export async function readExcerpt(response, secrets, max = 8192) {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let complete = false;
  let cut = false;
  try {
    while (bytes < 131072) {
      const { value, done } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      const chunk = value.subarray(0, 131072 - bytes);
      bytes += chunk.length;
      text += decoder.decode(chunk, { stream: true });
      if (chunk.length < value.length) {
        cut = true;
        break;
      }
    }
    // A body of exactly the cap is complete only if the next read ends it.
    if (!complete && !cut) complete = (await reader.read()).done;
  } finally { await reader.cancel(); }
  const redacted = redact(text + decoder.decode(), secrets);
  return { text: redacted.slice(0, max), truncated: !complete || redacted.length > max };
}
function dpopNonceChallenge(broker, response, index, maxRequests) {
  if (!broker || response.status !== 401 || index + 1 >= maxRequests) return null;
  const nonce = response.headers.get('DPoP-Nonce');
  return nonce && nonce.length <= 2048 ? nonce : null;
}

function buildRedirectRequest(current, url, response, replayBody, broker) {
  const location = response.headers.get('location');
  const destination = validateDestination(
    broker?.redirect ? broker.redirect(location, current.url) : new URL(location, current.url).href
  );
  assert(!broker || destination.origin === url.origin, 'invalid_job_destination', 'Job credentials cannot follow a cross-origin redirect', 403);
  if (broker) broker.nonce(null);
  const headers = new Headers(current.headers);
  if (destination.origin !== url.origin) {
    for (const name of [...headers.keys()]) headers.delete(name);
  }
  // Follow Fetch's method rewrite rules, including HEAD preservation on 303.
  // A discarded body must not leave its representation headers on the GET.
  const rewrite =
    (response.status === 303 && !['GET', 'HEAD'].includes(current.method)) ||
    ([301, 302].includes(response.status) && current.method === 'POST');
  const method = rewrite ? 'GET' : current.method;
  if (rewrite) {
    for (const name of ['content-encoding', 'content-language', 'content-location', 'content-type']) {
      headers.delete(name);
    }
  }
  return new Request(destination, { method, headers, body: ['GET', 'HEAD'].includes(method) ? undefined : replayBody });
}

/**
 * Every redirect is checked and counted; credentials do not follow cross-origin redirects.
 * @param {Request} request
 * @param {any} env
 * @param {string} account
 * @param {AbortSignal} signal
 * @param {number} [redirects]
 * @param {number} [maxRequests]
 * @param {ReturnType<typeof jobHttpSigner> | null} [broker] signs the job's devicebasedauth.org requests
 */
export async function guardedFetch(request, env, account, signal, redirects = 0, maxRequests = 6, broker = null) {
  let current = request;
  for (let index = 0; ; index++) {
    const url = validateDestination(current.url);
    assert(index < maxRequests, 'subrequest_limit', 'Subrequest limit reached');
    await doRpc(env, 'ACCOUNTS', account, 'rate-limit', { id: `destination:${destinationHostname(url)}`, limit: 60 });
    // Keep the canonical request for destination checks and retries. Only the broker
    // maps its signed outgoing copy to a configured local sibling transport.
    const replayBody = ['GET', 'HEAD'].includes(current.method) ? undefined : await current.clone().arrayBuffer();
    const outgoing = broker ? await broker.sign(current.clone()) : current;
    const response = await (env.OUTBOUND_FETCH || fetch)(outgoing, { redirect: 'manual', signal });
    const nonce = dpopNonceChallenge(broker, response, index, maxRequests);
    if (broker && nonce) {
      broker.nonce(nonce);
      await response.body?.cancel();
      current = new Request(current.url, { method: current.method, headers: current.headers, body: replayBody });
      continue;
    }
    const isRedirect = [301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location');
    if (!isRedirect || index >= redirects) return { response, subrequests: index + 1 };
    try {
      current = buildRedirectRequest(current, url, response, replayBody, broker);
    } finally {
      // Release even refused/malformed redirect bodies before leaving the run.
      await response.body?.cancel();
    }
  }
}
/** Render, execute and redact an HTTP action within a wall-clock deadline. */
export async function executeHttp(execution, context, env, secrets) {
  const { action } = execution;
  const audience = jobAudience(action);
  const redactions = { ...secrets };
  const broker = audience ? jobHttpSigner(env, context, redactions) : null;
  const url = render(action.url, context);
  const headers = Object.fromEntries(
    Object.entries(action.headers).map(([name, value]) => [
      name,
      audience && name.toLowerCase() === 'authorization' ? value : render(value, context)
    ])
  );
  const body = render(action.body, context);
  const request = new Request(url, { method: action.method, headers, body: ['GET', 'HEAD'].includes(action.method) ? undefined : body });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), action.timeout_seconds * 1000);
  const started = Date.now();
  try {
    const { response, subrequests } = await guardedFetch(request, env, context.account.id, controller.signal, action.follow_redirects ? 5 : 0, 6, broker);
    const excerpt = await readExcerpt(response, redactions);
    const contentType = response.headers.get('content-type');
    return {
      status: action.success_status.some(([min, max]) => response.status >= min && response.status <= max)
        ? 'success'
        : 'failure',
      http_status: response.status,
      subrequests,
      duration_ms: Date.now() - started,
      request: redact(JSON.stringify({ url, method: action.method, headers, body }), redactions).slice(0, 4096),
      response_headers: redact(JSON.stringify(Object.fromEntries(response.headers)), redactions).slice(0, 2048),
      response_excerpt: excerpt.text,
      // Kept apart from the bounded headers so a run's result can always state them (services/run-result.js).
      content_type: contentType === null ? null : redact(contentType, redactions).slice(0, 256),
      response_truncated: excerpt.truncated
    };
  } finally { clearTimeout(timeout); }
}
