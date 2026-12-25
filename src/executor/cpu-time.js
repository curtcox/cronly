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
 * Executor side: the CPU time of a run that just ended. About 1 in 65 reports never came
 * (docs/acceptance/2026-12-25.md). A run cannot use more CPU time than passed, so it then counts as
 * the time from its start to the first lookup. That includes the first wait because the clock can
 * lag while runs overlap.
 * @param {Record<string, any>} env
 * @param {string} account
 * @param {string} id
 * @param {number} started
 * @returns {Promise<{ cpu_ms: number, cpu_estimated?: true }>}
 */
export async function measuredCpuTime(env, account, id, started) {
  let passed;
  for (const wait of WAITS_MS) {
    await new Promise(resolve => setTimeout(resolve, wait));
    try {
      const { cpu_ms } = await doRpc(env, 'ACCOUNTS', account, 'run-cpu', { id });
      if (cpu_ms !== undefined) return { cpu_ms };
    } catch {
      // The run already happened, so a failed lookup must not hide its result.
    }
    passed ??= Date.now() - started;
  }
  return { cpu_ms: passed, cpu_estimated: true };
}
