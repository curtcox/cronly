import { secretKeyring } from '../src/services/secret-keys.js';
import { siteEventJwks } from '../src/services/site-events.js';
const required = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_ANALYTICS_TOKEN',
  'CLERK_SECRET_KEY',
  'CLERK_PUBLISHABLE_KEY',
  'CLERK_WEBHOOK_SECRET',
  'TOKEN_SIGNING_KEY'
];
// Deterministic scheduling can launch before optional prose.
// The API refuses unconfigured prose before reserving funds or calling Anthropic.
const missing = required.filter(name => !process.env[name]);
// Money lives in tally. Until TALLY_KEY is set paid work fails closed (503), so it is optional,
// but a key that is not cronly's would only surface later as refused settlements.
if (process.env.TALLY_KEY && !/^tly_cronly_[A-Za-z0-9_-]+$/.test(process.env.TALLY_KEY))
  missing.push('TALLY_KEY (must be a tally service key for cronly)');
if (process.env.TOKEN_SIGNING_KEY && new TextEncoder().encode(process.env.TOKEN_SIGNING_KEY).length < 32)
  missing.push('TOKEN_SIGNING_KEY (requires at least 32 random bytes)');
try {
  secretKeyring({ ...process.env, ENVIRONMENT: 'production' });
} catch {
  missing.push('SECRETS_MASTER_KEY or valid SECRETS_KEYRING (each key requires at least 32 random bytes)');
}
// Optional, but a malformed keyring would only surface later as a 503 on the public JWKS.
if (process.env.SITE_EVENT_KEYS) {
  try {
    siteEventJwks(process.env);
  } catch {
    missing.push('SITE_EVENT_KEYS (invalid keyring; see docs/ops/site-events.md)');
  }
}
if (missing.length) {
  console.error(`Missing or invalid deployment configuration: ${missing.join(', ')}`);
  process.exitCode = 1;
} else console.log('Required deployment configuration is present.');
