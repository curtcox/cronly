import { assert } from '../utils/errors.js';
import { references } from './templates.js';
import { DATA_LABEL } from './ai-action.js';

/**
 * The `agent_session` action (devicebasedauth.org B17 VX10 sessions adapter; anthropic_integration
 * §13.1): start a session of one of the owner's own Claude Managed Agents through DBA's broker
 * (POST /api/v1/claude/sessions), paid by their Anthropic link and signed with the job's DBA
 * credential (dba:models:invoke on claude-agents/<agent id>). Optionally wait for it to stop and
 * map the outcome to the run's result.
 *
 * `provider` is provider-neutral; only `anthropic` exists until OpenAI's Agents API is re-checked
 * (openai_integration §9.2). Prompts follow the ai action's hygiene: variables and run built-ins,
 * never secrets or trigger input; the run input goes as a separate block labelled as data.
 *
 * `mode: "result"` (anthropic_integration §13.2) finishes long sessions without polling: a job
 * triggered by Subetha with Anthropic's session webhooks (a Subetha ingest source on a topic, a
 * subscription filtered to the tag `session.status_idle` or `session.status_terminated`, delivered
 * to this job's trigger) reads the session named in the event through the broker and maps its
 * outcome to the run's result, as a waiting start run does.
 */
export const SESSION_PATH = '/api/v1/claude/sessions';
const AGENT = /^agent_[A-Za-z0-9]{1,100}$/;
const ENVIRONMENT = /^env_[A-Za-z0-9]{1,100}$/;
const LINK = /^lnk_[0-9A-Z]{16}$/;

const START_ONLY = ['agent_version', 'environment_id', 'prompt', 'outcome_rubric', 'budget_cents', 'wait', 'link'];

function normalizeResultAgentSession(value) {
  // Finishes a session another run started with wait: false, when its webhook arrives.
  const extra = START_ONLY.filter(k => value[k] !== undefined && value[k] !== null);
  assert(!extra.length, 'invalid_mode', `A result action reads a session another run started; leave out ${extra.join(', ')}`);
  const timeout = value.timeout_seconds ?? 30;
  assert(Number.isInteger(timeout) && timeout >= 5 && timeout <= 60, 'invalid_timeout', 'Timeout must be 5–60 seconds');
  return { type: 'agent_session', provider: 'anthropic', mode: 'result', agent: value.agent, timeout_seconds: timeout };
}

function assertSessionPrompts(value) {
  assert(
    typeof value.prompt === 'string' && value.prompt.length > 0 && value.prompt.length <= 32768,
    'invalid_prompt',
    'prompt must be 1–32768 characters'
  );
  assert(
    value.outcome_rubric === undefined ||
      value.outcome_rubric === null ||
      (typeof value.outcome_rubric === 'string' && value.outcome_rubric.length > 0 && value.outcome_rubric.length <= 16384),
    'invalid_prompt',
    'outcome_rubric must be at most 16384 characters'
  );
  for (const ref of references([value.prompt, value.outcome_rubric || ''])) {
    assert(
      !['secret', 'input'].includes(ref.type),
      'invalid_prompt',
      'Prompts cannot contain secrets or trigger input; the run input is sent to the agent separately, as data'
    );
  }
}

function assertSessionOptions(value) {
  assert(
    value.agent_version === undefined ||
      value.agent_version === null ||
      (Number.isSafeInteger(value.agent_version) && value.agent_version >= 1),
    'invalid_agent',
    'agent_version must be a positive whole number'
  );
  assert(
    typeof value.environment_id === 'string' && ENVIRONMENT.test(value.environment_id),
    'invalid_environment',
    'environment_id must be a Managed Agents environment id (env_…)'
  );
  const budget = value.budget_cents;
  assert(
    budget === undefined || budget === null || (Number.isSafeInteger(budget) && budget >= 1 && budget <= 100000),
    'invalid_budget',
    "budget_cents (the session's spend cap at Anthropic) must be 1–100000"
  );
  assert(value.wait === undefined || typeof value.wait === 'boolean', 'invalid_wait', 'wait must be true or false');
  assert(
    value.link === undefined || value.link === null || (typeof value.link === 'string' && LINK.test(value.link)),
    'invalid_link',
    'link must be a devicebasedauth.org provider link id (lnk_…)'
  );
}

/** Normalize a saved `agent_session` action. */
export function normalizeAgentSessionAction(value) {
  assert(
    value.provider === undefined || value.provider === 'anthropic',
    'invalid_provider',
    'provider must be anthropic (OpenAI agent sessions are not available yet)'
  );
  assert(typeof value.agent === 'string' && AGENT.test(value.agent), 'invalid_agent', 'agent must be one of your Managed Agents ids (agent_…)');
  assert(value.mode === undefined || value.mode === 'start' || value.mode === 'result', 'invalid_mode', 'mode must be start or result');
  if (value.mode === 'result') return normalizeResultAgentSession(value);
  assertSessionOptions(value);
  assertSessionPrompts(value);
  const timeout = value.timeout_seconds ?? 60;
  assert(Number.isInteger(timeout) && timeout >= 5 && timeout <= 60, 'invalid_timeout', 'Timeout must be 5–60 seconds');
  return {
    type: 'agent_session',
    provider: 'anthropic',
    agent: value.agent,
    ...(value.agent_version ? { agent_version: value.agent_version } : {}),
    environment_id: value.environment_id,
    prompt: value.prompt,
    ...(value.outcome_rubric ? { outcome_rubric: value.outcome_rubric } : {}),
    ...(value.budget_cents ? { budget_cents: value.budget_cents } : {}),
    wait: value.wait !== false,
    timeout_seconds: timeout,
    ...(value.link ? { link: value.link } : {})
  };
}

/**
 * The broker request starting the session. With a rubric the prompt becomes the outcome's
 * description (Managed Agents works toward it and grades itself); the input is a user message.
 * @param {Record<string, any>} action
 * @param {string} prompt
 * @param {string | undefined} rubric
 * @param {Record<string, any>} [input]
 * @param {{ job?: string, run?: string }} [meta]
 */
export function sessionRequestBody(action, prompt, rubric, input = {}, { job, run } = {}) {
  const data = Object.keys(input).length ? `${DATA_LABEL}\n${JSON.stringify(input)}` : null;
  const events = rubric
    ? [
        ...(data ? [{ type: 'user.message', content: [{ type: 'text', text: data }] }] : []),
        { type: 'user.define_outcome', description: prompt, rubric: { type: 'text', content: rubric } }
      ]
    : [{ type: 'user.message', content: [prompt, data].filter(Boolean).map(text => ({ type: 'text', text })) }];
  return {
    agent: action.agent_version ? { type: 'agent', id: action.agent, version: action.agent_version } : action.agent,
    environment_id: action.environment_id, title: `cronly ${job ?? 'job'}`.slice(0, 200), initial_events: events,
    ...(action.budget_cents ? { budget: { type: 'limit', max_list_cost: { amount: String(action.budget_cents), currency: 'USD' } } } : {}),
    metadata: { source: 'cronly.org', ...(job ? { job: String(job).slice(0, 512) } : {}), ...(run ? { run: String(run).slice(0, 512) } : {}) },
    ...(action.link ? { link: action.link } : {})
  };
}

function messageText(event) {
  return (Array.isArray(event.content) ? event.content : [])
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('');
}

/**
 * What a page of session events says about the outcome: the last agent message's text, the
 * latest session-level stop reason and any error after the last start of work.
 */
export function sessionOutcome(page) {
  const events = (Array.isArray(page?.data) ? page.data : []).filter(Boolean);
  /** @type {string | null} */
  let message = null;
  let stopReason = null;
  /** @type {string | null} */
  let error = null;
  for (const event of events) {
    if (event.type === 'session.status_running') error = null;
    if (event.type === 'agent.message') message = messageText(event);
    if (['session.status_idle', 'session.status_terminated'].includes(event.type)) stopReason = event.stop_reason?.type ?? stopReason;
    if (event.type === 'session.error') error = String(event.error?.message ?? event.message ?? 'Session error').slice(0, 200);
  }
  return { message, stopReason, error, complete: !page?.next_page };
}

const SESSION = /^sesn_[A-Za-z0-9]{1,100}$/;
// Vendor event types (Subetha tags them) after which a session has nothing to report yet.
const NOT_FINISHED = /(^|\.)(status_running|status_rescheduled|running|rescheduled|created)$/;

/**
 * The session a result run is about, from its input: a plain `session_id` (a manual run or a plain
 * webhook), or the thin event of a Subetha delivery (`subetha_message`, whose `message` is the
 * ingest event JSON with the session as `data_id`). Returns { id, type } or { skip } with why.
 */
export function sessionFromInput(input = {}) {
  if (typeof input.session_id === 'string') return SESSION.test(input.session_id) ? { id: input.session_id, type: null } : { skip: 'not_a_session' };
  let event;
  try {
    const envelope = JSON.parse(input.subetha_message ?? 'null');
    event = typeof envelope?.message === 'string' ? JSON.parse(envelope.message) : null;
  } catch { event = null; }
  if (!event || typeof event !== 'object') return { skip: 'no_session_event' };
  const type = typeof event.type === 'string' ? event.type.replace(/^[a-z]+\./, '') : null;
  const id = [event.data_id, event.id].find(v => typeof v === 'string' && SESSION.test(v));
  if (!id) return { skip: 'not_a_session' };
  if (type && NOT_FINISHED.test(type)) return { skip: 'not_finished', id, type };
  return { id, type };
}

/** The run result for a stopped session's events, shared by waiting start runs and result runs. */
export function stoppedOutcome(status, outcome) {
  if (outcome.error) return { status: 'failure', error: `The session reported an error: ${outcome.error}` };
  if (status === 'idle' && outcome.stopReason === 'requires_action') {
    return {
      status: 'failure',
      error: 'The agent is waiting for a tool confirmation or custom tool result; give cronly agents always_allow tools'
    };
  }
  if (status === 'idle' && outcome.stopReason === 'budget_reached') return { status: 'failure', error: 'The session reached its budget (budget_cents)' };
  return { status: 'success' };
}
