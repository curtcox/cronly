import { doRpc } from '../rpc/rpc-client.js';

// Traces arrived within half a second of a run finishing. Work left running after the answer can
// delay one by the 2 seconds Cloudflare allows past the limit, so wait 5 seconds in all.
const WAITS_MS = [300, 700, 1500, 2500];

/** The internal address of a run, which is how its trace names it. */
export const runUrl = id => `https://sandbox/run/${encodeURIComponent(id)}`;

/** Tail side: give the account the CPU time of each finished run. */
export async function reportCpuTimes(items, env, account) {
  for (const item of items) {
    // Cloudflare hides ids in trace addresses unless asked.
    const url = item.event?.request?.getUnredacted().url;
    if (!url || !Number.isFinite(item.cpuTime)) continue;
    const id = decodeURIComponent(new URL(url).pathname.slice('/run/'.length));
    await doRpc(env, 'ACCOUNTS', account, 'record-cpu', { id, cpu_ms: Math.ceil(item.cpuTime) });
  }
}

/**
 * Executor side: wait for the CPU time of a run that just ended. Undefined when it never came,
 * and the run then costs the whole amount held.
 */
export async function measuredCpuTime(env, account, id) {
  for (const wait of WAITS_MS) {
    await new Promise(resolve => setTimeout(resolve, wait));
    try {
      const { cpu_ms } = await doRpc(env, 'ACCOUNTS', account, 'run-cpu', { id });
      if (cpu_ms !== undefined) return cpu_ms;
    } catch {
      // The run already happened, so a failed lookup must not hide its result.
    }
  }
  return undefined;
}
