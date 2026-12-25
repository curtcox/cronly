import { defineConfig } from '@playwright/test';

// CRONLY_E2E_SLOT gives a run its own ports and state, so shards can run at the same time:
//   CRONLY_E2E_SLOT=1 npx playwright test --shard=1/2 & CRONLY_E2E_SLOT=2 npx playwright test --shard=2/2
const slot = Number(process.env.CRONLY_E2E_SLOT || 0);
const port = 8788 + slot * 10;
const tallyPort = 8791 + slot * 10;
const suffix = slot ? `-${slot}` : '';

export default defineConfig({
  testDir: './tests', workers: 1, timeout: 45000, outputDir: `test-results${suffix && `/slot${suffix}`}`,
  use: { baseURL: `http://localhost:${port}`, browserName: 'chromium', trace: 'retain-on-failure' },
  // Money lives in tally; browser tests use the in-memory fake (scripts/fake-tally-server.mjs).
  webServer: [
    { command: `node scripts/fake-tally-server.mjs ${tallyPort}`, url: `http://127.0.0.1:${tallyPort}/health`, reuseExistingServer: false, timeout: 15000 },
    { command: `WRANGLER_LOG_PATH=/tmp/cronly-e2e-wrangler${suffix}.log npm run dev:local -- --port ${port} --inspector-port 0 --persist-to /tmp/cronly-e2e-state${suffix} --var APP_ORIGIN:http://localhost:${port} --var TALLY_ORIGIN:http://127.0.0.1:${tallyPort} --var TALLY_KEY:tly_cronly_test`, url: `http://localhost:${port}/health`, reuseExistingServer: false, timeout: 60000 }
  ]
});
