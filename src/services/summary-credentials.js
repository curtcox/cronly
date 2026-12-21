import { ApiError } from '../utils/errors.js';

/** Bound the per-credential portion of a joined account summary. */
export function summaryCredentialIds(value) {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) return [];
  const ids = typeof value === 'string' ? value.split(',') : value;
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > 32 ||
    !ids.every(id => typeof id === 'string' && /^crd_[A-Za-z0-9_-]{1,100}$/.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw new ApiError(400, 'invalid_credentials', 'credentials must list 1–32 distinct credential IDs');
  return ids;
}
