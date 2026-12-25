import { fundAccount, withTally } from './fake-tally.js';
import { LOCAL_ACCOUNT } from '../src/durable-objects/tally.js';

/** Transactional storage stub: isolates rollback and serializes concurrent calls. */
export class MemoryStorage {
  constructor() {
    this.rows = new Map();
    this.alarm = null;
    this.pending = Promise.resolve();
  }
  async get(key) { return structuredClone(this.rows.get(key)); }
  async put(key, value) { this.rows.set(key, structuredClone(value)); }
  async delete(key) { return this.rows.delete(key); }
  /** @param {{ prefix?: string, limit?: number, reverse?: boolean, start?: string, startAfter?: string, end?: string }} [options] */
  async list({ prefix = '', limit = Infinity, reverse = false, start, startAfter, end } = {}) {
    let entries = [...this.rows]
      .filter(
        ([key]) =>
          key.startsWith(prefix) &&
          (!start || key >= start) &&
          (!startAfter || key > startAfter) &&
          (!end || key < end)
      )
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (reverse) entries.reverse();
    return new Map(structuredClone(entries.slice(0, limit)));
  }
  async getAlarm() { return this.alarm; }
  async setAlarm(time) { this.alarm = +time; }
  async deleteAlarm() { this.alarm = null; }
  async transaction(callback) {
    const prior = this.pending;
    let release;
    this.pending = new Promise(resolve => {
      release = resolve;
    });
    await prior;
    // Shallow on purpose: stored values are already private copies, replaced and never edited in place.
    const snapshot = new Map(this.rows);
    const alarm = this.alarm;
    try {
      return await callback(this);
    } catch (error) {
      this.rows = snapshot;
      this.alarm = alarm;
      throw error;
    } finally {
      release();
    }
  }
}
/** A safety monitor whose last report lets runs go ahead: outside local mode runs need one. */
export const openSafety = { idFromName: id => id, get: () => ({ fetch: async () => Response.json({ brake: false }) }) };

/**
 * Instantiate real DO classes without contacting providers. Money comes from a fake tally on
 * `env.TALLY` (test-utils/fake-tally.js). The old `deposit` operation, which cronly no longer
 * has, still works in tests: it funds the account's allowance in that fake tally.
 */
export function namespace(Class, env) {
  const objects = new Map();
  withTally(env);
  return { objects, idFromName: id => id, get(id) {
    if (!objects.has(id)) {
      const storage = new MemoryStorage();
      const object = new Class({ storage, blockConcurrencyWhile: fn => fn() }, env);
      if (Class.name === 'AccountDO') {
        const fetch = object.fetch.bind(object);
        object.fetch = async request => {
          const args = await request.clone().json().catch(() => ({}));
          if (args.op === 'dba-link-set' || args.op === 'dba-unlink') {
            // Tests fund an account before linking it, under its own id. The money follows the
            // payer (the user), as it would in tally: settle what the old payer used, then move it.
            const payer = async () => (await storage.get('dba-link'))?.dba_account || await storage.get(LOCAL_ACCOUNT);
            const before = await payer();
            const response = await fetch(request);
            const after = await payer();
            if (response.ok && before && after && before !== after) {
              await object.meter().flush(before, { all: true });
              withTally(env).merge(before, after);
              await object.meter().refresh(after);
            }
            return response;
          }
          if (args.op !== 'deposit') return fetch(request);
          return Response.json(await fundAccount(object, env, args));
        };
      }
      objects.set(id, object);
    }
    return objects.get(id);
  } };
}
