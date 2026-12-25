import { COST_POLICY } from '../utils/cost-policy.js';
import { assert } from '../utils/errors.js';
import { digest } from '../utils/crypto.js';

const KEY = 'rate:destinations';
const WINDOW_MS = 60000;
// One row write admits six requests, the most an HTTP run can make when it follows redirects.
const SPARE = 5;
// Longer than any run sends requests for, so a run never pays for its spares twice.
const SPARE_MS = 120000;
// Keeps the row far below the 128 KiB value limit (under 25 bytes for each host).
const MAX_HOSTS = 4000;

/**
 * The per-minute request limit for each destination host of an account, in one shared row.
 *
 * Writing a counter for every request cost a run up to six row writes. Instead a write also
 * admits the next few requests, whatever their hosts, and those are counted in memory. A restart
 * loses which hosts they went to, so it counts them all against every host: the limit may
 * then refuse a few requests early, but it never lets extra ones through.
 */
export class DestinationRates {
  /** The live counters, valid only while `id` is that of the stored row. @type {any} */
  live = null;

  /** Count a request to `host`, or refuse it with `code`. Refusals write nothing. */
  async admit(tx, host, code, now = Date.now()) {
    const bucket = (await digest(host)).slice(0, 12);
    const row = await tx.get(KEY);
    // No other request can interleave from here until the count is in memory.
    // A rolled-back grant or a restart leaves other counters here than the row's.
    const state = this.live && this.live.id === row?.id ? this.live : recovered(row, now);
    if (state.window_ends <= now) Object.assign(state, { window_ends: now + WINDOW_MS, hosts: {}, unseen: 0 });
    const count = state.hosts[bucket] ?? 0;
    const full = !count && Object.keys(state.hosts).length >= MAX_HOSTS;
    assert(count + state.unseen < COST_POLICY.destinationRequestsPerMinute && !full, code, 'Destination rate exceeded', 429);
    state.hosts[bucket] = count + 1;
    this.live = state;
    if (state.spare > 0 && now < state.spare_until) {
      state.spare--;
      return;
    }
    // By `reset` every window a spare could fall in has closed; maintenance then deletes the row.
    const spare_until = now + SPARE_MS;
    Object.assign(state, { id: crypto.randomUUID(), spare: SPARE, spare_until, reset: spare_until + WINDOW_MS });
    await tx.put(KEY, state);
  }
}

/** Counters rebuilt from the stored row, with its spares assumed used on every host just now. */
function recovered(row, now) {
  const current = row && now < row.window_ends;
  const spent = row && now < row.reset ? row.spare : 0;
  return {
    id: row?.id,
    window_ends: current ? row.window_ends : now + WINDOW_MS,
    hosts: current ? { ...row.hosts } : {},
    unseen: (current ? row.unseen : 0) + spent,
    spare: 0,
    spare_until: 0
  };
}
