import { render } from '../services/templates.js';
import { redact } from '../services/secrets.js';
import { guardedFetch } from './http.js';
import { jobHttpSigner } from './job-http.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { AI_AUDIENCE, AI_PROVIDERS, aiOutput, aiRequestBody, schemaProblem } from '../services/ai-action.js';

// max_tokens ≤ 8192 keeps real answers far below this; the run's CPU budget assumes it (cost-policy.js).
const MAX_ANSWER = 256 * 1024;
const RESULT_MAX = 8192;

/** Read at most `max` bytes of a broker answer; longer answers are refused rather than cut. */
export async function readCapped(response, max = MAX_ANSWER) {
  if (!response.body) return { text: '', complete: true };
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) return { text: '', complete: false };
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const all = new Uint8Array(bytes);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return { text: new TextDecoder().decode(all), complete: true };
}

/** Pick present response headers by name and serialize them within the log budget. */
export function pickResponseHeaders(response, names) {
  const entries = names
    .filter(name => response.headers.has(name))
    .map(name => [name, response.headers.get(name)]);
  return JSON.stringify(Object.fromEntries(entries)).slice(0, 2048);
}

/** Run a timeout-bounded broker/proxy fetch through guardedFetch and build the shared result base. */
export async function fetchBrokerAnswer(request, env, accountId, timeoutSeconds, broker, meta) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  try {
    const { response, subrequests } = await guardedFetch(request, env, accountId, controller.signal, 0, 6, broker);
    const answer = await readCapped(response);
    const response_headers = pickResponseHeaders(response, meta.headerNames);
    const base = {
      http_status: response.status,
      subrequests,
      duration_ms: Date.now() - meta.started,
      request: meta.summary,
      response_headers,
      output_type: meta.outputType
    };
    return { response, answer, base };
  } finally {
    clearTimeout(timeout);
  }
}

function validateAiSchema(schema, text, fail) {
  if (!schema) return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('The model output is not JSON', text);
  }
  const problem = schemaProblem(schema, value);
  return problem ? fail(`The model output does not match output_schema: ${problem}`, text) : null;
}

/**
 * Run an `ai` action (services/ai-action.js): render the prompt, POST it to devicebasedauth.org's
 * broker for the provider with the job's credential and a fresh DPoP proof, and turn the answer
 * into a run result whose output is the model's text (or its JSON, with output_schema).
 */
export async function executeAi(execution, context, env, secrets) {
  const { action } = execution;
  const route = AI_PROVIDERS[action.provider];
  const redactions = { ...secrets };
  const broker = jobHttpSigner(env, context, redactions);
  const prompt = render(action.prompt, context);
  const system = action.system ? render(action.system, context) : undefined;
  const body = JSON.stringify(aiRequestBody(action, prompt, system, context.input || {}));
  // The canonical audience; local mode maps it to the configured DBA in the signer's transport.
  const url = `https://${AI_AUDIENCE}${route.path}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(action.provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {})
  };
  const request = new Request(url, { method: 'POST', headers, body });
  const started = Date.now();
  const summary = redact(
    JSON.stringify({
      provider: action.provider,
      model: action.model,
      url,
      issuer: dbaIssuer(env),
      max_tokens: action.max_tokens,
      prompt_characters: prompt.length,
      input_keys: Object.keys(context.input || {})
    }),
    redactions
  ).slice(0, 4096);
  const { response, answer, base } = await fetchBrokerAnswer(
    request,
    env,
    context.account.id,
    action.timeout_seconds,
    broker,
    {
      started,
      summary,
      outputType: 'ai',
      headerNames: ['dba-payer', 'dba-link', 'dba-cost-microdollars', 'dba-event-cost-microdollars', 'retry-after']
    }
  );
  const fail = (error, text = '') => ({
    status: 'failure',
    error,
    ...base,
    response_excerpt: redact(text, redactions).slice(0, RESULT_MAX),
    content_type: 'text/plain',
    response_truncated: text.length > RESULT_MAX
  });
  if (!answer.complete) return fail('The model answer exceeded 256 KiB');
  let json;
  try {
    json = JSON.parse(answer.text);
  } catch {
    return fail('devicebasedauth.org did not answer with JSON', answer.text);
  }
  if (!response.ok) {
    const detail =
      typeof json?.code === 'string'
        ? `${json.code}: ${String(json.error || '').slice(0, 200)}`
        : `Broker answered ${response.status}`;
    return fail(detail, answer.text);
  }
  const out = aiOutput(action.provider, json);
  if (out.refused) return fail('The model declined to answer', out.text);
  if (out.cut) return fail('The model reached max_tokens before finishing', out.text);
  const schemaFailure = validateAiSchema(action.output_schema, out.text, fail);
  if (schemaFailure) return schemaFailure;
  const text = redact(out.text, redactions);
  return {
    status: 'success',
    ...base,
    response_excerpt: text.slice(0, RESULT_MAX),
    content_type: action.output_schema ? 'application/json' : 'text/plain',
    response_truncated: text.length > RESULT_MAX
  };
}
