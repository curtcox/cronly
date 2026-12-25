import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { executeJavaScript } from '../src/executor/javascript.js';

const burn = millions => `export default () => { let n=0; for(let i=0;i<${millions}e6;i++) n+=Math.sqrt(i); return n; }`;
const forever = 'export default () => { for(;;) Math.sqrt(Math.random()); }';
const onRequest = 'export default ctx => { while(ctx.input.loop) Math.sqrt(Math.random()); }';
/** Each step's runs start together; a source already used runs again in the same loaded Worker. */
export const CPU_STEPS = Object.freeze([
  ['idle', { source: 'export default () => 1;', cpu_ms: 100, subrequests: 0 }, 1],
  ['idle-again', { source: 'export default () => 1;', cpu_ms: 100, subrequests: 0 }, 5],
  ['waiting', { source: 'export default () => new Promise(resolve => setTimeout(resolve, 500));', cpu_ms: 100, subrequests: 0 }, 1],
  ['logging', { source: 'export default ctx => { console.log(ctx.secrets.token); }', cpu_ms: 100, subrequests: 0 }, 1],
  ['fetching', { source: 'export default async ctx => (await ctx.fetch("https://fixture.example/")).status;', cpu_ms: 100, subrequests: 1 }, 1],
  ['busy-20', { source: burn(20), cpu_ms: 1000, subrequests: 0 }, 1],
  ['busy-60', { source: burn(60), cpu_ms: 1000, subrequests: 0 }, 1],
  ['busy-60-again', { source: burn(60), cpu_ms: 1000, subrequests: 0 }, 2],
  ['busy-60-together', { source: burn(60), cpu_ms: 1000, subrequests: 0 }, 4],
  ['limit-50', { source: forever, cpu_ms: 50, subrequests: 0 }, 1],
  ['limit-200', { source: forever, cpu_ms: 200, subrequests: 0 }, 1],
  ['limit-1000', { source: forever, cpu_ms: 1000, subrequests: 0 }, 1],
  // Finishes by itself after several times its limit.
  ['over-100', { source: burn(200), cpu_ms: 100, subrequests: 0 }, 1],
  ['over-100-again', { source: burn(200), cpu_ms: 100, subrequests: 0 }, 1],
  // The same loaded Worker, first idle and then never finishing.
  ['warm', { source: onRequest, cpu_ms: 50, subrequests: 0 }, 1],
  ['warm-limit-50', { source: onRequest, cpu_ms: 50, subrequests: 0, input: { loop: 'yes' } }, 1]
]);

/** Holds the traces: the tail runs apart from the request that started the run. */
export class ProbeTraces extends DurableObject {
  async add(traces) {
    for (const trace of traces) await this.ctx.storage.put(`trace:${crypto.randomUUID()}`, { ...trace, received_at: Date.now() });
  }

  async list() {
    return [...(await this.ctx.storage.list({ prefix: 'trace:' })).values()];
  }
}

/** Keep measurements only. Counting the log lines shows whether a customer's output would reach a tail. */
export class ProbeTail extends WorkerEntrypoint {
  async tail(items) {
    await this.env.TRACES.getByName('cpu').add(
      items.map(item => ({
        url: item.event?.request?.url,
        id: item.event?.request?.getUnredacted().url.split('/').pop(),
        cpu_ms: item.cpuTime,
        wall_ms: item.wallTime,
        outcome: item.outcome,
        logs: item.logs.length,
        exceptions: item.exceptions.length,
        batch: items.length
      }))
    );
  }
}

/** The production executor's loader, with a tail attached and the run's id in the internal URL. */
function tracedLoader(loader, ctx, id) {
  return {
    get: (name, code) => {
      const worker = loader.get(`cpu:${name}`, async () => ({ ...(await code()), tails: [ctx.exports.ProbeTail({})] }));
      return {
        getEntrypoint: (...args) => ({
          fetch: request => worker.getEntrypoint(...args).fetch(new Request(`https://sandbox/run/${id}`, request))
        })
      };
    }
  };
}

async function tracedRun(name, { input = {}, ...action }, env, ctx) {
  const id = crypto.randomUUID();
  const context = { account: { id: 'sandbox-probe' }, job: { name }, run: { id, trigger: 'manual', scheduled_at: new Date().toISOString() } };
  const execution = { action: { type: 'javascript', ...action }, vars: {}, input };
  const exports = { OutboundGateway: options => ctx.exports.ProbeGateway(options) };
  const started = Date.now();
  let status;
  try {
    const traced = { ...env, LOADER: tracedLoader(env.LOADER, ctx, id) };
    ({ status } = await executeJavaScript(execution, context, traced, { exports }, { token: 'probe-private-marker' }));
  } catch (error) {
    status = error.message;
  }
  return { name, id, status, limit_ms: action.cpu_ms, elapsed_ms: Date.now() - started, finished_at: Date.now() };
}

/** Run every step, then wait up to 20 seconds for the traces, which arrive after the responses. */
export async function measureCpu(env, ctx) {
  const runs = [];
  for (const [name, action, count] of CPU_STEPS) {
    runs.push(...(await Promise.all(Array.from({ length: count }, () => tracedRun(name, action, env, ctx)))));
  }
  const store = env.TRACES.getByName('cpu');
  let traces = await store.list();
  for (let wait = 0; wait < 40 && traces.length < runs.length; wait++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    traces = await store.list();
  }
  return runs.map(({ id, finished_at, ...run }) => ({
    ...run,
    traces: traces
      .filter(trace => trace.id === id)
      .map(({ id: _id, received_at, url, ...trace }) => ({ ...trace, delay_ms: received_at - finished_at, url_redacted: !url?.endsWith(id) }))
  }));
}
