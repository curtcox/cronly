import { assert } from './errors.js';

export const JOB_DBA_TOKEN = /\{\{\s*dba\.(hashbin\.org|subetha\.us|devicebasedauth\.org)\s*\}\}/g;
const exact = /^\{\{\s*dba\.(hashbin\.org|subetha\.us|devicebasedauth\.org)\s*\}\}$/;
/** Recognize only a whole Authorization header, never a general-purpose secret substitution. */
export function jobAudience(action = {}) {
  // An `ai` or `agent_session` action always calls devicebasedauth.org's model broker with the job's credential.
  if (action.type === 'ai' || action.type === 'agent_session') return 'devicebasedauth.org';
  const authorization = Object.entries(action.headers || {}).filter(([name]) => name.toLowerCase() === 'authorization');
  return authorization.length === 1 ? exact.exec(authorization[0][1])?.[1] || null : null;
}
/** DBA templates cannot enter URLs, bodies, arbitrary headers or caller-supplied DPoP. */
export function validateJobTemplate(action) {
  if (['javascript', 'ai', 'agent_session'].includes(action.type)) return;
  const audience = jobAudience(action);
  const contains = value => /\{\{\s*dba\./.test(String(value));
  assert(!contains(action.url) && !contains(action.body), 'invalid_job_template', 'Job credentials belong only in a whole Authorization header');
  for (const [name, value] of Object.entries(action.headers || {})) {
    assert(!contains(value) || (name.toLowerCase() === 'authorization' && audience), 'invalid_job_template', 'Use {{dba.hashbin.org}}, {{dba.subetha.us}} or {{dba.devicebasedauth.org}} as the entire Authorization header');
    if (audience) assert(name.toLowerCase() !== 'dpop', 'invalid_job_template', 'Job DPoP proofs are generated for each request');
  }
}
