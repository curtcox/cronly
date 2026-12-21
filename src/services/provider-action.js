import { assert } from '../utils/errors.js';
import { references } from './templates.js';

/**
 * The `github`, `microsoft` and `google` actions (devicebasedauth.org B17 VX11; GH6, MS5, GO5;
 * cronly task B4): one framework. Each names an operation from its vendor's table (operation →
 * proxy method, path template, body mapping) or the raw `request` operation, and runs through
 * devicebasedauth.org's grant-enforcing proxy (`/api/v1/<vendor>/proxy/…`) signed with the job's
 * own DBA credential, whose audience is the vendor's (github.com, graph.microsoft.com,
 * googleapis.com). Cronly holds no vendor token; DBA checks the grant and the consent.
 *
 * Parameters may use variables, run built-ins and trigger input, never secrets (they would leave
 * for the vendor). Path parameters are checked again after rendering and encoded as one segment.
 */
const ID = /^[A-Za-z0-9._@:!=$~+-]{1,256}$/;
const TEXT_MAX = 32768;
const JSON_MAX = 8192;
const RAW_PATH = /^[A-Za-z0-9._~!$&'()*+,;=:@/%-]{1,1024}$/;

// Parameter kinds: id (one path segment), text, list (≤ 50 strings), row (≤ 100 scalars), object
// (a JSON object ≤ 8 KiB whose string values may hold templates). A trailing `?` marks optional.
const OPS = {
  github: {
    create_issue: {
      method: 'POST',
      path: 'repos/{owner}/{repo}/issues',
      params: { owner: 'id', repo: 'id', title: 'text', body: 'text?', labels: 'list?' },
      body: p => ({
        title: p.title,
        ...(p.body ? { body: p.body } : {}),
        ...(p.labels ? { labels: p.labels } : {})
      })
    },
    comment: {
      method: 'POST',
      path: 'repos/{owner}/{repo}/issues/{number}/comments',
      params: { owner: 'id', repo: 'id', number: 'id', body: 'text' },
      body: p => ({ body: p.body })
    },
    dispatch_workflow: {
      method: 'POST',
      path: 'repos/{owner}/{repo}/actions/workflows/{workflow}/dispatches',
      params: { owner: 'id', repo: 'id', workflow: 'id', ref: 'text', inputs: 'object?' },
      body: p => ({ ref: p.ref, ...(p.inputs ? { inputs: p.inputs } : {}) })
    },
    set_status: {
      method: 'POST',
      path: 'repos/{owner}/{repo}/statuses/{sha}',
      params: {
        owner: 'id',
        repo: 'id',
        sha: 'id',
        state: 'text',
        context: 'text?',
        description: 'text?',
        target_url: 'text?'
      },
      body: p => ({ state: p.state, ...pick(p, ['context', 'description', 'target_url']) })
    }
  },
  microsoft: {
    send_mail: {
      method: 'POST',
      path: 'me/sendMail',
      params: { to: 'list', subject: 'text', body: 'text' },
      body: p => ({
        message: {
          subject: p.subject,
          body: { contentType: 'Text', content: p.body },
          toRecipients: p.to.map(address => ({ emailAddress: { address } }))
        }
      })
    },
    create_event: {
      method: 'POST',
      path: 'me/events',
      params: { subject: 'text', start: 'text', end: 'text', time_zone: 'text?', body: 'text?' },
      body: p => ({
        subject: p.subject,
        start: { dateTime: p.start, timeZone: p.time_zone || 'UTC' },
        end: { dateTime: p.end, timeZone: p.time_zone || 'UTC' },
        ...(p.body ? { body: { contentType: 'Text', content: p.body } } : {})
      })
    },
    append_excel_row: {
      method: 'POST',
      path: 'drives/{drive}/items/{item}/workbook/tables/{table}/rows/add',
      params: { drive: 'id', item: 'id', table: 'id', row: 'row' },
      body: p => ({ values: [p.row] })
    },
    add_list_item: {
      method: 'POST',
      path: 'sites/{site}/lists/{list}/items',
      params: { site: 'id', list: 'id', fields: 'object' },
      body: p => ({ fields: p.fields })
    },
    post_teams_message: {
      method: 'POST',
      path: 'teams/{team}/channels/{channel}/messages',
      params: { team: 'id', channel: 'id', text: 'text' },
      body: p => ({ body: { contentType: 'text', content: p.text } })
    },
    create_todo: {
      method: 'POST',
      path: 'me/todo/lists/{list}/tasks',
      params: { list: 'id', title: 'text' },
      body: p => ({ title: p.title })
    }
  },
  google: {
    send_gmail: {
      method: 'POST',
      path: 'gmail/v1/users/me/messages/send',
      params: { to: 'list', subject: 'text', body: 'text' },
      body: p => ({ raw: gmailRaw(p) })
    },
    create_event: {
      method: 'POST',
      path: 'calendar/v3/calendars/{calendar}/events',
      params: { calendar: 'id', summary: 'text', start: 'text', end: 'text', description: 'text?' },
      body: p => ({
        summary: p.summary,
        start: { dateTime: p.start },
        end: { dateTime: p.end },
        ...(p.description ? { description: p.description } : {})
      })
    },
    append_sheet_row: {
      method: 'POST',
      path: 'sheets/v4/spreadsheets/{spreadsheet}/values/{range}:append',
      query: 'valueInputOption=USER_ENTERED',
      params: { spreadsheet: 'id', range: 'id', row: 'row' },
      body: p => ({ values: [p.row] })
    },
    create_task: {
      method: 'POST',
      path: 'tasks/v1/lists/{list}/tasks',
      params: { list: 'id', title: 'text', notes: 'text?' },
      body: p => ({ title: p.title, ...(p.notes ? { notes: p.notes } : {}) })
    },
    post_chat_message: {
      method: 'POST',
      path: 'chat/v1/spaces/{space}/messages',
      params: { space: 'id', text: 'text' },
      body: p => ({ text: p.text })
    }
  }
};

export const PROVIDER_ACTIONS = Object.freeze({
  github: { audience: 'github.com', proxy: '/api/v1/github/proxy/', ops: OPS.github },
  microsoft: { audience: 'graph.microsoft.com', proxy: '/api/v1/microsoft/proxy/', ops: OPS.microsoft },
  google: { audience: 'googleapis.com', proxy: '/api/v1/google/proxy/', ops: OPS.google }
});
export const PROVIDER_ACTION_TYPES = Object.keys(PROVIDER_ACTIONS);

function pick(p, keys) {
  return Object.fromEntries(keys.filter(k => p[k] !== undefined).map(k => [k, p[k]]));
}

function b64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** An RFC 2822 message for Gmail's send; header fields are refused if they could inject headers. */
function gmailRaw(p) {
  for (const v of [...p.to, p.subject]) assert(!/[\r\n]/.test(v), 'invalid_params', 'Mail headers cannot contain line breaks');
  const subject = /^[\x20-\x7e]*$/.test(p.subject) ? p.subject : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(p.subject)))}?=`;
  return b64url(`To: ${p.to.join(', ')}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${p.body}`);
}

const PARAM_VALIDATORS = Object.freeze({
  id: (value, name) =>
    assert(typeof value === 'string' && value.length >= 1 && value.length <= 512, 'invalid_params', `${name} must be an id (or a template giving one)`),
  text: (value, name) =>
    assert(typeof value === 'string' && value.length <= TEXT_MAX, 'invalid_params', `${name} must be text up to ${TEXT_MAX} characters`),
  list: (value, name) =>
    assert(
      Array.isArray(value) && value.length >= 1 && value.length <= 50 && value.every(v => typeof v === 'string' && v.length <= 512),
      'invalid_params',
      `${name} must list 1–50 strings`
    ),
  row: (value, name) =>
    assert(
      Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 100 &&
        value.every(v => v === null || ['string', 'number', 'boolean'].includes(typeof v)),
      'invalid_params',
      `${name} must be 1–100 cells`
    ),
  object: (value, name) =>
    assert(
      value && typeof value === 'object' && !Array.isArray(value) && new TextEncoder().encode(JSON.stringify(value)).length <= JSON_MAX,
      'invalid_params',
      `${name} must be a JSON object up to 8 KiB`
    )
});

function checkKind(kind, value, name) {
  const base = kind.replace(/\?$/, '');
  const validator = PARAM_VALIDATORS[base] || PARAM_VALIDATORS.object;
  validator(value, name);
}

function normalizeRawProviderRequest(value, timeout) {
  const method = value.method || 'GET';
  assert(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method), 'invalid_method', 'Invalid method');
  assert(
    typeof value.path === 'string' &&
      RAW_PATH.test(value.path.replace(/\{\{[^}]+\}\}/g, 'x').replace(/\?.*$/, '')) &&
      !value.path.includes('..'),
    'invalid_path',
    'path must be a vendor API path, e.g. repos/acme/api/issues'
  );
  assert(
    value.body === undefined ||
      (value.body && typeof value.body === 'object' && new TextEncoder().encode(JSON.stringify(value.body)).length <= JSON_MAX),
    'invalid_body',
    'body must be a JSON value up to 8 KiB'
  );
  assert(!references([value.path, value.body ?? '']).some(r => r.type === 'secret'), 'invalid_params', 'Provider actions cannot send secrets to the vendor');
  return {
    type: value.type,
    operation: 'request',
    method,
    path: value.path.replace(/^\/+/, ''),
    ...(value.body !== undefined ? { body: structuredClone(value.body) } : {}),
    timeout_seconds: timeout
  };
}

/** Normalize a saved provider action; refuses unknown operations, parameters and secrets. */
export function normalizeProviderAction(value) {
  const vendor = PROVIDER_ACTIONS[value.type];
  const timeout = value.timeout_seconds ?? 15;
  assert(Number.isInteger(timeout) && timeout >= 1 && timeout <= 30, 'invalid_timeout', 'Timeout must be 1–30 seconds');
  const params = value.params ?? {};
  assert(params && typeof params === 'object' && !Array.isArray(params), 'invalid_params', 'params must be an object');
  if (value.operation === 'request') return normalizeRawProviderRequest(value, timeout);
  const op = Object.hasOwn(vendor.ops, value.operation) ? vendor.ops[value.operation] : null;
  assert(op, 'invalid_operation', `operation must be one of ${[...Object.keys(vendor.ops), 'request'].join(', ')}`);
  for (const name of Object.keys(params)) {
    assert(Object.hasOwn(op.params, name), 'invalid_params', `Unknown parameter ${name} for ${value.operation}`);
  }
  for (const [name, kind] of Object.entries(op.params)) {
    if (params[name] === undefined || params[name] === null) {
      assert(kind.endsWith('?'), 'invalid_params', `${name} is required`);
      continue;
    }
    checkKind(kind, params[name], name);
  }
  assert(!references(params).some(r => r.type === 'secret'), 'invalid_params', 'Provider actions cannot send secrets to the vendor');
  const cleaned = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null && v !== undefined));
  return { type: value.type, operation: value.operation, params: structuredClone(cleaned), timeout_seconds: timeout };
}

/** Deep-render string leaves (arrays and objects of strings). */
function renderDeep(value, renderText) {
  if (typeof value === 'string') return renderText(value);
  if (Array.isArray(value)) return value.map(v => renderDeep(v, renderText));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderDeep(v, renderText)]));
  return value;
}

/**
 * The proxy request for a normalized action: `{ method, path, body }` with the path relative to
 * `/api/v1/<vendor>/proxy/`. `renderText` renders one template string (services/templates.js).
 */
export function providerRequest(action, renderText) {
  if (action.operation === 'request') {
    const path = renderText(action.path);
    assert(!path.includes('..') && !/[\s\\]/.test(path), 'invalid_path', 'Rendered path is not a vendor API path');
    return { method: action.method, path, body: action.body === undefined ? undefined : renderDeep(action.body, renderText) };
  }
  const op = PROVIDER_ACTIONS[action.type].ops[action.operation];
  const p = renderDeep(action.params, renderText);
  const path = op.path.replace(/\{([a-z_]+)\}/g, (_, name) => {
    assert(typeof p[name] === 'string' && ID.test(p[name]), 'invalid_params', `${name} does not render to a valid id`);
    return encodeURIComponent(p[name]);
  });
  return { method: op.method, path: op.query ? `${path}?${op.query}` : path, body: op.body(p) };
}

/**
 * What a refusal from devicebasedauth.org means for the job owner (VX11's shared states):
 * approve a wider job grant, grant more vendor consent, have an admin consent, or install the app.
 */
export function providerState(code) {
  if (typeof code !== 'string') return null;
  if (code.endsWith('_scope_missing')) return 'needs scope';
  if (code.endsWith('_admin_consent_required')) return 'needs admin consent';
  if (code.endsWith('_not_installed') || code.endsWith('_repo_not_in_installation')) return 'needs installation';
  if (['forbidden', 'wrong_audience', 'insufficient_scope', 'credential_budget_reached'].includes(code)) return 'needs approval';
  return null;
}
