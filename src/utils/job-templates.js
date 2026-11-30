import { assert } from './errors.js';

export const JOB_DBA_TOKEN = /\{\{\s*dba\.(hashbin\.org|subetha\.us)\s*\}\}/g;
const exact = /^\{\{\s*dba\.(hashbin\.org|subetha\.us)\s*\}\}$/;
/** Recognize only a whole Authorization header, never a general-purpose secret substitution. */
export function jobAudience(action = {}) {
  const authorization = Object.entries(action.headers || {}).filter(([name]) => name.toLowerCase() === 'authorization');
  return authorization.length === 1 ? exact.exec(authorization[0][1])?.[1] || null : null;
}
/** DBA templates cannot enter URLs, bodies, arbitrary headers or caller-supplied DPoP. */
export function validateJobTemplate(action) {
  if (action.type === 'javascript') return;
  const audience = jobAudience(action);
  const contains = value => /\{\{\s*dba\./.test(String(value));
  assert(!contains(action.url) && !contains(action.body), 'invalid_job_template', 'Job credentials belong only in a whole Authorization header');
  for (const [name, value] of Object.entries(action.headers || {})) {
    assert(!contains(value) || (name.toLowerCase() === 'authorization' && audience), 'invalid_job_template', 'Use {{dba.hashbin.org}} or {{dba.subetha.us}} as the entire Authorization header');
    if (audience) assert(name.toLowerCase() !== 'dpop', 'invalid_job_template', 'Job DPoP proofs are generated for each request');
  }
}
