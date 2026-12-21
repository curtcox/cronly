import { subethaTriggerSecret, subethaHook } from './subetha-hooks.js';
import { signToken, verifyToken, digest } from '../utils/crypto.js';
import { doRpc } from '../rpc/rpc-client.js';
import { assert, readJson, readText } from '../utils/errors.js';
import { githubTriggerSecret, githubSignatureValid, githubSummary, GITHUB_HOOK_BYTES } from './github-hooks.js';
async function parseTriggerOptions(request) {
  const body = request.method === 'DELETE' ? {} : await readJson(request);
  const rate = body.rate_per_minute ?? 10;
  assert(Number.isInteger(rate) && rate >= 1 && rate <= 60, 'invalid_rate', 'Trigger rate must be 1–60 per minute');
  const validVerify =
    body.verify === undefined ||
    (body.verify &&
      typeof body.verify === 'object' &&
      Object.keys(body.verify).length === 1 &&
      (body.verify.github === true || body.verify.subetha === true));
  assert(validVerify, 'invalid_verify', 'verify may only be { "github": true } or { "subetha": true }');
  const verify = body.verify?.github ? 'github' : body.verify?.subetha ? 'subetha' : undefined;
  return { rate, verify };
}

/** Manage signed job-only credentials; revocation state stays with the job. */
export async function triggers(route, request, env, auth) {
  const name = route.params.name;
  const config = await doRpc(env, 'ACCOUNTS', auth.account, 'config');
  assert(Object.hasOwn(config.jobs, name), 'not_found', 'Job not found', 404);
  if (request.method === 'GET') return doRpc(env, 'JOBS', `${auth.account}:${name}`, 'triggers');
  const idempotency = request.headers.get('Idempotency-Key') || crypto.randomUUID();
  const id = route.params.id || (await digest(`${auth.account}:${name}:${idempotency}`)).slice(0, 32);
  const { rate, verify } = await parseTriggerOptions(request);
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  const revoke = request.method === 'DELETE';
  const result = await doRpc(env, 'JOBS', `${auth.account}:${name}`, 'change-trigger', {
    id,
    rate,
    ...(verify ? { verify } : {}),
    revoke,
    key_id: auth.key_id,
    dry_run
  });
  if (revoke || dry_run) return { ...result, token: undefined, url: undefined };
  const token = await signToken('tk_', { account: auth.account, job: name, id, ...(verify ? { v: verify } : {}) }, env.TOKEN_SIGNING_KEY);
  // The transport secret is shown only with the create receipt, never in trigger listings.
  const secretFn = verify === 'github' ? githubTriggerSecret : verify === 'subetha' ? subethaTriggerSecret : null;
  const secret = secretFn ? await secretFn(env, auth.account, name, id) : undefined;
  return { ...result, token, url: `${env.APP_ORIGIN}/hook/${token}`, ...(secret ? { [`${verify}_secret`]: secret } : {}) };
}
/** Authenticate a stateless route before visiting the job or parsing its input. */
export async function hook(route, request, env) {
  const token = await verifyToken(route.params.token, 'tk_', env.TOKEN_SIGNING_KEY);
  assert(token && typeof token.job === 'string', 'invalid_trigger', 'Invalid trigger token', 401);
  if (token.v === 'github') return githubHook(token, request, env);
  if (token.v === 'subetha') return subethaHook(token, request, env);
  const input = request.method === 'POST' ? await readJson(request, 8192) : {};
  return doRpc(env, 'JOBS', `${token.account}:${token.job}`, 'hook', {
    token_id: token.id,
    id: `${token.account}:${token.job}:webhook:${token.id}:${request.headers.get('Idempotency-Key') || crypto.randomUUID()}`,
    input,
    dry_run: new URL(request.url).searchParams.get('dry_run') === '1'
  });
}
/** A GitHub-verified trigger: signature first, then the delivery id as the idempotency key. */
async function githubHook(token, request, env) {
  assert(request.method === 'POST', 'invalid_trigger', 'GitHub triggers accept POST only', 405);
  const body = await readText(request, GITHUB_HOOK_BYTES);
  const secret = await githubTriggerSecret(env, token.account, token.job, token.id);
  assert(
    await githubSignatureValid(secret, body, request.headers.get('X-Hub-Signature-256')),
    'invalid_signature',
    "X-Hub-Signature-256 does not match this trigger's secret",
    401
  );
  const event = request.headers.get('X-GitHub-Event') || '';
  const delivery = request.headers.get('X-GitHub-Delivery') || '';
  assert(/^[A-Za-z0-9-]{1,80}$/.test(delivery) && /^[a-z_]{1,60}$/.test(event), 'invalid_request', 'X-GitHub-Event and X-GitHub-Delivery are required');
  if (event === 'ping') return { ok: true, ping: true };
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    assert(false, 'invalid_json', "Set the webhook's content type to application/json");
  }
  return doRpc(env, 'JOBS', `${token.account}:${token.job}`, 'hook', {
    token_id: token.id,
    verify: 'github',
    id: `${token.account}:${token.job}:webhook:${token.id}:gh:${delivery}`,
    input: Object.fromEntries(
      Object.entries(githubSummary(event, delivery, payload)).map(([k, v]) => [`github_${k}`, v])
    ),
    dry_run: new URL(request.url).searchParams.get('dry_run') === '1'
  });
}
