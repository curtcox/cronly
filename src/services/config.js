import { assert } from '../utils/errors.js';
import { normalize, COLLECTIONS } from './definitions.js';
import { ownValue } from '../utils/records.js';

function diffCollection(kind, currentCollection, desiredCollection, changes) {
  assert(
    desiredCollection && typeof desiredCollection === 'object' && !Array.isArray(desiredCollection),
    'invalid_config',
    `Expected ${kind} object`
  );
  for (const name of Object.keys(currentCollection)) {
    if (!Object.hasOwn(desiredCollection, name)) changes.push({ kind, name, delete: true });
  }
  for (const [name, value] of Object.entries(desiredCollection)) {
    if (kind === 'secrets') {
      assert(Object.hasOwn(currentCollection, name), 'write_only_secret', 'Set new secret values through /api/secrets/{name}');
      continue;
    }
    const input = kind === 'variables' ? { value } : value;
    const normalized = normalize(kind, input);
    const stored = ownValue(currentCollection, name);
    const prior = kind === 'jobs' && stored ? { ...stored } : stored;
    if (kind === 'jobs' && prior) delete prior.creator_key_id;
    if (JSON.stringify(prior) !== JSON.stringify(normalized)) changes.push({ kind, name, value: input });
  }
}

/** Build a concrete diff; secrets export as metadata and must be set separately. */
export function configDiff(current, desired) {
  assert(desired && typeof desired === 'object' && !Array.isArray(desired), 'invalid_config', 'Expected a config object');
  const changes = [];
  for (const kind of COLLECTIONS) {
    // Omitted collections are preserved, so they cannot contribute mutations.
    if (desired[kind] == null) continue;
    diffCollection(kind, current[kind], desired[kind], changes);
  }
  return changes;
}
