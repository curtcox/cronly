/**
 * `POST /api/dba/leaked-keys` (PUBLIC): devicebasedauth.org forwards the cronly keys GitHub's secret
 * scanning found in public (DBA STATUS B12 GH8; DBA spec/leaked-keys.md). The body is a
 * `leaked-keys+jwt` signed with DBA's issuer key for audience cronly.org. A `crk_` API key whose
 * stored digest matches, or a `tk_` trigger token naming a trigger of its job, is revoked (free)
 * and labelled `true_positive`; anything else `false_positive`. Tokens are never logged or stored.
 */
import { dbaAudience, dbaVerifier } from '../services/dba-issuer.js';
import { verifyToken, digest } from '../utils/crypto.js';
import { ApiError } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { verifyLeakedKeys, LEAKED_KEYS_MAX_LENGTH } from '../vendor/devicebasedauth/leaked-keys.js';

async function judge(env, entry) {
  try {
    if (entry.token.startsWith('crk_')) {
      const key = await verifyToken(entry.token, 'crk_', env.TOKEN_SIGNING_KEY);
      if (!key || typeof key.account !== 'string' || typeof key.id !== 'string') return 'false_positive';
      return (await doRpc(env, 'ACCOUNTS', key.account, 'leaked-key', { id: key.id, hash: await digest(entry.token), url: entry.url })).label;
    }
    if (entry.token.startsWith('tk_')) {
      const token = await verifyToken(entry.token, 'tk_', env.TOKEN_SIGNING_KEY);
      if (!token || typeof token.account !== 'string' || typeof token.job !== 'string' || typeof token.id !== 'string') return 'false_positive';
      return (await doRpc(env, 'JOBS', `${token.account}:${token.job}`, 'leaked-trigger', { id: token.id })).label;
    }
    return 'false_positive';
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return 'false_positive';
    throw error;
  }
}

/** → { results: [{ label }] }, one per key in order. */
export async function dbaLeakedKeys(request, env) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LEAKED_KEYS_MAX_LENGTH) throw new ApiError(413, 'too_large', 'Notice too large');
  const jws = (await request.text()).trim();
  const verifier = dbaVerifier(env);
  const check = async force =>
    (
      await verifyLeakedKeys(
        jws,
        /** @type {any} */ ({ jwks: await verifier.jwks(force), issuer: verifier.issuer, audience: dbaAudience(env) })
      )
    ).payload;
  let notice;
  try {
    try {
      notice = await check(false);
    } catch (e) {
      if (e?.code !== 'unknown_kid') throw e;
      notice = await check(true);
    }
  } catch (e) {
    if (e?.code === 'jwks_unavailable') throw new ApiError(503, 'dba_unavailable', 'devicebasedauth.org keys are unavailable');
    throw new ApiError(401, 'invalid_notice', e?.message || 'Invalid leaked-key notice', { dba_code: e?.code });
  }
  const results = [];
  for (const entry of notice.keys) results.push({ label: await judge(env, entry) });
  return Response.json({ results }, { headers: { 'Cache-Control': 'no-store' } });
}
