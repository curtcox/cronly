import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { CpuTimes } from '../src/durable-objects/cpu-times.js';
import { reportCpuTimes } from '../src/executor/cpu-time.js';
import { executeJavaScript } from '../src/executor/javascript.js';

const burn = millions => `export default () => { let n=0; for(let i=0;i<${millions}e6;i++) n+=Math.sqrt(i); return n; }`;
const forever = 'export default () => { for(;;) Math.sqrt(Math.random()); }';
const later = 'export default () => { setTimeout(() => { for(;;) Math.sqrt(Math.random()); }, 0); return 1; }';
// Reaching its own entrypoint would let a customer's code report a short run under its own id.
const selfCall =
  'import * as workers from "cloudflare:workers"; export default async () => { ' +
  'const own = workers.exports?.default; if (!own) return "none"; ' +
  'await own.fetch("https://sandbox/run/forged"); return "reached"; }';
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
  ['warm-limit-50', { source: onRequest, cpu_ms: 50, subrequests: 0, input: { loop: 'yes' } }, 1],
  ['after-answer', { source: later, cpu_ms: 50, subrequests: 0 }, 1],
  ['broken', { source: 'export default () => {', cpu_ms: 100, subrequests: 0 }, 1],
  ['self-call', { source: selfCall, cpu_ms: 100, subrequests: 1 }, 1],
  // Enough runs of one loaded Worker, well after the deployment, to notice reports that go missing.
  ...Array.from({ length: 5 }, () => ['steady', { source: 'export default () => 1;', cpu_ms: 100, subrequests: 0 }, 10])
]);

/**
 * Stands in for the account: answers the executor's two CPU operations and keeps every raw trace.
 * Its log names the object instance that served each call, so a time lost to a restart shows.
 */
export class ProbeAccount extends DurableObject {
  cpuTimes = new CpuTimes();
  instance = crypto.randomUUID().slice(0, 8);
  calls = 0;

  async fetch(request) {
    const { op, id, cpu_ms } = await request.json();
    if (op === 'record-cpu') this.cpuTimes.record(id, cpu_ms);
    const reply = op === 'run-cpu' ? { cpu_ms: this.cpuTimes.read(id) } : {};
    const at = Date.now();
    await this.ctx.storage.put(`log:${at}:${this.instance}:${this.calls++}`, { at, instance: this.instance, op, id, cpu_ms, ...reply });
    return Response.json(reply);
  }

  async log() {
    return [...(await this.ctx.storage.list({ prefix: 'log:' })).values()];
  }

  async add(traces) {
    for (const trace of traces) await this.ctx.storage.put(`trace:${crypto.randomUUID()}`, { ...trace, received_at: Date.now() });
  }

  async list() {
    return [...(await this.ctx.storage.list({ prefix: 'trace:' })).values()];
  }
}

/** Reports as production does, and keeps the measurements for the evidence. */
export class ProbeTail extends WorkerEntrypoint {
  async tail(items) {
    const { account } = this.ctx.props;
    await reportCpuTimes(items, this.env, account);
    await this.env.ACCOUNTS.getByName(account).add(
      items.map(item => ({
        id: item.event?.request?.getUnredacted().url.split('/').pop(),
        cpu_ms: item.cpuTime,
        wall_ms: item.wallTime,
        outcome: item.outcome,
        logs: item.logs.length,
        exceptions: item.exceptions.length
      }))
    );
  }
}

async function tracedRun(name, { input = {}, ...action }, env, ctx) {
  const id = crypto.randomUUID();
  const context = { account: { id: 'sandbox-probe' }, job: { name }, run: { id, trigger: 'manual', scheduled_at: new Date().toISOString() } };
  const execution = { action: { type: 'javascript', ...action }, vars: {}, input };
  const started = Date.now();
  let result;
  try {
    result = await executeJavaScript(execution, context, env, { exports: probeExports(ctx) }, { token: 'probe-private-marker' });
  } catch (error) {
    result = { status: `${error.name}: ${error.message}`, ...error.cpu };
  }
  const { status, cpu_ms, cpu_estimated, return_value } = result;
  return { name, id, status, cpu_ms, cpu_estimated, return_value, limit_ms: action.cpu_ms, elapsed_ms: Date.now() - started };
}

/** The probe's entrypoints, under the names the production executor asks for. */
export const probeExports = ctx => ({
  OutboundGateway: options => ctx.exports.ProbeGateway(options),
  CpuTail: options => ctx.exports.ProbeTail(options)
});

/** Run every step through the production executor, then collect the raw traces. */
export async function measureCpu(env, ctx) {
  const runs = [];
  for (const [name, action, count] of CPU_STEPS) {
    runs.push(...(await Promise.all(Array.from({ length: count }, () => tracedRun(name, action, env, ctx)))));
  }
  const account = env.ACCOUNTS.getByName('sandbox-probe');
  const traces = await account.list();
  const result = runs.map(({ id, ...run }) => ({
    ...run,
    traces: traces.filter(trace => trace.id === id).map(({ id: _id, received_at: _at, ...trace }) => trace)
  }));
  // The other cases use their own names as run ids. Keep everything the account saw of them.
  const named = ({ id }) => !runs.some(run => run.id === id);
  const instances = [...new Set((await account.log()).map(({ instance }) => instance))];
  return { result, earlier: { instances, log: (await account.log()).filter(named), traces: traces.filter(named) } };
}
