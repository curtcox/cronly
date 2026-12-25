import { expect, it } from 'vitest';
import worker from '../index.js';
import { API_ROUTES } from './routes.js';
import { DBA_CATALOG } from './audience-setup.js';
import { USER_SCOPES } from '../utils/scopes.js';

const PATH = '/.well-known/dba-audience.json';
const env = { ENVIRONMENT: 'production', APP_ORIGIN: 'https://cronly.org', DBA_AUDIENCE_ACCOUNTS: 'acct_a, acct_b' };
const read = (origin, vars = {}) => worker.fetch(new Request(origin + PATH), { ...env, ...vars }, { waitUntil() {} });

it('publishes the audience devicebasedauth.org registers cronly.org from', async () => {
  const response = await read('https://cronly.org');
  expect(response.status).toBe(200);
  const file = await response.json();
  expect(file).toMatchObject({ format: 'dba-audience/1', hostname: 'cronly.org', accounts: ['acct_a', 'acct_b'], audience: { namespace: 'cronly', revocation_webhook: 'https://cronly.org/api/dba/events' } });
  expect(file.audience.redirect_uris).toContain('https://cronly.org/auth/dba/callback');
  expect(file.audience.catalog).toContainEqual({ action: 'cronly:session', description: 'Sign in to cronly.org.' });
  expect(file.audience.catalog).toContainEqual({
    action: 'cronly:account',
    description: 'Manage account-level settings (API keys, export, adoption, linking, closure); requires online approval.'
  });
  expect((await (await read('https://cronly.org', { DBA_AUDIENCE_ACCOUNTS: undefined })).json()).accounts).toEqual([]);
});

it('offers only the host whose credentials it accepts', async () => {
  expect((await read('https://staging.cronly.org')).status).toBe(404);
  expect((await read('https://staging.cronly.org', { APP_ORIGIN: 'https://staging.cronly.org' })).status).toBe(404);
  expect((await (await read('http://localhost:8787', { ENVIRONMENT: 'local', APP_ORIGIN: 'http://localhost:8787' })).json()).hostname).toBe('localhost:8787');
});

it('names only actions this site knows', () => {
  const known = USER_SCOPES;
  expect(
    Object.keys(DBA_CATALOG).filter(action => action !== 'session' && action !== 'account' && !known.includes(action))
  ).toEqual([]);
});

it('gives an instance on another domain its own audience and addresses', async () => {
  const own = { APP_ORIGIN: 'https://jobs.example', DBA_AUDIENCE: 'jobs.example' };
  const file = await (await read('https://jobs.example', own)).json();
  expect(file).toMatchObject({ hostname: 'jobs.example', audience: { namespace: 'cronly', redirect_uris: ['https://jobs.example/auth/dba/callback'] } });
  const get = async path => (await worker.fetch(new Request(`https://jobs.example${path}`), { ...env, ...own }, { waitUntil() {} })).json();
  expect((await get('/api/public/config')).dba_audience).toBe('jobs.example');
  expect((await get('/openapi.json')).servers).toEqual([{ url: 'https://jobs.example' }]);
  const discovery = API_ROUTES.find(route => route.handler === 'site-discovery')?.path;
  expect(JSON.stringify(await get(discovery))).not.toContain('cronly.org');
});
