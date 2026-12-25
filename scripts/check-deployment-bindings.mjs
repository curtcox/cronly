import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const required = ['ACCOUNTS', 'JOBS', 'SAFETY', 'DBA_LINKS', 'DBA_REVOCATIONS', 'DBA_REPLAY'];
const namespaceId = /^[a-f0-9]{32}$/;

async function readBindings(env, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/cronly/settings`,
      {
        headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
        signal: AbortSignal.timeout(15000),
        redirect: 'error'
      }
    );
  } catch {
    assert(false, 'Unable to read cronly deployment bindings.');
  }
  assert(response.ok, `Unable to read cronly deployment bindings (HTTP ${response.status}).`);
  let data;
  try {
    data = await response.json();
  } catch {
    assert(false, 'Invalid Cloudflare deployment binding response.');
  }
  assert(
    data.success === true && Array.isArray(data.result?.bindings),
    'Cloudflare deployment bindings are unavailable.'
  );
  return data.result.bindings.filter(binding => binding.type === 'durable_object_namespace');
}

/** Refuse a deploy that would drop a cronly namespace from cost reconciliation. */
export async function checkDeploymentBindings(env = process.env, fetchImpl = fetch) {
  assert(
    namespaceId.test(env.CLOUDFLARE_ACCOUNT_ID || '') && env.CLOUDFLARE_API_TOKEN,
    'Cloudflare deployment credentials are required.'
  );
  const configured = (env.COST_SAFETY_DO_NAMESPACES || '').split(',');
  assert(
    configured.every(id => namespaceId.test(id)) && new Set(configured).size === configured.length,
    'COST_SAFETY_DO_NAMESPACES must contain unique namespace IDs.'
  );
  const bindings = await readBindings(env, fetchImpl);
  for (const name of required)
    assert(
      bindings.some(binding => binding.name === name),
      `Missing deployed cronly binding: ${name}.`
    );
  for (const binding of bindings) {
    assert(
      namespaceId.test(binding.namespace_id || '') && (!binding.script_name || binding.script_name === 'cronly'),
      'Cost monitoring requires cronly-owned namespace bindings.'
    );
  }
  const deployed = [...new Set(bindings.map(binding => binding.namespace_id))].sort();
  assert.deepEqual(
    [...configured].sort(),
    deployed,
    'COST_SAFETY_DO_NAMESPACES must match every deployed cronly namespace; update CRONLY_DO_NAMESPACES before deploying.'
  );
  return { namespaces: deployed.length };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await checkDeploymentBindings();
    console.log(`Cost monitoring covers all ${result.namespaces} deployed cronly namespaces.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
