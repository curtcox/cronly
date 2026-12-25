import { assert, readText } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { eventAccount } from './providers/clerk.js';

/** Open the account a verified sign-in provider event names. */
export async function clerkWebhook(request, env) {
  let account;
  const payload = await readText(request);
  const bounded = new Request(request.url, { method: 'POST', headers: request.headers, body: payload });
  try {
    account = await eventAccount(bounded, env);
  } catch {
    assert(false, 'invalid_signature', 'Invalid webhook signature', 400);
  }
  if (account) await doRpc(env, 'ACCOUNTS', account, 'init', { account });
  return { received: true };
}
