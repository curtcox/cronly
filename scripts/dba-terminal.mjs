#!/usr/bin/env node
import { createServer } from 'node:http';
import { once } from 'node:events';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  link: { type: 'boolean' },
  origin: { type: 'string', default: 'https://cronly.org' },
  wait: { type: 'string', default: '900' }
} });
const origin = new URL(values.origin);
if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && origin.hostname === '127.0.0.1')) {
  throw new Error('Use an HTTPS origin or a local HTTP 127.0.0.1 origin');
}
if (origin.href !== `${origin.origin}/`) throw new Error('Provide the service origin without a path or credentials');
const wait = Number(values.wait);
if (!Number.isInteger(wait) || wait < 1 || wait > (values.link ? 345600 : 900)) {
  throw new Error(values.link ? '--wait must be 1–345600 seconds' : '--wait must be 1–900 seconds');
}
const session = values.link ? process.env.CRONLY_SESSION_TOKEN : null;
if (values.link && !session) throw new Error('Set CRONLY_SESSION_TOKEN to an existing account session');
if (!values.link && process.stdout.isTTY) throw new Error('Capture stdout in your shell or pipe it to a secret store');

const path = values.link ? '/api/dba/link' : '/api/auth/dba';
async function post(operation, body) {
  const response = await fetch(new URL(`${path}/${operation}`, origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${result.code ?? 'request_failed'}: ${result.error ?? 'Try again'}`);
  return result;
}

let expectedState;
let settle;
const callback = new Promise(resolve => { settle = resolve; });
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  const valid = request.method === 'GET' && url.pathname === '/dba/callback' &&
    typeof expectedState === 'string' && state === expectedState && Boolean(code || error);
  response.writeHead(valid ? 200 : 404, {
    'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
  });
  response.end(valid ? 'Return to your terminal to see the result. You can close this tab.\n' : 'No matching authorization.\n');
  if (valid) settle({ state, code, error });
});

let timer;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const start = await post('start', {
    terminal_port: server.address().port, ...(values.link ? { approval_timeout_seconds: wait } : {})
  });
  expectedState = start.terminal_state;
  console.error(`Open this devicebasedauth.org approval URL in a browser on this computer:\n${start.url}`);
  const bound = Math.min(wait * 1000, start.expires_at - Date.now());
  timer = setTimeout(() => settle({ error: 'authorization_expired' }), bound);
  const { code, state, error } = await callback;
  if (error) throw new Error('Authorization was denied or expired. Start again.');
  const result = await post('finish', { code, state, ...(start.ticket ? { ticket: start.ticket } : {}) });
  if (values.link) {
    console.log(JSON.stringify(result));
  } else {
    if (typeof result.token !== 'string' || !result.token.startsWith('crs_')) throw new Error('Sign-in response has no session');
    console.log(result.token);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
}
