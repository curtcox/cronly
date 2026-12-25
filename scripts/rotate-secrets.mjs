import { pathToFileURL } from 'node:url';

const INTERRUPTED = 'Rotation request interrupted; check secret metadata before starting again';
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const ATTEMPTS = 3;

function assertOrigin(url) {
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.includes(url.hostname));
  const bare = url.pathname === '/' && !(url.username || url.password || url.search || url.hash);
  if (!secure || !bare) throw new Error('Use an HTTPS origin, or HTTP localhost for local testing');
}

/**
 * A response and its JSON object, or null when the reply was lost. Proxies may return a non-JSON
 * outage page. Never print that page or a transport error, which can contain credentials and
 * request details.
 */
async function send(request, url, options) {
  try {
    const response = await request(url, options);
    const data = await response.json().catch(error => {
      if (response.ok) throw error;
      return {};
    });
    return { response, data: data && typeof data === 'object' && !Array.isArray(data) ? data : {} };
  } catch {
    return null;
  }
}

/** A lost reply, or an outage that says nothing about whether the change was made. */
function interrupted(reply) {
  if (!reply) return true;
  const { response, data } = reply;
  return [500, 502, 503, 504].includes(response.status) && (!data.code || data.code === 'internal_error');
}

function refused({ response, data }) {
  const code = typeof data.code === 'string' && /^[a-z0-9_]{1,64}$/.test(data.code) ? data.code : 'unknown_error';
  return new Error(`Rotation request refused (${response.status}, ${code})`);
}

function rotationClient({ url, token, request, log, pause }) {
  return async function api(path, method = 'GET', id) {
    for (let attempt = 1; ; attempt++) {
      const reply = await send(request, new URL(path, url), {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: `ApiKey ${token}`, ...(id ? { 'Idempotency-Key': id } : {}) }
      });
      const last = attempt === ATTEMPTS;
      // Only a held mutation has a replayable identity. Retrying a billed config
      // read after a lost response would spend again without recovering its bill.
      if (id && !last && interrupted(reply)) {
        log('Rotation request interrupted; retrying the same operation.');
        await pause(1000 * attempt);
        continue;
      }
      if (!reply) throw new Error(INTERRUPTED);
      if (!last && reply.response.status === 429 && reply.data.code === 'rate_limited') {
        log('Account request limit reached; waiting one minute before retrying.');
        await pause(60000);
        continue;
      }
      if (!reply.response.ok) throw refused(reply);
      return reply.data;
    }
  };
}

async function rotateSecrets(api, { apply, log, total }) {
  const config = await api('/api/config');
  total.cost += config.cost_microdollars || 0;
  const pending = [];
  for (const name of Object.keys(config.config.secrets)) {
    const result = await api(`/api/secrets/${encodeURIComponent(name)}/rotate?dry_run=1`, 'POST');
    total.quote += result.quote_microdollars;
    if (result.needs_rotation) pending.push(name);
  }
  log(
    `${pending.length} secrets need rotation; quoted changes: ${total.quote} micro-dollars. Config read: ${total.cost} micro-dollars.`
  );
  let rotated = 0;
  for (const name of apply ? pending : []) {
    const result = await api(`/api/secrets/${encodeURIComponent(name)}/rotate`, 'POST', crypto.randomUUID());
    total.cost += result.cost_microdollars;
    if (result.rotated) rotated++;
  }
  return { pending: pending.length, rotated };
}

/** Broker identities live outside config and survive deletion/unlink for safe cleanup. */
async function rotateJobKeys(api, { apply, log, total }) {
  let cursor = null;
  let pending = 0;
  let rotated = 0;
  do {
    const page = await api(`/api/job-keys${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    total.cost += page.cost_microdollars || 0;
    for (const item of page.items) {
      const path = `/api/jobs/${encodeURIComponent(item.name)}/dba/rotate`;
      const preview = await api(`${path}?dry_run=1`, 'POST');
      total.quote += preview.quote_microdollars;
      if (!preview.needs_rotation) continue;
      pending++;
      if (!apply) continue;
      const result = await api(path, 'POST', crypto.randomUUID());
      total.cost += result.cost_microdollars;
      if (result.rotated) rotated++;
    }
    cursor = page.next_cursor;
  } while (cursor);
  log(`${pending} retained job keys need rotation; ${rotated} rotated.`);
  return { pending, rotated };
}

/** Quote or rotate one account's secrets; the API key and plaintext never enter output. */
export async function rotateAccountSecrets({
  origin,
  token,
  apply = false,
  request = fetch,
  log = console.log,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  const url = new URL(origin);
  assertOrigin(url);
  if (!token) throw new Error('CRONLY_API_KEY is required (read and secrets:write scopes)');
  const api = rotationClient({ url, token, request, log, pause });
  const total = { quote: 0, cost: 0 };
  const secrets = await rotateSecrets(api, { apply, log, total });
  const jobKeys = await rotateJobKeys(api, { apply, log, total });
  if (apply) log(`Rotated ${secrets.rotated} secrets; total charged: ${total.cost} micro-dollars.`);
  else log('Quote only. Run with --apply to re-encrypt; each change reserves funds first.');
  return {
    pending: secrets.pending,
    rotated: secrets.rotated,
    job_pending: jobKeys.pending,
    job_rotated: jobKeys.rotated,
    quote_microdollars: total.quote,
    cost_microdollars: total.cost
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.slice(2).some(arg => arg !== '--apply'))
      throw new Error('Usage: npm run secrets:rotate -- [--apply]');
    await rotateAccountSecrets({
      origin: process.env.CRONLY_ORIGIN || 'https://cronly.org',
      token: process.env.CRONLY_API_KEY,
      apply: process.argv.includes('--apply')
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
