import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.js', 'scripts/**/*.test.js', 'spec/**/*.test.js'],
    // Some tests lint the whole repository or reconcile over 1,000 accounts: a second alone, far more on a
    // busy machine. No test measures time by this limit; it only ends a hang.
    testTimeout: 30_000
  }
});
