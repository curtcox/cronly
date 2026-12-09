import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', workers: 1, timeout: 45000,
  use: { baseURL: 'http://localhost:8788', browserName: 'chromium', trace: 'retain-on-failure' },
  // Money lives in tally; browser tests use the in-memory fake (scripts/fake-tally-server.mjs).
  webServer: [
    { command: 'node scripts/fake-tally-server.mjs 8791', url: 'http://127.0.0.1:8791/health', reuseExistingServer: false, timeout: 15000 },
    { command: 'WRANGLER_LOG_PATH=/tmp/cronly-e2e-wrangler.log npm run dev:local -- --port 8788 --persist-to /tmp/cronly-e2e-state --var TALLY_ORIGIN:http://127.0.0.1:8791 --var TALLY_KEY:tly_cronly_test', url: 'http://localhost:8788/health', reuseExistingServer: false, timeout: 60000 }
  ]
});
