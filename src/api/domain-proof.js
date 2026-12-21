import { domainProofError as error } from '../services/domain-proof-response.js';

const FORMAT = 'dba-domain-proof/1';
const KEY_HEADER = 'X-DBA-Domain-Proof-Key';
const DOCUMENT_PATH = '/.well-known/devicebasedauth.json';
const MAX_SECONDS = 900;

async function matchesKey(request, key) {
  const supplied = request.headers.get(KEY_HEADER);
  // Compare fixed-length digests so neither the key's bytes nor its length leak through timing.
  if (!supplied) return false;
  const encoder = new TextEncoder();
  const digest = async value => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  const [actual, expected] = await Promise.all([digest(supplied), digest(key)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= actual[i] ^ expected[i];
  return difference === 0;
}

async function readDocument(request, hostname) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      const { value } = chunk;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const { format, hostname: name, account, challenge, expires_at } = JSON.parse(text + decoder.decode());
    const now = Math.floor(Date.now() / 1000);
    if (format !== FORMAT || name !== hostname || typeof account !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(account) ||
        typeof challenge !== 'string' || !/^dbadp_[A-Za-z0-9_-]{1,1900}\.[A-Za-z0-9_-]{43}$/.test(challenge) ||
        !Number.isSafeInteger(expires_at) || expires_at <= now || expires_at > now + MAX_SECONDS) return null;
    return { format, hostname: name, account, challenge, expires_at };
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  }
}

/** Publish DBA proof JSON on the configured origin using a dedicated operator credential. */
export async function domainProof(request, env, origin) {
  const url = new URL(request.url);
  const publicRead = url.pathname === DOCUMENT_PATH;
  const key = env.DBA_DOMAIN_PROOF_KEY;
  if (url.origin !== origin || !key || !/^[A-Za-z0-9_-]{32,128}$/.test(key)) {
    return error('not_found', 'Domain proof publication is unavailable on this origin', 404);
  }
  if (!publicRead && !await matchesKey(request, key)) {
    return error('unauthorized', 'Domain proof publishing key required', 401);
  }
  const id = env.DOMAIN_PROOFS.idFromName(origin);
  const store = env.DOMAIN_PROOFS.get(id);
  const operation = new URL('https://proof.internal/');
  if (request.method === 'PUT') {
    const body = await readDocument(request, url.host);
    if (!body) return error('invalid_domain_proof', 'Expected an unexpired DBA proof for this hostname', 400);
    return store.fetch(operation, { method: 'PUT', body: JSON.stringify(body) });
  }
  if (request.method === 'DELETE') {
    const match = request.headers.get('If-Match');
    if (!match || !/^"dbadp_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}"$/.test(match) || match.length > 2048) {
      return error('proof_precondition_required', 'Send the proof ETag in If-Match', 428);
    }
    return store.fetch(operation, { method: 'DELETE', headers: { 'If-Match': match } });
  }
  return store.fetch(operation);
}
