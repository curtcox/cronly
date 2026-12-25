import { render } from '../services/templates.js';
import { redact } from '../services/secrets.js';
import { guardedFetch } from './http.js';
import { jobHttpSigner } from './job-http.js';
import { readCapped } from './ai.js';
import { AI_AUDIENCE } from '../services/ai-action.js';
import { SESSION_PATH, sessionFromInput, sessionOutcome, sessionRequestBody, stoppedOutcome } from '../services/agent-session-action.js';

const RESULT_MAX = 8192;
// A run signs at most six requests (durable-objects/job-proofs.js): one starts the session, one is
// kept for reading its events, the rest poll; a DPoP nonce retry spends one of them.
const PROOFS = 6;
const POLL_DELAYS_MS = [3000, 6000, 12000, 24000];
const DBA_HEADERS = ['dba-payer', 'dba-link', 'dba-cost-microdollars', 'dba-event-cost-microdollars', 'retry-after'];
const sleep = (ms, signal) =>
  /** @type {Promise<void>} */ (
    new Promise(resolve => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    })
  );

function makeSessionClient({ env, accountId, signal, broker, started, summary, redactions }) {
  let used = 0;
  let cost = 0;
  let lastStatus = null;
  let dba = {};
  const send = async (path, init) => {
    const { response, subrequests } = await guardedFetch(
      new Request(`https://${AI_AUDIENCE}${path}`, init),
      env,
      accountId,
      signal,
      0,
      PROOFS - used,
      broker
    );
    used += subrequests;
    lastStatus = response.status;
    dba = Object.fromEntries(
      DBA_HEADERS.filter(name => response.headers.has(name)).map(name => [name, response.headers.get(name)])
    );
    cost += Number(dba['dba-cost-microdollars'] || 0);
    const answer = await readCapped(response);
    /** @type {any} */
    let json = null;
    try {
      json = answer.complete ? JSON.parse(answer.text) : null;
    } catch {
      /* reported below */
    }
    return { ok: response.ok, json, text: answer.text };
  };
  const result = (status, value, error) => {
    const text = redact(JSON.stringify(value), redactions);
    return {
      status,
      ...(error ? { error } : {}),
      http_status: lastStatus,
      subrequests: used,
      duration_ms: Date.now() - started,
      request: summary,
      response_headers: JSON.stringify({ ...dba, 'dba-cost-microdollars-total': String(cost) }).slice(0, 2048),
      output_type: 'agent_session',
      response_excerpt: text.slice(0, RESULT_MAX),
      content_type: 'application/json',
      response_truncated: text.length > RESULT_MAX
    };
  };
  const brokerError = answer =>
    typeof answer.json?.code === 'string'
      ? `${answer.json.code}: ${String(answer.json.error || '').slice(0, 200)}`
      : `Broker answered ${lastStatus}`;
  return { send, result, brokerError, remainingProofs: () => PROOFS - used };
}

async function readStoppedOutcome(id, status, { send, result, brokerError, startedBy = undefined }) {
  const page = await send(`${SESSION_PATH}/${encodeURIComponent(id)}/events?limit=1000`, { method: 'GET' });
  if (!page.ok) return result('failure', { session_id: id, status, stop_reason: null, message: null }, brokerError(page));
  const outcome = sessionOutcome(page.json);
  const value = {
    session_id: id,
    status,
    stop_reason: outcome.stopReason,
    message: outcome.message,
    ...(startedBy ? { started_by: startedBy } : {}),
    ...(outcome.complete ? {} : { events_truncated: true })
  };
  const mapped = stoppedOutcome(status, outcome);
  return result(mapped.status, value, mapped.error);
}

async function pollUntilStopped(id, initialStatus, { deadline, signal, client }) {
  let status = initialStatus;
  for (const delay of POLL_DELAYS_MS) {
    if (status === 'idle' || status === 'terminated' || client.remainingProofs() < 2 || Date.now() + delay >= deadline) {
      break;
    }
    await sleep(delay, signal);
    const polled = await client.send(`${SESSION_PATH}/${encodeURIComponent(id)}`, { method: 'GET' });
    if (!polled.ok) {
      return {
        failed: client.result(
          'failure',
          { session_id: id, status, stop_reason: null, message: null },
          client.brokerError(polled)
        )
      };
    }
    status = polled.json?.status ?? status;
  }
  return { status };
}

async function finishWaitingSession(id, initialStatus, { action, deadline, signal, client }) {
  const polled = await pollUntilStopped(id, initialStatus, { deadline, signal, client });
  if (polled.failed) return polled.failed;
  const { status } = polled;
  if (status !== 'idle' && status !== 'terminated') {
    return client.result(
      'failure',
      { session_id: id, status, stop_reason: null, message: null },
      `The session is still ${status ?? 'starting'} after ${action.timeout_seconds} s; it keeps running at Anthropic (use wait: false for long tasks)`
    );
  }
  if (client.remainingProofs() < 1) {
    return client.result(
      status === 'idle' ? 'success' : 'failure',
      { session_id: id, status, stop_reason: null, message: null },
      status === 'idle' ? undefined : 'The session ended; its events could not be read within this run'
    );
  }
  return readStoppedOutcome(id, status, client);
}

/**
 * Run an `agent_session` action (services/agent-session-action.js): start the session through
 * devicebasedauth.org with the job's credential; with `wait`, poll it until it stops (within the
 * action's timeout and the run's proof budget) and read its final agent message. The output is
 * JSON { session_id, status, stop_reason, message }.
 */
export async function executeAgentSession(execution, context, env, secrets) {
  const { action } = execution;
  const redactions = { ...secrets };
  const broker = jobHttpSigner(env, context, redactions);
  const prompt = render(action.prompt, context);
  const rubric = action.outcome_rubric ? render(action.outcome_rubric, context) : undefined;
  const controller = new AbortController();
  const deadline = Date.now() + action.timeout_seconds * 1000;
  // Polls stop at the deadline; the final events read may finish within ten more seconds.
  const timeout = setTimeout(() => controller.abort(), action.timeout_seconds * 1000 + 10000);
  const summary = redact(
    JSON.stringify({
      provider: action.provider,
      agent: action.agent,
      ...(action.mode === 'result' ? { mode: 'result' } : {}),
      environment_id: action.environment_id,
      wait: action.wait,
      prompt_characters: prompt.length,
      outcome: Boolean(rubric),
      input_keys: Object.keys(context.input || {})
    }),
    redactions
  ).slice(0, 4096);
  const client = makeSessionClient({
    env,
    accountId: context.account.id,
    signal: controller.signal,
    broker,
    started: Date.now(),
    summary,
    redactions
  });
  try {
    if (action.mode === 'result') return await finishFromEvent(context.input || {}, client);
    const body = JSON.stringify(
      sessionRequestBody(action, prompt, rubric, context.input || {}, { job: context.job.name, run: context.run.id })
    );
    const created = await client.send(SESSION_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    if (!created.ok || typeof created.json?.id !== 'string') {
      const error = created.ok ? 'devicebasedauth.org did not return a session' : client.brokerError(created);
      return client.result('failure', { session_id: null, status: null, stop_reason: null, message: null }, error);
    }
    const id = created.json.id;
    const initialStatus = created.json.status ?? null;
    if (!action.wait) {
      return client.result('success', { session_id: id, status: initialStatus, stop_reason: null, message: null });
    }
    return await finishWaitingSession(id, initialStatus, { action, deadline, signal: controller.signal, client });
  } finally {
    clearTimeout(timeout);
  }
}

function startedByMeta(meta) {
  if (meta?.source !== 'cronly.org' || typeof meta.job !== 'string') return undefined;
  return { job: meta.job, ...(typeof meta.run === 'string' ? { run: meta.run } : {}) };
}

/**
 * `mode: "result"`: the session a webhook says has stopped (services/agent-session-action.js
 * sessionFromInput), read through the broker (two signed requests) and mapped like a waiting run.
 * Events about other things, unfinished sessions, sessions this account did not start through
 * devicebasedauth.org and other agents' sessions are skipped as successes, so one Subetha topic
 * can feed several result jobs.
 */
async function finishFromEvent(input, client) {
  const { send, result, brokerError } = client;
  const found = sessionFromInput(input);
  const skipped = (id, why, status = null) =>
    result('success', { session_id: id ?? null, status, stop_reason: null, message: null, skipped: why });
  if (found.skip) {
    if (found.skip !== 'not_finished' && typeof input.session_id === 'string') {
      return result('failure', { session_id: null, status: null, stop_reason: null, message: null }, 'session_id must be a session id (sesn_…)');
    }
    return skipped(found.id, found.skip);
  }
  const session = await send(`${SESSION_PATH}/${encodeURIComponent(found.id)}`, { method: 'GET' });
  if (!session.ok) {
    if (session.json?.code === 'response_not_found') return skipped(found.id, 'not_started_here');
    if (session.json?.code === 'model_not_granted') return skipped(found.id, 'other_agent');
    return result('failure', { session_id: found.id, status: null, stop_reason: null, message: null }, brokerError(session));
  }
  const status = session.json?.status ?? null;
  if (status !== 'idle' && status !== 'terminated') return skipped(found.id, 'not_finished', status);
  return readStoppedOutcome(found.id, status, { ...client, startedBy: startedByMeta(session.json?.metadata) });
}
