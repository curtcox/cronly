import { assert } from '../utils/errors.js';

/** Link approvals default to 15 minutes; owners can choose up to 96 hours. */
export const DBA_STATE_TTL_MS = 15 * 60000;
export const DBA_MAX_APPROVAL_SECONDS = 96 * 3600;
/** Validates the user's link approval window at both the HTTP and DO boundaries. */
export function linkApprovalSeconds(value = DBA_STATE_TTL_MS / 1000) {
  assert(Number.isSafeInteger(value) && value > 0 && value <= DBA_MAX_APPROVAL_SECONDS,
    'invalid_approval_window', 'Choose an approval window up to 96 hours');
  return value;
}

/** True for a DBA credential id used as a key id; cronly API-key ids are hex digests. */
export function isDbaKeyId(id) {
  return typeof id === 'string' && id.startsWith('crd_');
}
