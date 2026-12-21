import { base64url } from '../utils/crypto.js';
import { assert, readText } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
const encoder = new TextEncoder();
async function mac(secret, text) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

/** Independent per-trigger secret, entered in the owner's Subetha webhook endpoint. */
export async function subethaTriggerSecret(env, account, job, id) {
  return `ses_cronly_${base64url(await mac(env.TOKEN_SIGNING_KEY, `subetha-trigger\n${account}\n${job}\n${id}`))}`;
}

/** Verify the exact Subetha transport body and a five-minute timestamp, without trusting headers as data. */
export async function subethaSignatureValid(secret, body, header, now = Math.floor(Date.now() / 1000)) {
  if (typeof header !== 'string' || header.length > 100) return false;
  const match = /^t=([0-9]{1,16}),v1=([a-f0-9]{64})$/.exec(header);
  if (!match || match[0].length !== header.length) return false;
  const time = Number(match[1]);
  if (!Number.isSafeInteger(time) || Math.abs(now - time) > 300) return false;
  const expected = [...await mac(secret, `${match[1]}.${body}`)].map(b => b.toString(16).padStart(2, '0')).join('');
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ match[2].charCodeAt(i);
  return diff === 0;
}

/** A signed transport authenticates delivery, not the producer's embedded site-event claims. */
export async function subethaHook(token, request, env) {
  assert(request.method === 'POST', 'invalid_trigger', 'Subetha triggers accept POST only', 405);
  const body = await readText(request, 8192);
  const secret = await subethaTriggerSecret(env, token.account, token.job, token.id);
  assert(
    await subethaSignatureValid(secret, body, request.headers.get('X-Subetha-Signature')),
    'invalid_signature',
    'X-Subetha-Signature does not match this trigger or is stale',
    401
  );
  let message;
  try {
    message = JSON.parse(body);
  } catch {
    assert(false, 'invalid_json', 'Subetha delivery must be JSON');
  }
  // The body id is HMAC-covered. An arbitrary header/idempotency key cannot replay it as a new run.
  assert(
    message &&
      !Array.isArray(message) &&
      typeof message.id === 'string' &&
      message.id.length >= 1 &&
      message.id.length <= 128 &&
      !/[^A-Za-z0-9_.:-]/.test(message.id),
    'invalid_request',
    'A bounded message id is required'
  );
  return doRpc(env, 'JOBS', `${token.account}:${token.job}`, 'hook', {
    token_id: token.id,
    verify: 'subetha',
    id: `${token.account}:${token.job}:webhook:${token.id}:se:${message.id}`,
    input: { subetha_message_id: message.id, subetha_message: body },
    dry_run: new URL(request.url).searchParams.get('dry_run') === '1'
  });
}
