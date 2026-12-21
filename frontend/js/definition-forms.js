/** Form templates and payload builders for variables, secrets, actions and jobs. */
import { escapeHtml as e } from './api.js';
import { state, json } from './workspace.js';

const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const AI_PROVIDERS = [
  ['anthropic', 'Anthropic (Claude)'],
  ['openai', 'OpenAI'],
  ['google', 'Google (Gemini on Vertex)']
];
const DEFAULT_JS_SOURCE = [
  'export default async function run(ctx) {',
  '  console.log(ctx.run.id);',
  '  return { ok: true };',
  '}'
].join('\n');

function httpActionFields(action) {
  const methods = HTTP_METHODS.map(m => `<option ${action.method === m ? 'selected' : ''}>${m}</option>`).join('');
  return `<div id="http-fields" ${action.type !== 'http' ? 'hidden' : ''}>
    <div class="fields">
      <label>Method<select name="method">${methods}</select></label>
      <label>Timeout / seconds<input type="number" name="timeout_seconds" min="1" max="30" value="${e(action.timeout_seconds || 10)}"></label>
      <label class="wide">URL<input name="url" placeholder="https://api.example.com/health" value="${e(action.url || '')}"></label>
      <label class="wide">Headers / JSON<textarea name="headers" rows="3">${json(action.headers || {})}</textarea></label>
      <label class="wide">Body<textarea name="body" rows="4">${e(action.body || '')}</textarea></label>
      <label class="wide">Success status ranges / JSON<textarea name="success_status" rows="2">${json(action.success_status || [[200, 299]])}</textarea></label>
    </div>
    <label class="check"><input type="checkbox" name="follow_redirects"
      ${action.follow_redirects ? 'checked' : ''}>Follow redirects (up to five; destinations checked)</label>
  </div>`;
}

function jsActionFields(action) {
  return `<div id="js-fields" ${action.type !== 'javascript' ? 'hidden' : ''}>
    <div class="fields">
      <label>CPU limit / milliseconds<input name="cpu_ms" type="number" min="10" max="30000" value="${e(action.cpu_ms || 100)}"></label>
      <label>Allowed subrequests<input name="subrequests" type="number" min="0" max="50" value="${e(action.subrequests ?? 5)}"></label>
    </div>
    <label>Module source<textarea class="code-editor" name="source" rows="12" spellcheck="false">${e(action.source || DEFAULT_JS_SOURCE)}</textarea></label>
    <details><summary class="note">Syntax preview</summary><pre id="source-highlight"></pre></details>
    <p class="note" id="js-price"></p>
    <p class="note">No npm resolution. Native networking is blocked; use ctx.fetch. Console output is captured and redacted.</p>
  </div>`;
}

function aiActionFields(action) {
  const providers = AI_PROVIDERS.map(
    ([value, label]) => `<option value="${value}" ${action.provider === value ? 'selected' : ''}>${label}</option>`
  ).join('');
  const schemaPlaceholder = '{"type":"object","properties":{"label":{"enum":["ok","alert"]}},"required":["label"]}';
  return `<div id="ai-fields" ${action.type !== 'ai' ? 'hidden' : ''}>
    <div class="fields">
      <label>Provider<select name="provider">${providers}</select></label>
      <label>Model<input name="model" placeholder="claude-haiku-5-5" value="${e(action.model || '')}"></label>
      <label>Max output tokens<input name="max_tokens" type="number" min="1" max="8192" value="${e(action.max_tokens || 1024)}"></label>
      <label>Model timeout / seconds<input name="ai_timeout_seconds" type="number" min="1" max="60"
        value="${e(action.type === 'ai' ? action.timeout_seconds : 30)}"></label>
      <label class="wide">Provider link (optional)<input name="link"
        placeholder="lnk_… (needed when several links serve this model)" value="${e(action.link || '')}"></label>
      <label class="wide">System (optional)<textarea name="system" rows="2">${e(action.system || '')}</textarea></label>
      <label class="wide">Prompt<textarea name="prompt" rows="5" placeholder="Summarize the alert for {{var.team}}">${e(action.prompt || '')}</textarea></label>
      <label class="wide">Output schema / JSON (optional)<textarea name="output_schema" rows="4"
        placeholder='${schemaPlaceholder}'>${action.output_schema ? json(action.output_schema) : ''}</textarea></label>
    </div>
    <p class="note">
      Calls the model through devicebasedauth.org with this job's own access (give it devicebasedauth.org access below)
      and your provider link, which pays the vendor. Prompts may use variables but never secrets or trigger input;
      the run input is sent separately, as data. With a schema, the run succeeds only when the output matches.
    </p>
  </div>`;
}

function agentSessionFields(action) {
  const isSession = action.type === 'agent_session';
  return `<div id="agent-fields" ${!isSession ? 'hidden' : ''}>
    <div class="fields">
      <label>Mode<select name="session_mode">
        <option value="start" ${action.mode === 'result' ? '' : 'selected'}>Start a session</option>
        <option value="result" ${action.mode === 'result' ? 'selected' : ''}>Finish a session from its webhook</option>
      </select></label>
      <label>Agent id<input name="agent" placeholder="agent_…" value="${e(action.agent || '')}"></label>
      <label>Environment id<input name="environment_id" placeholder="env_…" value="${e(action.environment_id || '')}"></label>
      <label>Session budget / cents (optional)<input name="budget_cents" type="number" min="1" max="100000" value="${e(action.budget_cents || '')}"></label>
      <label>Wait timeout / seconds<input name="session_timeout_seconds" type="number" min="5" max="60"
        value="${e(isSession ? action.timeout_seconds : 60)}"></label>
      <label class="wide">Provider link (optional)<input name="session_link" placeholder="lnk_…" value="${e(isSession ? action.link || '' : '')}"></label>
      <label class="wide">Prompt<textarea name="session_prompt" rows="5"
        placeholder="Triage the alert for {{var.team}}">${e(isSession ? action.prompt || '' : '')}</textarea></label>
      <label class="wide">Outcome rubric (optional)<textarea name="outcome_rubric" rows="3">${e(action.outcome_rubric || '')}</textarea></label>
    </div>
    <label class="check"><input type="checkbox" name="wait"
      ${action.wait === false ? '' : 'checked'}>Wait for the session to stop and return its final message (up to 60 s)</label>
    <p class="note">
      Starts one of your Claude Managed Agents through devicebasedauth.org with this job's access
      (grant <code>claude-agents/agent_…</code> below) and your Anthropic link.
      Longer tasks: turn off waiting; the session keeps running at Anthropic.
      Give the agent always-allow tools: a session waiting for confirmation fails the run.
      <em>Finish from its webhook</em> reads the session named by the trigger
      (a Subetha topic with Anthropic's session webhooks, filtered to <code>session.status_idle</code>);
      it needs only the agent id.
    </p>
  </div>`;
}

function actionFields(nameField, value) {
  const action = value || { type: 'http', method: 'GET', timeout_seconds: 10, cpu_ms: 100, subrequests: 5 };
  return `${nameField}
    <label>Type<select name="type" id="action-type">
      <option value="http" ${action.type === 'http' ? 'selected' : ''}>HTTP request</option>
      <option value="javascript" ${action.type === 'javascript' ? 'selected' : ''}>JavaScript module</option>
      <option value="ai" ${action.type === 'ai' ? 'selected' : ''}>Model call (ai)</option>
      <option value="agent_session" ${action.type === 'agent_session' ? 'selected' : ''}>Claude agent session</option>
    </select></label>
    ${httpActionFields(action)}
    ${jsActionFields(action)}
    ${aiActionFields(action)}
    ${agentSessionFields(action)}`;
}

function jobFields(nameField, value) {
  const job = value || {
    timezone: 'UTC',
    cron: '0 * * * *',
    enabled: true,
    overlap: 'skip',
    missed: 'skip',
    retries: 0,
    budget: {}
  };
  const actions = Object.keys(state.config.actions)
    .map(name => `<option ${job.action === name ? 'selected' : ''}>${e(name)}</option>`)
    .join('');
  return `${nameField}
    <label>Action<select name="action" id="job-action" required>${actions}</select></label>
    <div class="fields">
      <label>Cron (blank for on demand only)<input name="cron" id="job-cron" value="${e(job.cron || '')}" placeholder="0 * * * *"></label>
      <label>Time zone<input name="timezone" id="job-timezone" value="${e(job.timezone)}" required></label>
    </div>
    <div id="cron-preview" class="schedule-preview" aria-live="polite"></div>
    <label>Describe the schedule<textarea id="job-prose" rows="2" maxlength="4096" placeholder="Weekdays at 7am"></textarea></label>
    <button type="button" id="translate-job" class="secondary">Quote prose translation</button>
    <div id="job-translation" aria-live="polite"></div>
    <div class="fields">
      <label>Scheduled / manual run maximum<output id="job-run-price" for="job-action"></output></label>
      <label>Webhook run maximum<output id="job-hook-price" for="job-action"></output></label>
    </div>
    <p class="note" id="job-run-price-note"></p>
    <div class="fields">
      <label>Overlap<select name="overlap">
        <option ${job.overlap === 'skip' ? 'selected' : ''}>skip</option>
        <option ${job.overlap === 'allow' ? 'selected' : ''}>allow</option>
      </select></label>
      <label>Missed run<select name="missed">
        <option ${job.missed === 'skip' ? 'selected' : ''}>skip</option>
        <option ${job.missed === 'run_once' ? 'selected' : ''}>run_once</option>
      </select></label>
      <label>Immediate retries<input name="retries" type="number" min="0" max="3" value="${e(job.retries)}"></label>
      <label>Daily budget / µ$<input name="budget_day" type="number" min="0" value="${e(job.budget.day ?? '')}" placeholder="No limit beyond balance"></label>
      <label>Monthly budget / µ$<input name="budget_month" type="number" min="0" value="${e(job.budget.month ?? '')}"></label>
    </div>
    <label class="check"><input type="checkbox" name="enabled" ${job.enabled ? 'checked' : ''}>Enabled</label>`;
}

/** Renders the create/edit form for variables, secrets, actions or jobs. */
export function definitionForm(kind) {
  const value = state.editing ? state.config[kind][state.editing] : undefined;
  const nameField =
    '<label>Name<input name="name" pattern="[a-z0-9\\-]{1,64}" maxlength="64" required ' +
    `value="${e(state.editing || '')}" ${state.editing ? 'readonly' : ''}></label>`;
  let fields;
  if (kind === 'variables') {
    fields = `${nameField}
      <label>Value<textarea rows="4" name="value" required>${e(value || '')}</textarea></label>
      <p class="note">Available in actions as {{var.NAME}}.</p>`;
  } else if (kind === 'secrets') {
    fields = `${nameField}
      <label>New secret value (write-only)<input type="password" autocomplete="new-password" name="value" required></label>
      <p class="note">Existing values cannot be read. Saving replaces the encrypted value.</p>`;
  } else if (kind === 'actions') {
    fields = actionFields(nameField, value);
  } else {
    fields = jobFields(nameField, value);
  }
  return `<form id="definition-form" data-kind="${kind}">${fields}
    <div class="form-actions">
      <button type="submit">Review save · ${state.deployment.prices.change} µ$</button>
      <button type="button" id="new-definition" class="secondary">Clear / new</button>
    </div>
  </form>`;
}

function actionPayload(fields, data) {
  if (fields.type === 'javascript') {
    return {
      type: 'javascript',
      source: fields.source,
      cpu_ms: Number(fields.cpu_ms),
      subrequests: Number(fields.subrequests)
    };
  }
  if (fields.type === 'agent_session' && fields.session_mode === 'result') {
    return {
      type: 'agent_session',
      provider: 'anthropic',
      mode: 'result',
      agent: fields.agent,
      timeout_seconds: Math.min(Number(fields.session_timeout_seconds) || 30, 60)
    };
  }
  if (fields.type === 'agent_session') {
    return {
      type: 'agent_session',
      provider: 'anthropic',
      agent: fields.agent,
      environment_id: fields.environment_id,
      prompt: fields.session_prompt,
      outcome_rubric: fields.outcome_rubric || undefined,
      budget_cents: fields.budget_cents ? Number(fields.budget_cents) : undefined,
      wait: data.has('wait'),
      timeout_seconds: Number(fields.session_timeout_seconds),
      link: fields.session_link || undefined
    };
  }
  if (fields.type === 'ai') {
    return {
      type: 'ai',
      provider: fields.provider,
      model: fields.model,
      prompt: fields.prompt,
      system: fields.system || undefined,
      max_tokens: Number(fields.max_tokens),
      timeout_seconds: Number(fields.ai_timeout_seconds),
      link: fields.link || undefined,
      output_schema: fields.output_schema.trim() ? JSON.parse(fields.output_schema) : undefined
    };
  }
  return {
    type: 'http',
    method: fields.method,
    url: fields.url,
    headers: JSON.parse(fields.headers),
    body: fields.body || undefined,
    timeout_seconds: Number(fields.timeout_seconds),
    follow_redirects: data.has('follow_redirects'),
    success_status: JSON.parse(fields.success_status)
  };
}

/** Builds the API request body for a submitted definition form. */
export function definitionPayload(kind, fields, data) {
  if (['variables', 'secrets'].includes(kind)) return { value: fields.value };
  if (kind === 'actions') return actionPayload(fields, data);
  return {
    action: fields.action,
    cron: fields.cron.trim() || null,
    timezone: fields.timezone,
    overlap: fields.overlap,
    missed: fields.missed,
    retries: Number(fields.retries),
    enabled: data.has('enabled'),
    budget: {
      day: fields.budget_day === '' ? undefined : Number(fields.budget_day),
      month: fields.budget_month === '' ? undefined : Number(fields.budget_month)
    }
  };
}
