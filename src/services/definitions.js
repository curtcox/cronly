import { assert } from '../utils/errors.js';
import { validateTemplates, references } from './templates.js';
import { normalizeAiAction } from './ai-action.js';
import { normalizeProviderAction, PROVIDER_ACTION_TYPES } from './provider-action.js';
import { normalizeAgentSessionAction } from './agent-session-action.js';
import { validateDestination } from './destinations.js';
import { cron } from './cron.js';
import { money } from '../utils/money.js';
import { COST_POLICY } from '../utils/cost-policy.js';
export const COLLECTIONS = ['variables', 'secrets', 'actions', 'jobs'];
/** Return job settings without the read-time quote, including for legacy rows. */
export function jobDefinition({ max_run_microdollars: _quote, ...definition }) {
  return definition;
}
/** Keep the same addressable name grammar across every definition. */
export function validateName(name) {
  assert(
    typeof name === 'string' && /^[a-z0-9-]{1,64}$/.test(name),
    'invalid_name',
    'Names must contain 1–64 lowercase letters, numbers or hyphens'
  );
  return name;
}
const FORBIDDEN_HEADERS = ['host', 'connection', 'upgrade', 'content-length', 'transfer-encoding'];

function normalizeJavascriptAction(value) {
  assert(
    typeof value.source === 'string' && new TextEncoder().encode(value.source).length <= 262144,
    'invalid_source',
    'Source must be at most 256 KB'
  );
  assert(Number.isInteger(value.cpu_ms) && value.cpu_ms >= 10 && value.cpu_ms <= 30000, 'invalid_limits', 'CPU limit must be 10–30000 ms');
  assert(
    Number.isInteger(value.subrequests) && value.subrequests >= 0 && value.subrequests <= 50,
    'invalid_limits',
    'Subrequest limit must be 0–50'
  );
  return { type: 'javascript', source: value.source, cpu_ms: value.cpu_ms, subrequests: value.subrequests };
}

function validHttpHeaders(headers) {
  if (headers === undefined) return true;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return false;
  return Object.entries(headers).every(
    ([k, v]) =>
      /^[a-zA-Z0-9-]+$/.test(k) &&
      !FORBIDDEN_HEADERS.includes(k.toLowerCase()) &&
      typeof v === 'string' &&
      !/[\r\n]/.test(v)
  );
}

function validSuccessRanges(success) {
  return (
    Array.isArray(success) &&
    success.length > 0 &&
    success.length <= 10 &&
    success.every(
      range =>
        Array.isArray(range) &&
        range.length === 2 &&
        range.every(Number.isInteger) &&
        range[0] >= 100 &&
        range[1] <= 599 &&
        range[0] <= range[1]
    )
  );
}

function normalizeHttpAction(value) {
  assert(
    value.type === undefined || value.type === 'http',
    'invalid_type',
    'Expected http, javascript, ai, agent_session, github, microsoft or google action'
  );
  const method = value.method || 'GET';
  const timeout = value.timeout_seconds ?? 10;
  assert(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method), 'invalid_method', 'Invalid HTTP method');
  assert(Number.isInteger(timeout) && timeout >= 1 && timeout <= 30, 'invalid_timeout', 'Timeout must be 1–30 seconds');
  assert(typeof value.url === 'string' && value.url.length <= 8192, 'invalid_url', 'Expected a URL');
  // Resolve variable-only URLs during cross-reference validation; secrets cannot choose hosts.
  const hostTemplate = value.url.split('/').slice(0, 3).join('/');
  assert(
    !references(hostTemplate).some(r => ['secret', 'input'].includes(r.type)),
    'invalid_url',
    'Secrets and webhook input cannot choose a destination host'
  );
  assert(validHttpHeaders(value.headers), 'invalid_headers', 'Invalid headers');
  // Saved GET/HEAD actions include an empty body; exports must remain valid input.
  assert(
    value.body === undefined ||
      (typeof value.body === 'string' &&
        value.body.length <= 32768 &&
        (value.body.length === 0 || !['GET', 'HEAD'].includes(method))),
    'invalid_body',
    'Invalid HTTP body'
  );
  const success = value.success_status || [[200, 299]];
  assert(validSuccessRanges(success), 'invalid_success_rule', 'Expected status ranges');
  return {
    type: 'http',
    method,
    url: value.url,
    headers: value.headers || {},
    body: value.body || '',
    timeout_seconds: timeout,
    follow_redirects: value.follow_redirects === true,
    success_status: success
  };
}

function normalizeAction(value) {
  if (value.type === 'javascript') return normalizeJavascriptAction(value);
  if (value.type === 'ai') return normalizeAiAction(value);
  if (value.type === 'agent_session') return normalizeAgentSessionAction(value);
  if (PROVIDER_ACTION_TYPES.includes(value.type)) return normalizeProviderAction(value);
  return normalizeHttpAction(value);
}

function normalizeJob(value) {
  validateName(value.action);
  const timezone = value.timezone || 'UTC';
  if (value.cron !== null) assert(cron(value.cron, timezone).nextRun(), 'invalid_cron', 'Cron expression has no future fire');
  const overlap = value.overlap || 'skip';
  const missed = value.missed || 'skip';
  const retries = value.retries ?? 0;
  assert(
    ['skip', 'allow'].includes(overlap) &&
      ['skip', 'run_once'].includes(missed) &&
      Number.isInteger(retries) &&
      retries >= 0 &&
      retries <= 3,
    'invalid_policy',
    'Invalid job policies'
  );
  assert(value.enabled === undefined || typeof value.enabled === 'boolean', 'invalid_enabled', 'enabled must be boolean');
  const budget = {};
  for (const window of ['day', 'month']) {
    if (value.budget?.[window] != null) budget[window] = money(value.budget[window]);
  }
  return { action: value.action, cron: value.cron, timezone, overlap, missed, retries, enabled: value.enabled !== false, budget };
}

/** Normalize definitions before atomic reference validation. */
export function normalize(kind, value) {
  if (kind === 'variables' || kind === 'secrets') {
    assert(
      typeof value?.value === 'string' && value.value.length <= 8192 && (kind !== 'secrets' || value.value.length > 0),
      'invalid_value',
      'Expected a string value up to 8192 characters'
    );
    return value.value;
  }
  assert(value && typeof value === 'object' && !Array.isArray(value), 'invalid_definition', 'Expected an object');
  if (kind === 'actions') return normalizeAction(value);
  assert(kind === 'jobs', 'invalid_kind', 'Unknown collection');
  return normalizeJob(value);
}
/** Validate the resulting whole graph so deletions cannot strand active definitions. */
export function validateConfig(config, profile, now = Date.now()) {
  assert(new TextEncoder().encode(JSON.stringify(config)).length <= 1048576, 'config_size_limit', 'Total account definitions must fit within 1 MB', 413);
  const limit = now - profile.created_at < 7 * 86400000 ? COST_POLICY.newAccountMaxJobs : COST_POLICY.maxJobs;
  assert(Object.keys(config.jobs).length <= limit, 'job_limit', `Account job limit is ${limit}`);
  for (const action of Object.values(config.actions)) {
    if (action.type === 'javascript') continue;
    validateTemplates(action, config);
    if (action.type === 'ai' || action.type === 'agent_session' || PROVIDER_ACTION_TYPES.includes(action.type)) continue;
    const url = action.url.replace(/\{\{\s*var\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_, name) => config.variables[name]);
    validateDestination(url.replace(/\{\{[^}]+\}\}/g, 'preview'));
  }
  for (const job of Object.values(config.jobs)) {
    assert(Object.hasOwn(config.actions, job.action), 'unknown_action', `Unknown action: ${job.action}`);
  }
}
