import { assert } from '../utils/errors.js';
import { references } from '../executor/templates.js';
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
 */
export const SESSION_PATH = '/api/v1/claude/sessions';
const AGENT = /^agent_[A-Za-z0-9]{1,100}$/;
const ENVIRONMENT = /^env_[A-Za-z0-9]{1,100}$/;
const LINK = /^lnk_[0-9A-Z]{16}$/;

/** Normalize a saved `agent_session` action. */
export function normalizeAgentSessionAction(value) {
  assert(value.provider === undefined || value.provider === 'anthropic', 'invalid_provider', 'provider must be anthropic (OpenAI agent sessions are not available yet)');
  assert(typeof value.agent === 'string' && AGENT.test(value.agent), 'invalid_agent', 'agent must be one of your Managed Agents ids (agent_…)');
  assert(value.agent_version === undefined || value.agent_version === null || (Number.isSafeInteger(value.agent_version) && value.agent_version >= 1), 'invalid_agent', 'agent_version must be a positive whole number');
  assert(typeof value.environment_id === 'string' && ENVIRONMENT.test(value.environment_id), 'invalid_environment', 'environment_id must be a Managed Agents environment id (env_…)');
  assert(typeof value.prompt === 'string' && value.prompt.length > 0 && value.prompt.length <= 32768, 'invalid_prompt', 'prompt must be 1–32768 characters');
  assert(value.outcome_rubric === undefined || value.outcome_rubric === null || (typeof value.outcome_rubric === 'string' && value.outcome_rubric.length > 0 && value.outcome_rubric.length <= 16384), 'invalid_prompt', 'outcome_rubric must be at most 16384 characters');
  for (const ref of references([value.prompt, value.outcome_rubric || ''])) assert(!['secret', 'input'].includes(ref.type), 'invalid_prompt', 'Prompts cannot contain secrets or trigger input; the run input is sent to the agent separately, as data');
  const budget = value.budget_cents;
  assert(budget === undefined || budget === null || (Number.isSafeInteger(budget) && budget >= 1 && budget <= 100000), 'invalid_budget', 'budget_cents (the session\'s spend cap at Anthropic) must be 1–100000');
  assert(value.wait === undefined || typeof value.wait === 'boolean', 'invalid_wait', 'wait must be true or false');
  const timeout = value.timeout_seconds ?? 60;
  assert(Number.isInteger(timeout) && timeout >= 5 && timeout <= 60, 'invalid_timeout', 'Timeout must be 5–60 seconds');
  assert(value.link === undefined || value.link === null || (typeof value.link === 'string' && LINK.test(value.link)), 'invalid_link', 'link must be a devicebasedauth.org provider link id (lnk_…)');
  return {
    type: 'agent_session', provider: 'anthropic', agent: value.agent, ...(value.agent_version ? { agent_version: value.agent_version } : {}), environment_id: value.environment_id,
    prompt: value.prompt, ...(value.outcome_rubric ? { outcome_rubric: value.outcome_rubric } : {}), ...(budget ? { budget_cents: budget } : {}),
    wait: value.wait !== false, timeout_seconds: timeout, ...(value.link ? { link: value.link } : {})
  };
}

/**
 * The broker request starting the session. With a rubric the prompt becomes the outcome's
 * description (Managed Agents works toward it and grades itself); the input is a user message.
 */
export function sessionRequestBody(action, prompt, rubric, input = {}, { job, run } = {}) {
  const data = Object.keys(input).length ? `${DATA_LABEL}\n${JSON.stringify(input)}` : null;
  const events = rubric
    ? [...(data ? [{ type: 'user.message', content: [{ type: 'text', text: data }] }] : []), { type: 'user.define_outcome', description: prompt, rubric: { type: 'text', content: rubric } }]
    : [{ type: 'user.message', content: [prompt, data].filter(Boolean).map(text => ({ type: 'text', text })) }];
  return {
    agent: action.agent_version ? { type: 'agent', id: action.agent, version: action.agent_version } : action.agent,
    environment_id: action.environment_id, title: `cronly ${job ?? 'job'}`.slice(0, 200), initial_events: events,
    ...(action.budget_cents ? { budget: { type: 'limit', max_list_cost: { amount: String(action.budget_cents), currency: 'USD' } } } : {}),
    metadata: { source: 'cronly.org', ...(job ? { job: String(job).slice(0, 512) } : {}), ...(run ? { run: String(run).slice(0, 512) } : {}) },
    ...(action.link ? { link: action.link } : {})
  };
}

/**
 * What a page of session events says about the outcome: the last agent message's text, the
 * latest session-level stop reason and any error after the last start of work.
 */
export function sessionOutcome(page) {
  const events = Array.isArray(page?.data) ? page.data : [];
  let message = null; let stopReason = null; let error = null;
  for (const event of events) {
    if (event?.type === 'session.status_running') error = null;
    if (event?.type === 'agent.message') message = (Array.isArray(event.content) ? event.content : []).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('');
    if (event?.type === 'session.status_idle' || event?.type === 'session.status_terminated') stopReason = event.stop_reason?.type ?? stopReason;
    if (event?.type === 'session.error') error = String(event.error?.message ?? event.message ?? 'Session error').slice(0, 200);
  }
  return { message, stopReason, error, complete: !page?.next_page };
}
