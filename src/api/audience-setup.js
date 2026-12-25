import { dbaAudience } from '../services/dba-issuer.js';

/**
 * The actions a devicebasedauth.org credential can be granted here, as DBA's approval pages show them.
 * DBA's own copy (src/services/first-party.js there) must match; its production check compares them.
 */
export const DBA_CATALOG = {
  'session': 'Sign in to cronly.org.',
  'account': 'Manage account-level settings (API keys, export, adoption, linking, closure); requires online approval.',
  'account:read': 'Read balance, holds, spending and caps without jobs or runs.',
  'read': 'Read jobs, runs, costs and configuration.',
  'run': 'Run jobs and test actions, paid from your cronly balance.',
  'change': 'Change actions, variables, jobs, triggers and keys.',
  'prose': 'Translate prose to and from cron, paid from your cronly balance.',
  'secrets:write': 'Set and rotate secrets.'
};

/**
 * GET /.well-known/dba-audience.json: this site's audience, so its owner registers or updates it at
 * devicebasedauth.org by entering the domain (DBA spec/audience-setup.md). DBA_AUDIENCE_ACCOUNTS
 * (comma-separated DBA account ids, not a secret) names who may register it. Credentials are only
 * accepted for DBA_AUDIENCE, so no other public host, such as staging or www, offers itself.
 */
export function audienceSetup(request, env, origin) {
  const url = new URL(request.url);
  if (url.origin !== origin || (env.ENVIRONMENT !== 'local' && url.hostname !== dbaAudience(env))) {
    return Response.json({ code: 'not_found', error: 'No devicebasedauth.org audience on this origin' }, { status: 404 });
  }
  const at = (path) => new URL(path, url.origin).href;
  return Response.json({
    format: 'dba-audience/1',
    hostname: url.host,
    accounts: (env.DBA_AUDIENCE_ACCOUNTS ?? '').split(',').map(id => id.trim()).filter(Boolean),
    link_url: at('/app.html#account'),
    audience: {
      namespace: 'cronly',
      description: 'cronly: named HTTP and JavaScript actions on a schedule, paid per run.',
      catalog: Object.entries(DBA_CATALOG).map(([action, description]) => ({ action: `cronly:${action}`, description })),
      redirect_uris: [at('/auth/dba/callback')],
      revocation_webhook: at('/api/dba/events')
    }
  }, { headers: { 'Cache-Control': 'no-store' } });
}
