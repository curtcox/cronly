import { spawnSync } from 'node:child_process';
import { it, expect } from 'vitest';

const configuration = {
  CLOUDFLARE_API_TOKEN: 'fake-cloudflare-token', CLOUDFLARE_ACCOUNT_ID: 'fake-account', CLOUDFLARE_ANALYTICS_TOKEN: 'fake-analytics-token',
  CLERK_SECRET_KEY: 'fake-clerk-key', CLERK_PUBLISHABLE_KEY: 'fake-clerk-public', CLERK_WEBHOOK_SECRET: 'fake-clerk-webhook',
  TALLY_KEY: 'tly_cronly_fakekey',
  TOKEN_SIGNING_KEY: 'test-signing-key-with-at-least-32-bytes', SECRETS_MASTER_KEY: 'test-master-key-with-at-least-32-bytes', ANTHROPIC_API_KEY: 'fake-anthropic-key'
};
const check = overrides => spawnSync(process.execPath, ['scripts/check-deployment-secrets.mjs'], { encoding: 'utf8', env: { ...configuration, ...overrides } });

it('accepts a complete deployment, with or without the tally key', () => {
  expect(check({}).status).toBe(0);
  expect(check({ TALLY_KEY: '' }).status).toBe(0);
});

it('allows launch without optional prose configuration', () => {
  for (const LAUNCH_APPROVED of [undefined, '', 'false', 'true']) {
    expect(check({ ANTHROPIC_API_KEY: '', LAUNCH_APPROVED }).status).toBe(0);
  }
  expect(check({ LAUNCH_APPROVED: 'true' }).status).toBe(0);
});

it('requires the independent analytics token before deploying a service that would remain braked', () => {
  const result = check({ CLOUDFLARE_ANALYTICS_TOKEN: '' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('CLOUDFLARE_ANALYTICS_TOKEN');
  expect(result.stderr).not.toContain(configuration.CLOUDFLARE_API_TOKEN);
  expect(result.stderr).not.toContain(configuration.TALLY_KEY);
});

it('blocks a tally key that is not cronly\'s without disclosing it', () => {
  for (const value of ['tly_hashbin_private', 'private-invalid-key']) {
    const result = check({ TALLY_KEY: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('TALLY_KEY');
    expect(result.stderr).not.toContain(value);
  }
});
