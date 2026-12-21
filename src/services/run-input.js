import { assert } from '../utils/errors.js';

/** Preserve a signed transport envelope while keeping the existing total input storage bound. */
export function validateRunInput(input) {
  assert(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).length <= 32 &&
      Object.entries(input).every(
        ([key, value]) =>
          /^[a-zA-Z0-9_-]{1,64}$/.test(key) &&
          typeof value === 'string' &&
          value.length <= (key === 'subetha_message' ? 8192 : 2048)
      ) &&
      Object.values(input).reduce((size, value) => size + value.length, 0) <= 32 * 2048,
    'invalid_input',
    'Webhook input must be a small object of strings'
  );
  return input;
}
