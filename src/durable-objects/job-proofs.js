import { assert } from '../utils/errors.js';
import { jobAudience, jobHost, isProviderAction } from '../utils/job-templates.js';
import { getHold, putHold } from './hold-storage.js';
import { openJobIdentity } from '../services/job-identity.js';
import { decryptSecret } from '../services/secrets.js';
import { createProof } from '../vendor/devicebasedauth/credential.js';
import { dbaIssuer } from '../services/dba-issuer.js';
import { keyBudget } from './definitions.js';
import { jobTransportUrl } from '../services/job-transport.js';

const ALLOWED_PROOF_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

function assertActiveBrokerHold(hold, name) {
  const action = hold?.execution?.action;
  const supportedAction = ['http', 'ai', 'agent_session'].includes(action?.type) || isProviderAction(action);
  assert(hold?.claimed && hold.job === name && hold.expires_at > Date.now() && supportedAction, 'invalid_capability', 'Run is not active', 403);
}

function assertBrokerReadyForRun(row, job, hold, env, link) {
  const audience = jobAudience(hold.execution.action);
  assert(
    audience &&
      job?.enabled &&
      row?.phase === 'active' &&
      !row.upstream_revoked &&
      row.meta.exp * 1000 > Date.now() &&
      row.meta.aud.includes(audience) &&
      row.identity.jkt === hold.execution.broker_jkt,
    'job_access_unavailable',
    'Job access expired, changed or needs reapproval',
    409
  );
  assert(
    row.issuer === dbaIssuer(env) && link?.issuer === row.issuer && link.dba_account === row.dba_account,
    'job_link_changed',
    'The job account link changed; reapprove access',
    409
  );
}

function assertValidProofRequest(args, hold) {
  const url = new URL(args.url);
  assert(
    url.origin === `https://${jobHost(hold.execution.action)}` &&
      !url.username &&
      !url.password &&
      ALLOWED_PROOF_METHODS.includes(args.method),
    'invalid_job_destination',
    'Job credentials must stay on their exact approved audience',
    403
  );
  assert(
    args.nonce === undefined || args.nonce === null || (typeof args.nonce === 'string' && args.nonce.length <= 2048),
    'invalid_job_nonce',
    'Invalid job DPoP nonce'
  );
  assert((hold.dba_proof_count || 0) < 6, 'subrequest_limit', 'Job proof limit reached', 429);
  return url;
}

/** A claimed, funded HTTP run may sign at most six exact-audience requests with its frozen key. */
export async function jobRunProof(tx, args, env, { name, row, profile, job }) {
  const hold = await getHold(tx, args.id);
  assertActiveBrokerHold(hold, name);
  const link = await tx.get('dba-link');
  assertBrokerReadyForRun(row, job, hold, env, link);
  const url = assertValidProofRequest(args, hold);
  await keyBudget(tx, hold.key_id);
  const identity = await openJobIdentity(env, profile.id, name, row.identity);
  const { credential } = JSON.parse(await decryptSecret(env, profile.id, `dba:job:${name}:state`, row.sealed));
  const transportUrl = jobTransportUrl(env, url.href);
  const proof = await createProof(
    /** @type {any} */ ({ ...identity, method: args.method, url: transportUrl, credential, nonce: args.nonce })
  );
  await putHold(tx, { ...hold, dba_proof_count: (hold.dba_proof_count || 0) + 1 });
  return { credential, proof, url: transportUrl, cid: row.meta.cid, dba_account: row.dba_account };
}
