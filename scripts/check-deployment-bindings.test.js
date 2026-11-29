import { it, expect, vi } from 'vitest';
import { checkDeploymentBindings } from './check-deployment-bindings.mjs';

const names = ['ACCOUNTS', 'JOBS', 'SAFETY', 'DBA_LINKS', 'DBA_REVOCATIONS', 'DBA_REPLAY'];
const bindings = names.map((name, index) => ({ name, type: 'durable_object_namespace', namespace_id: String(index + 1).repeat(32) }));
const env = { CLOUDFLARE_API_TOKEN: 'private-cloudflare-token', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32), COST_SAFETY_DO_NAMESPACES: bindings.map(binding => binding.namespace_id).join(',') };
const response = values => vi.fn(async () => Response.json({ success: true, result: { bindings: values } }));

it('checks complete namespace coverage on the cronly script without exposing credentials', async () => {
  const fetchImpl = response([...bindings, { type: 'plain_text', name: 'UNRELATED', text: 'private-value' }]);
  expect(await checkDeploymentBindings(env, fetchImpl)).toEqual({ namespaces: 6 });
  const [url, init] = fetchImpl.mock.calls[0];
  expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/cronly/settings`);
  expect(init.redirect).toBe('error');
  expect(init.headers.Authorization).toBe(`Bearer ${env.CLOUDFLARE_API_TOKEN}`);
  expect(await checkDeploymentBindings({ ...env, COST_SAFETY_DO_NAMESPACES: bindings.toReversed().map(binding => binding.namespace_id).join(',') }, fetchImpl)).toEqual({ namespaces: 6 });
});

it('rejects the old three-namespace configuration and unbound extra namespaces', async () => {
  for (const ids of [bindings.slice(0, 3).map(binding => binding.namespace_id), [...bindings.map(binding => binding.namespace_id), 'f'.repeat(32)]]) {
    await expect(checkDeploymentBindings({ ...env, COST_SAFETY_DO_NAMESPACES: ids.join(',') }, response(bindings))).rejects.toThrow('update CRONLY_DO_NAMESPACES before deploying');
  }
});

it('validates configuration before making any remote request', async () => {
  for (const overrides of [
    { CLOUDFLARE_ACCOUNT_ID: '' }, { CLOUDFLARE_API_TOKEN: '' },
    { COST_SAFETY_DO_NAMESPACES: '' }, { COST_SAFETY_DO_NAMESPACES: 'private-invalid-value' },
    { COST_SAFETY_DO_NAMESPACES: `${env.COST_SAFETY_DO_NAMESPACES},${bindings[0].namespace_id}` }
  ]) {
    const fetchImpl = response(bindings);
    await expect(checkDeploymentBindings({ ...env, ...overrides }, fetchImpl)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  }
});

it('rejects missing bindings, foreign scripts and malformed namespace metadata', async () => {
  for (const values of [bindings.slice(1), [...bindings, { type: 'durable_object_namespace', namespace_id: 'invalid' }], bindings.map(binding => ({ ...binding, script_name: 'hashbin' }))]) {
    await expect(checkDeploymentBindings(env, response(values))).rejects.toThrow();
  }
});

it('fails closed on Cloudflare failures without printing a response or credential', async () => {
  for (const fetchImpl of [
    vi.fn().mockRejectedValue(new Error(env.CLOUDFLARE_API_TOKEN)),
    vi.fn(async () => new Response(env.CLOUDFLARE_API_TOKEN, { status: 403 })),
    vi.fn(async () => new Response(env.CLOUDFLARE_API_TOKEN)),
    vi.fn(async () => Response.json({ success: false, errors: [{ message: env.CLOUDFLARE_API_TOKEN }] })),
    vi.fn(async () => Response.json({ success: true, result: {} }))
  ]) {
    const error = await checkDeploymentBindings(env, fetchImpl).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain(env.CLOUDFLARE_API_TOKEN);
  }
});
