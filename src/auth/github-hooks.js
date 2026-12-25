/**
 * GitHub-verified triggers (devicebasedauth.org STATUS B12 GH4 §8.2, B17 VX4): a trigger created
 * with `verify: { github: true }` accepts GitHub repository webhooks only when
 * `X-Hub-Signature-256` matches its secret, de-duplicates on `X-GitHub-Delivery`, takes bodies up
 * to 1 MiB (other hooks stay at 8 KiB) and gives the job a trimmed summary as flat `input.github_*` fields
 * (`{{input.github_repository}}`; templates are one level deep), never the whole payload.
 *
 * The secret is derived from the trigger's identity with the token signing key, like the trigger
 * token itself: nothing new is stored, no customer secret leaves the executor, and revoking the
 * trigger stops it. It is shown when the trigger is created (and again on the same create replay).
 */
import { base64url } from '../utils/crypto.js';

export const GITHUB_HOOK_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(data)));
}
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

/** The webhook secret to enter in the repository's webhook settings. */
export async function githubTriggerSecret(env, account, job, id) {
  return `ghs_cronly_${base64url(await hmac(env.TOKEN_SIGNING_KEY, `github-trigger\n${account}\n${job}\n${id}`))}`;
}

/** Constant-time check of `X-Hub-Signature-256: sha256=<hex>` over the exact body. */
export async function githubSignatureValid(secret, body, header) {
  const expected = `sha256=${hex(await hmac(secret, body))}`;
  if (typeof header !== 'string' || header.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : typeof v === 'number' ? String(v) : undefined);

/** The pull request, issue, release or run an event is about. */
function itemFields(item) {
  return [
    ['number', item.number],
    ['id', item.id],
    ['title', item.title ?? item.name, 200],
    ['state', item.state ?? item.status, 40],
    ['conclusion', item.conclusion, 40],
    ['html_url', item.html_url, 300],
    ['head_sha', item.head?.sha ?? item.head_sha, 40]
  ];
}

/**
 * The summary a job sees (as `input.github_<field>`): ids first (names are display only), a few fields per event, and
 * nothing user-written beyond titles.
 */
export function githubSummary(event, delivery, payload) {
  const about = payload ?? {};
  const { repository: repo, sender } = about;
  const out = { event: str(event, 60), delivery: str(delivery, 80) };
  const item = about.pull_request ?? about.issue ?? about.release ?? about.workflow_run ?? about.check_run;
  const fields = [
    ['action', about.action, 60],
    ['repository_id', repo?.id],
    ['repository', repo?.full_name],
    ['repository_owner_id', repo?.owner?.id],
    ['sender_id', sender?.id],
    ['sender', sender?.login, 100],
    ['ref', about.ref],
    ['before', about.before, 40],
    ['after', about.after, 40],
    ...(item ? itemFields(item) : [])
  ];
  for (const [name, value, max] of fields) {
    const text = str(value, max);
    if (text !== undefined) out[name] = text;
  }
  return out;
}
