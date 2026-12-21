import { digest } from '../utils/crypto.js';
import { createRedactor } from './redaction.js';

// Supply the same scrubber as a native ES module without a second implementation
// or exposing the executor's encryption/keyring imports to customer isolates.
export const REDACTION_MODULE = `export ${createRedactor.toString()}`;

// User code is imported only after the log sink is locked. This wrapper never receives
// platform secrets; its env contains just the narrowly scoped outbound capability.
export const SANDBOX_WRAPPER =
  `
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRedactor } from './redaction.js';
const logs = new AsyncLocalStorage();
const stringify = JSON.stringify.bind(JSON);
const parse = JSON.parse.bind(JSON);
const capture = (...args) => { const store = logs.getStore(); ` +
  `if (store && store.text.length < 6000) store.text += store.redact(args.map(x => typeof x === 'string' ? x : stringify(x)).join(' '))` +
  `.slice(0, 6000 - store.text.length) + '\\n'; };
Object.defineProperty(globalThis, 'console', { value: Object.freeze(Object.fromEntries(` +
  `['log','info','warn','error','debug','trace','dir','table','assert','time','timeEnd','count']` +
  `.map(name => [name, capture]))), writable: false, configurable: false });
export default { async fetch(request, env) { return logs.run({ text: '' }, async () => {
  const input = parse(await request.text());
  logs.getStore().redact = createRedactor(input.context.secrets);
  const gateway = env.GATEWAY;
  const capability = input.capability;
  const context = { ...input.context, fetch: async (url, options) => {
    const req = new Request(url, options); const headers = new Headers(req.headers);
    headers.set('x-cronly-capability', capability);
    return gateway.fetch(new Request(req, { headers, redirect: 'manual' }));
  } };
  try {
    const { default: run } = await import('./user.js');
    if (typeof run !== 'function') throw new Error('Default export must be a function');
    const result = await run(context);
    return new Response(stringify({ status: 'success', ` +
  `value_text: logs.getStore().redact(stringify(result ?? null)).slice(0, 6000), console: logs.getStore().text }), ` +
  `{ headers: { 'content-type': 'application/json' } });
  } catch { return new Response(stringify({ status: 'failure', error: 'JavaScript action failed', console: logs.getStore().text })); }
}); } };
`;
/** Include trusted log-capture code in the billed content-addressed version. */
export function javascriptVersion(action) {
  return digest(JSON.stringify([SANDBOX_WRAPPER, REDACTION_MODULE, action]));
}
