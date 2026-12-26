/** @typedef {{ writes: number, requests: number, reads: number, workerRequests: number }} Usage */

/**
 * Count what a Durable Object namespace is billed for: operations, including deletes and alarm
 * writes, rather than just final rows.
 * @param {any} ns
 * @param {Usage} usage
 */
export function meter(ns, usage) {
  const get = ns.get.bind(ns);
  const seen = new Set();
  ns.get = id => {
    const object = get(id);
    if (!seen.has(id)) {
      seen.add(id);
      const fetch = object.fetch.bind(object);
      object.fetch = async (...args) => {
        usage.requests++;
        return fetch(...args);
      };
      const getRow = object.storage.get.bind(object.storage);
      object.storage.get = async (...args) => {
        usage.reads++;
        return getRow(...args);
      };
      const list = object.storage.list.bind(object.storage);
      object.storage.list = async (...args) => {
        const rows = await list(...args);
        usage.reads += rows.size;
        return rows;
      };
      for (const method of ['put', 'delete', 'setAlarm', 'deleteAlarm']) {
        const original = object.storage[method].bind(object.storage);
        object.storage[method] = async (...args) => {
          usage.writes++;
          return original(...args);
        };
      }
    }
    return object;
  };
}

/** Fire an object's alarm if it is due. The platform clears it first, which is not a billed write. */
export async function fireDueAlarm(object, usage) {
  const at = object.storage.alarm;
  if (at === null || at > Date.now()) return;
  object.storage.alarm = null;
  usage.requests++;
  await object.alarm();
}
