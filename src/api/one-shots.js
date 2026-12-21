import { doRpc } from '../rpc/rpc-client.js';
import { assert, readJson } from '../utils/errors.js';
import { digest } from '../utils/crypto.js';
import { validateName } from '../services/definitions.js';

const ONCE_FIELDS = new Set(['at', 'input', 'definition_hash', 'execution_limit_microdollars']);
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

async function parseOneShotCreate(request, dry_run) {
  const body = await readJson(request, 12000);
  assert(body && typeof body === 'object' && !Array.isArray(body), 'invalid_once', 'Send a JSON object');
  assert(
    Object.keys(body).every(k => ONCE_FIELDS.has(k)),
    'invalid_once',
    'Send at, optional input and the reviewed definition hash and execution limit'
  );
  assert(
    typeof body.at === 'string' && UTC_ISO.test(body.at),
    'invalid_once_time',
    'at must be an explicit UTC ISO timestamp ending in Z'
  );
  const at = Date.parse(body.at);
  const expected = body.at.replace(/Z$/, body.at.includes('.') ? 'Z' : '.000Z');
  assert(Number.isSafeInteger(at) && new Date(at).toISOString() === expected, 'invalid_once_time', 'Invalid UTC date');
  const token = request.headers.get('Idempotency-Key');
  assert(
    dry_run || (typeof token === 'string' && /^[\x21-\x7e]{1,128}$/.test(token)),
    'idempotency_required',
    'Send an Idempotency-Key of at most 128 visible ASCII characters'
  );
  return { body, at, token };
}

/** B5: scoped, billed one-shot creation/cancellation; metadata reads use normal read metering. */
export async function oneShotsApi(route, request, env, auth) {
  const name = validateName(route.params.name);
  const target = `${auth.account}:${name}`;
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  const dba = auth.dba?.verifications || !!auth.dba;
  if (request.method === 'GET') {
    return doRpc(env, 'JOBS', target, route.params.id ? 'once-read' : 'once-list', { id: route.params.id });
  }
  if (request.method === 'DELETE') {
    return doRpc(env, 'JOBS', target, 'once-cancel', { id: route.params.id, key_id: auth.key_id, dry_run, dba });
  }
  const { body, at, token } = await parseOneShotCreate(request, dry_run);
  const id = await digest(`${auth.key_id || 'session'}:${token || 'preview'}`);
  return doRpc(env, 'JOBS', target, 'once-create', {
    id,
    at,
    input: body.input ?? {},
    approved_definition: body.definition_hash,
    execution_limit: body.execution_limit_microdollars,
    key_id: auth.key_id,
    dry_run,
    dba
  });
}
