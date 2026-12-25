const KEEP_MS = 120000;

/**
 * CPU times Cloudflare reported for recent JavaScript runs, kept only until the executor asks.
 * They stay in memory: a stored row would cost more than most runs' CPU time. A restart loses
 * them, and the executor then estimates, as it does when a report never comes.
 */
export class CpuTimes {
  /** @type {Map<string, { cpu_ms: number, at: number }>} */
  runs = new Map();

  record(id, cpu_ms, now = Date.now()) {
    for (const [key, { at }] of this.runs) if (at < now - KEEP_MS) this.runs.delete(key);
    this.runs.set(id, { cpu_ms: Math.max(cpu_ms, this.runs.get(id)?.cpu_ms ?? 0), at: now });
  }

  read(id) {
    return this.runs.get(id)?.cpu_ms;
  }
}
