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
  const reader = response.body.getReader(); const chunks = []; let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) return { text: '', complete: false };
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  const all = new Uint8Array(bytes); let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  return { text: new TextDecoder().decode(all), complete: true };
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
  const request = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(action.provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}) }, body });
  const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), action.timeout_seconds * 1000);
  const started = Date.now();
  const summary = redact(JSON.stringify({ provider: action.provider, model: action.model, url, issuer: dbaIssuer(env), max_tokens: action.max_tokens, prompt_characters: prompt.length, input_keys: Object.keys(context.input || {}) }), redactions).slice(0, 4096);
  try {
    const { response, subrequests } = await guardedFetch(request, env, context.account.id, controller.signal, 0, 6, broker);
    const answer = await readCapped(response);
    const dba = Object.fromEntries(['dba-payer', 'dba-link', 'dba-cost-microdollars', 'dba-event-cost-microdollars', 'retry-after'].filter(name => response.headers.has(name)).map(name => [name, response.headers.get(name)]));
    const base = { http_status: response.status, subrequests, duration_ms: Date.now() - started, request: summary, response_headers: JSON.stringify(dba).slice(0, 2048), output_type: 'ai' };
    const fail = (error, text = '') => ({ status: 'failure', error, ...base, response_excerpt: redact(text, redactions).slice(0, RESULT_MAX), content_type: 'text/plain', response_truncated: text.length > RESULT_MAX });
    if (!answer.complete) return fail('The model answer exceeded 256 KiB');
    let json;
    try { json = JSON.parse(answer.text); } catch { return fail('devicebasedauth.org did not answer with JSON', answer.text); }
    if (!response.ok) return fail(typeof json?.code === 'string' ? `${json.code}: ${String(json.error || '').slice(0, 200)}` : `Broker answered ${response.status}`, answer.text);
    const out = aiOutput(action.provider, json);
    if (out.refused) return fail('The model declined to answer', out.text);
    if (out.cut) return fail('The model reached max_tokens before finishing', out.text);
    if (action.output_schema) {
      let value;
      try { value = JSON.parse(out.text); } catch { return fail('The model output is not JSON', out.text); }
      const problem = schemaProblem(action.output_schema, value);
      if (problem) return fail(`The model output does not match output_schema: ${problem}`, out.text);
    }
    const text = redact(out.text, redactions);
    return { status: 'success', ...base, response_excerpt: text.slice(0, RESULT_MAX), content_type: action.output_schema ? 'application/json' : 'text/plain', response_truncated: text.length > RESULT_MAX };
  } finally { clearTimeout(timeout); }
}
