import { it, expect } from 'vitest';
import { validateRunInput } from './run-input.js';
it('preserves one full transport envelope without increasing the maximum aggregate input', () => {
  expect(validateRunInput({ subetha_message: 'x'.repeat(8192) }).subetha_message).toHaveLength(8192);
  expect(() => validateRunInput({ other: 'x'.repeat(2049) })).toThrow();
  expect(() => validateRunInput({ subetha_message: 'x'.repeat(8193) })).toThrow();
  const input = Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`field_${i}`, 'x'.repeat(2048)]));
  expect(validateRunInput({ ...input, subetha_message: 'x'.repeat(8192) })).toBeDefined();
  expect(() => validateRunInput({ ...input, extra: '1', subetha_message: 'x'.repeat(8192) })).toThrow();
});
