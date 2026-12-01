import { describe, it, expect } from 'vitest';
import worker, { API_ROUTES } from '../index.js';
import { SENSITIVE_ROUTES, agentOf, isSensitiveRoute } from './agent-traffic.js';

// devicebasedauth.org B17 VX13: agent browsers may not use the sensitive routes.

const chatgpt = { 'Signature-Agent': '"https://chatgpt.com"', 'Signature-Input': 'sig1=("@authority" "signature-agent");created=1;keyid="k";tag="web-bot-auth"', Signature: 'sig1=:AAAA:' };

describe('agent browsers', () => {
  it('are recognised by Web Bot Auth headers or Cloudflare\'s verified-bot mark', () => {
    expect(agentOf(new Request('https://cronly.org', { headers: chatgpt }))).toEqual({ agent: 'https://chatgpt.com', name: 'ChatGPT agent' });
    expect(agentOf(new Request('https://cronly.org', { headers: { 'Signature-Input': 'a=();tag="web-bot-auth"' } }))).toMatchObject({ agent: null });
    const cf = new Request('https://cronly.org'); Object.defineProperty(cf, 'cf', { value: { verifiedBotCategory: 'AI Assistant' } });
    expect(agentOf(cf)).toMatchObject({ name: 'an agent browser' });
    expect(agentOf(new Request('https://cronly.org'))).toBeNull();
  });

  it('every listed route exists, and keys, links, secrets, job credentials and deposits are covered', () => {
    const declared = new Set(API_ROUTES.map(r => `${r.method} ${r.path}`));
    for (const entry of SENSITIVE_ROUTES) expect(declared, entry).toContain(entry);
    const sensitive = API_ROUTES.filter(isSensitiveRoute).map(r => `${r.method} ${r.path}`);
    for (const expected of ['POST /api/keys', 'POST /api/dba/link/start', 'PUT /api/secrets/:name', 'DELETE /api/secrets/:name', 'POST /api/payments/checkout']) expect(sensitive).toContain(expected);
    expect(sensitive).not.toContain('POST /api/jobs/:name/run');
    expect(sensitive).not.toContain('GET /api/secrets/:name');
  });

  it('are refused every sensitive route before any sign-in is checked; others are unaffected', async () => {
    for (const route of API_ROUTES.filter(isSensitiveRoute)) {
      const url = `https://cronly.org${route.path.replaceAll(/:[a-z_]+/g, 'example')}`;
      const response = await worker.fetch(new Request(url, { method: route.method, headers: { 'Content-Type': 'application/json', ...chatgpt }, ...(route.method === 'GET' ? {} : { body: '{}' }) }), { ENVIRONMENT: 'local' });
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect((await response.json()).code).toBe('agent_not_allowed');
    }
    const health = await worker.fetch(new Request('https://cronly.org/health', { headers: chatgpt }), { ENVIRONMENT: 'local' });
    expect(health.status).toBe(200);
  });
});
