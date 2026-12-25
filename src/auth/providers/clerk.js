import { verifyToken } from '@clerk/backend';
import { verifyWebhook } from '@clerk/backend/webhooks';

/**
 * Clerk as cronly's hosted browser sign-in. Everything Clerk-specific on the server is here
 * (PRINCIPLES.md §3.3.2); another provider replaces it by implementing the same two functions,
 * and sign-in through devicebasedauth.org needs neither.
 */

/**
 * The account a browser session token belongs to; throws when the token is not a live session.
 * @param {string} token
 * @param {Record<string, any>} env
 * @returns {Promise<string>}
 */
export async function sessionAccount(token, env) {
  const claims = await verifyToken(token, { secretKey: env.CLERK_SECRET_KEY, authorizedParties: [env.APP_ORIGIN] });
  if (!claims.sub || !claims.sid) throw new Error('Not a session token');
  return claims.sub;
}

/**
 * The account a signed provider event created or updated, or null for any other event; throws when
 * the signature or its timestamp is not valid.
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<string | null>}
 */
export async function eventAccount(request, env) {
  const event = await verifyWebhook(request, { signingSecret: env.CLERK_WEBHOOK_SECRET });
  return event.type === 'user.created' || event.type === 'user.updated' ? event.data.id : null;
}
