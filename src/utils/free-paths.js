import { COST_POLICY } from './cost-policy.js';

/**
 * Unmetered operations in cronly with their worst-case per-call resources, so each can be
 * compared against what metering it would cost (PRINCIPLES.md §4.1.2; docs/business/pricing.md
 * "Free operations and what metering them would cost"). Counts are measured by
 * `src/free-paths.test.js`; CPU is an upper estimate.
 */
export const FREE_PATHS = Object.freeze({
  cron_explain: {
    routes: ['POST /api/cron/explain'],
    workerRequests: 1,
    doRequests: 0,
    rowWrites: 0,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations',
    bound: 'PUBLIC_LIMITER (240/min/IP); stateless'
  },
  public_quote: {
    routes: ['GET /api/quote (flat ops)'],
    workerRequests: 1,
    doRequests: 0,
    rowWrites: 0,
    cpuMs: 2,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (§4.2.4)',
    bound: 'PUBLIC_LIMITER (240/min/IP); stateless'
  },
  prices_and_discovery: {
    routes: ['GET /api/prices', 'GET /api/public/config', 'GET /openapi.json', 'GET /health', 'GET /.well-known/*'],
    workerRequests: 1,
    doRequests: 0,
    rowWrites: 0,
    cpuMs: 2,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (§4.2.4 requires public prices)',
    bound: 'PUBLIC_LIMITER (240/min/IP); computed, nothing stored'
  },
  books: {
    routes: ['GET /api/books'],
    workerRequests: 1,
    doRequests: 1,
    rowWrites: 0,
    cpuMs: 2,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (§4.3.4 requires public books)',
    bound: 'PUBLIC_LIMITER; cached 1 hour at each edge'
  },
  account_quote: {
    routes: ['GET /api/quote?op=run&job=…', 'GET /api/quote?op=read&resource=runs'],
    workerRequests: 1,
    doRequests: 2,
    rowWrites: 0,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on the paid operation being quoted',
    bound: 'PUBLIC_LIMITER (240/min/IP); read-only'
  },
  dry_run_read: {
    routes: ['GET /api/*?dry_run=1'],
    workerRequests: 1,
    doRequests: 4,
    rowWrites: 1,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations',
    bound: 'per-account rate:api (120/min) and PUBLIC_LIMITER'
  },
  dry_run_mutation: {
    routes: ['PUT/POST/DELETE /api/*?dry_run=1'],
    workerRequests: 1,
    doRequests: 5,
    rowWrites: 1,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on the paid mutation or run it previews',
    bound: 'per-account rate:api (120/min) and PUBLIC_LIMITER'
  },
  session_read: {
    routes: ['GET /api/account', '/api/config', '/api/jobs', '/api/audit', '/api/costs', '/api/keys', '/api/dba/link', '/api/runs?job=…', '/api/runs/:id'],
    workerRequests: 1,
    doRequests: 6,
    rowWrites: 1,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (same free single-object reads for Clerk, DBA OIDC, and device sessions; unfiltered /api/runs is metered)',
    bound: 'per-account rate:api (120/min) and authenticated session'
  },
  account_export: {
    routes: ['GET /api/account/export'],
    workerRequests: 1,
    doRequests: 4,
    rowWrites: 1,
    cpuMs: 10,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (user data portability)',
    bound: 'ACCOUNT_SESSION (or stepped-up cronly:account) and per-account rate:api (120/min)'
  },
  dba_signin_start: {
    routes: ['POST /api/auth/dba/start'],
    workerRequests: 1,
    doRequests: 0,
    rowWrites: 0,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'cheaper_than_metering',
    covered: 'margin on paid operations (stateless signed OIDC ticket)',
    bound: 'PUBLIC_LIMITER (240/min/IP); stateless'
  },
  dba_signin_finish: {
    routes: ['POST /api/auth/dba/finish'],
    workerRequests: 1,
    doRequests: 6,
    rowWrites: 10,
    cpuMs: 10,
    dbaLogin: 1,
    category: 'bootstrap_exception',
    covered: 'margin on paid operations (account sign-in without Clerk; DBA OIDC login is 15 µ$)',
    bound: 'PUBLIC_LIMITER (240/min/IP) and a real DBA OIDC approval per sign-in'
  },
  dba_link_bootstrap_abandoned: {
    routes: ['POST /api/dba/link/start (unlinked first payer, never finished)'],
    workerRequests: 1,
    doRequests: 5,
    rowWrites: 4,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'bootstrap_exception',
    covered: 'margin on paid operations (§4.1.3 owner-approved 2026-12-13; no verified payer yet)',
    bound: 'ACCOUNT_SESSION, 10/min rate:dba-link, and 10 pending states per account'
  },
  dba_link_bootstrap_failed: {
    routes: ['POST /api/dba/link/finish (unfunded first payer, 402 after OIDC)'],
    workerRequests: 1,
    doRequests: 8,
    rowWrites: 7,
    cpuMs: 10,
    dbaLogin: 1,
    category: 'bootstrap_exception',
    covered: 'margin on paid operations (§4.1.3 owner-approved 2026-12-13; unfunded payer returns 402)',
    bound: 'ACCOUNT_SESSION, 10/min rate:dba-link, 10 pending states, and DBA OIDC approval per attempt'
  },
  dba_link_unlink: {
    routes: ['DELETE /api/dba/link'],
    workerRequests: 1,
    doRequests: 9,
    rowWrites: 6,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'prepaid_or_security',
    covered: 'prepaid in dba_link (59 µ$) so unlinking always works at zero balance',
    bound: 'ACCOUNT_SESSION and 10/min rate:dba-link'
  },
  account_close: {
    routes: ['DELETE /api/account'],
    workerRequests: 1,
    doRequests: 6,
    rowWrites: 7,
    cpuMs: 10,
    dbaLogin: 0,
    category: 'prepaid_or_security',
    covered: 'margin on paid operations (must work at zero balance so users can always leave)',
    bound: 'ACCOUNT_SESSION; at most once per account'
  },
  unfunded_revocation: {
    routes: ['DELETE /api/keys/:id', 'DELETE /api/jobs/:name/triggers/:id (only when the charge cannot be collected)'],
    workerRequests: 1,
    doRequests: 8,
    rowWrites: 5,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'prepaid_or_security',
    covered: 'margin on the paid creation (71 µ$ each); a leaked credential must be revocable at zero balance (§10.2)',
    bound: 'one per paid credential, and per-account rate:api (120/min)'
  },
  auth_logout: {
    routes: ['POST /api/auth/logout'],
    workerRequests: 1,
    doRequests: 4,
    rowWrites: 21,
    cpuMs: 5,
    dbaLogin: 0,
    category: 'prepaid_or_security',
    covered: 'margin on paid operations (everywhere: ends up to 20 sign-ins, whose rows would be deleted at expiry anyway)',
    bound: 'per-account rate:api (120/min) and at most 20 live sign-ins'
  },
  dba_security_webhooks: {
    routes: ['POST /api/dba/events', 'POST /api/dba/leaked-keys'],
    workerRequests: 1,
    doRequests: 4,
    rowWrites: 4,
    cpuMs: 10,
    dbaLogin: 0,
    category: 'prepaid_or_security',
    covered: 'operator security service (protects linked accounts and revokes leaked credentials)',
    bound: 'issuer-signed DBA JWTs and PUBLIC_LIMITER'
  }
});

/**
 * Minimum marginal cost of metering one operation in cronly (`AccountDO` transaction +
 * `balance`, `receipt:<id>`, and `tally:a:<account>` writes in `src/durable-objects/ledger.js`).
 */
export const METER_CHARGE = Object.freeze({
  workerRequests: 0,
  doRequests: 1,
  rowWrites: 3,
  cpuMs: 0,
  dbaLogin: 0
});

/**
 * Worst-case µ$ of one free path call (or of metering one call, for `METER_CHARGE`).
 * @param {{ workerRequests?: number, doRequests?: number, rowWrites?: number, cpuMs?: number, dbaLogin?: number }} counts
 */
export function freeCost(counts) {
  return (
    (counts.workerRequests || 0) * COST_POLICY.workerRequest +
    (counts.doRequests || 0) * COST_POLICY.doRequest +
    (counts.rowWrites || 0) * COST_POLICY.rowWritten +
    (counts.cpuMs || 0) * COST_POLICY.workerCpuMs +
    (counts.dbaLogin || 0) * COST_POLICY.dbaLogin
  );
}
