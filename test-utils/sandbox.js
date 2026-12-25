import { reportCpuTimes } from '../src/executor/cpu-time.js';

const nextTurn = setImmediate;

/**
 * Stand in for Cloudflare's Worker Loader: `respond` plays the customer's code, and each run's trace
 * goes to the tail it was loaded with. A `cpuTime` of null loses the trace.
 * @param {Record<string, any>} env
 * @param {(request: Request) => Promise<Response>} respond
 * @param {{ cpuTime?: number | null }} [options]
 * @returns {any} the executor's context
 */
export function installSandbox(env, respond, { cpuTime = 0 } = {}) {
  env.LOADER = {
    get: (_name, code) => ({
      getEntrypoint: () => ({
        async fetch(request) {
          const [tail] = (await code()).tails;
          try {
            return await respond(request);
          } finally {
            const event = { request: { getUnredacted: () => ({ url: request.url }) } };
            if (cpuTime !== null) await tail.tail([{ cpuTime, event }]);
          }
        }
      })
    })
  };
  return {
    exports: {
      OutboundGateway: () => ({}),
      CpuTail: ({ props }) => ({ tail: items => reportCpuTimes(items, env, props.account) })
    }
  };
}

/** Finish work that waits on fake timers, moving the clock only when nothing else is left to run. */
export async function withFakeTimers(vi, work) {
  let pending = true;
  const done = work.finally(() => {
    pending = false;
  });
  done.catch(() => {});
  while (pending) {
    await new Promise(resolve => nextTurn(resolve));
    if (pending && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  }
  return done;
}
