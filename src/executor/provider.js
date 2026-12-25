import { render } from '../services/templates.js';
import { redact } from '../services/secrets.js';
import { jobHttpSigner } from './job-http.js';
import { fetchBrokerAnswer } from './ai.js';
import { JOB_PROXY_HOST } from '../utils/job-templates.js';
import { PROVIDER_ACTIONS, providerRequest, providerState } from '../services/provider-action.js';

const RESULT_MAX = 8192;

/** Why DBA or the vendor refused, as a shared state when the refusal has one. */
function refusal(action, status, body) {
  let code = null;
  try {
    code = JSON.parse(body)?.code ?? null;
  } catch {
    /* vendor or proxy text */
  }
  const state = providerState(code);
  if (state) return { error: `${state}: ${code}`, state };
  return { error: `${action.type} answered ${status}${code ? ` (${code})` : ''}` };
}

/**
 * Run a `github`, `microsoft` or `google` action (services/provider-action.js): build the
 * operation's request, send it through devicebasedauth.org's proxy for that vendor with the job's
 * credential and a fresh DPoP proof, and map DBA's refusals to the shared states ("needs
 * approval", "needs scope", "needs admin consent", "needs installation").
 */
export async function executeProvider(execution, context, env, secrets) {
  const { action } = execution;
  const vendor = PROVIDER_ACTIONS[action.type];
  const redactions = { ...secrets };
  const broker = jobHttpSigner(env, context, redactions);
  const started = Date.now();
  let built;
  try {
    built = providerRequest(action, text => render(text, context));
  } catch (err) {
    return {
      status: 'failure',
      error: String(err.message || 'Invalid parameters').slice(0, 300),
      output_type: 'provider',
      duration_ms: 0
    };
  }
  const url = `https://${JOB_PROXY_HOST}${vendor.proxy}${built.path}`;
  const body = built.body === undefined ? undefined : JSON.stringify(built.body);
  const request = new Request(url, {
    method: built.method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    ...(body ? { body } : {})
  });
  const summary = redact(
    JSON.stringify({ provider: action.type, operation: action.operation, method: built.method, url }),
    redactions
  ).slice(0, 4096);
  const { response, answer, base } = await fetchBrokerAnswer(
    request,
    env,
    context.account.id,
    action.timeout_seconds,
    broker,
    { started, summary, outputType: 'provider', headerNames: ['dba-cost-microdollars', 'dba-cache', 'retry-after'] }
  );
  const meta = { ...base, content_type: response.headers.get('Content-Type') || 'application/json' };
  const text = redact(answer.complete ? answer.text : '', redactions);
  const excerpt = {
    response_excerpt: text.slice(0, RESULT_MAX),
    response_truncated: !answer.complete || text.length > RESULT_MAX
  };
  if (response.ok) return { status: 'success', ...meta, ...excerpt };
  return { status: 'failure', ...refusal(action, response.status, answer.text), ...meta, ...excerpt };
}
