import { assert } from './errors.js';

export const JOB_DBA_TOKEN = /\{\{\s*dba\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)\s*\}\}/g;
const exact = /^\{\{\s*dba\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)\s*\}\}$/;
// A public DNS name as DBA registers one: lowercase, no port, never localhost or an address.
const AUDIENCE_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Provider actions (DBA B17 VX11) send the job's vendor-audience credential to DBA's proxy.
const PROVIDER_AUDIENCES = { github: 'github.com', microsoft: 'graph.microsoft.com', google: 'googleapis.com' };
/** Whether `name` could be a site registered at devicebasedauth.org. */
export const isAudienceName = name => typeof name === 'string' && AUDIENCE_NAME.test(name);
// A vendor never sees a job's credential (its actions go through DBA's proxy), and a job never calls cronly.
const templateAudience = name => isAudienceName(name) && name !== 'cronly.org' && !Object.values(PROVIDER_AUDIENCES).includes(name);
export const JOB_PROXY_HOST = 'devicebasedauth.org';
export const isProviderAction = action => Object.hasOwn(PROVIDER_AUDIENCES, action?.type);
/** Recognize only a whole Authorization header, never a general-purpose secret substitution. */
export function jobAudience(action = {}) {
  // An `ai` or `agent_session` action always calls devicebasedauth.org's model broker with the job's credential.
  if (action.type === 'ai' || action.type === 'agent_session') return 'devicebasedauth.org';
  if (isProviderAction(action)) return PROVIDER_AUDIENCES[action.type];
  const authorization = Object.entries(action.headers || {}).filter(([name]) => name.toLowerCase() === 'authorization');
  const name = authorization.length === 1 ? exact.exec(authorization[0][1])?.[1] : null;
  return templateAudience(name) ? name : null;
}
/** The host a job's credential is sent to: the audience itself, or DBA's proxy for a vendor audience. */
export function jobHost(action = {}) {
  return isProviderAction(action) ? JOB_PROXY_HOST : jobAudience(action);
}
/** DBA templates cannot enter URLs, bodies, arbitrary headers or caller-supplied DPoP. */
export function validateJobTemplate(action) {
  if (['javascript', 'ai', 'agent_session'].includes(action.type) || isProviderAction(action)) return;
  const audience = jobAudience(action);
  const contains = value => /\{\{\s*dba\./.test(String(value));
  assert(!contains(action.url) && !contains(action.body), 'invalid_job_template', 'Job credentials belong only in a whole Authorization header');
  for (const [name, value] of Object.entries(action.headers || {})) {
    assert(
      !contains(value) || (name.toLowerCase() === 'authorization' && audience),
      'invalid_job_template',
      'Use {{dba.SITE}}, with a site registered at devicebasedauth.org such as {{dba.hashbin.org}}, as the entire Authorization header'
    );
    if (audience) assert(name.toLowerCase() !== 'dpop', 'invalid_job_template', 'Job DPoP proofs are generated for each request');
  }
}
