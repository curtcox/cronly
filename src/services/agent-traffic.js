/**
 * Agent browsers (devicebasedauth.org STATUS B17 VX13; its src/services/agent-traffic.js): an
 * agent browser (ChatGPT agent, Google's agents) may read and use a signed-in session, but the
 * sensitive actions stay with the person on their own device: API keys, devicebasedauth.org
 * links, job credentials and secrets, adopting jobs and deposits. The same rule holds on all
 * four sites.
 *
 * Refusing needs no proof of which agent it is: a request carrying Web Bot Auth headers
 * (Signature-Agent, or a Signature-Input tagged web-bot-auth) or that Cloudflare marks as a
 * verified bot is treated as an agent whether or not its signature verifies, so nothing is
 * fetched to refuse. The name is the one it claims, used only in the message. Unsigned agents
 * look like any browser and are not caught here.
 */
import { assert } from '../utils/errors.js';

/** Agents that sign with Web Bot Auth, by their Signature-Agent origin. */
export const KNOWN_AGENTS = Object.freeze({
  'https://chatgpt.com': 'ChatGPT agent',
  'https://agent.bot.goog': 'Google agent'
});

/** Declared routes ("METHOD path", as in API_ROUTES) refused to agent browsers. */
export const SENSITIVE_ROUTES = Object.freeze(new Set([
  'POST /api/keys', 'DELETE /api/keys/:id',
  'POST /api/dba/link/start', 'POST /api/dba/link/finish', 'DELETE /api/dba/link',
  'POST /api/jobs/:name/adopt', 'POST /api/secrets/:name/rotate',
  'POST /api/payments/checkout', 'DELETE /api/account'
]));

/** Is this declared route refused to agent browsers? The list, secrets, and job credentials. */
export function isSensitiveRoute(route) {
  if (SENSITIVE_ROUTES.has(`${route.method} ${route.path}`)) return true;
  if (route.method === 'GET') return false;
  return route.path.startsWith('/api/secrets/') || /^\/api\/jobs\/:name\/dba(\/|$)/.test(route.path);
}

/** { agent, name } for agent traffic (agent: a known Signature-Agent origin, else null), or null. */
export function agentOf(request) {
  const raw = request.headers.get('signature-agent');
  const tagged = /;\s*tag="web-bot-auth"/.test(request.headers.get('signature-input') || '');
  const category = request.cf?.verifiedBotCategory;
  if (raw === null && !tagged && !category) return null;
  const claimed = /"(https:\/\/[^"]{1,200})"/.exec(raw || '')?.[1];
  const agent = claimed && Object.hasOwn(KNOWN_AGENTS, claimed) ? claimed : null;
  return { agent, name: agent ? KNOWN_AGENTS[agent] : 'an agent browser' };
}

/** Throw 403 agent_not_allowed when an agent browser asks for a sensitive route. */
export function refuseSensitiveToAgents(route, request) {
  if (!isSensitiveRoute(route)) return;
  const agent = agentOf(request);
  assert(!agent, 'agent_not_allowed', `${agent?.agent ? agent.name : 'An agent browser'} cannot do this for you; open cronly.org yourself to finish it`, 403);
}
