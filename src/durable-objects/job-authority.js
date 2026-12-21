import { assert } from '../utils/errors.js';

/** Null records explicit account authority; a missing field is an unclassified legacy job. */
export function hasJobAuthority(job) {
  return (
    !!job &&
    Object.hasOwn(job, 'creator_key_id') &&
    (job.creator_key_id === null || (typeof job.creator_key_id === 'string' && job.creator_key_id.length > 0))
  );
}
/** Legacy definitions must be adopted or freshly authorized before any unattended spending. */
export function requireJobAuthority(job) {
  assert(
    hasJobAuthority(job),
    'job_creator_unknown',
    'This legacy job needs account adoption or a fresh credential-authorized save before unattended work',
    409
  );
}
