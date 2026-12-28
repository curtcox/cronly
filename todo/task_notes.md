# Notes on finished work

Notes moved out of [TASKS.md](../TASKS.md) on 2026-12-28, as they were, so that the list says only what is left.

## ^L3

- 2026-12-09: money lives in tally (tally PLAN §8 Phase 2).
- Each charge is metered inside the account's storage transaction with the vendored `@tally/client` `localMeter`; a short lease rolls back, renews from tally outside the transaction and retries.
- Settlement is batched by the account alarm.
- Refusals are 402 with `topup_url` (`deposit_url` alias) or 503 `ledger_unavailable`.
- Paying needs a DBA link (tally T10); local mode pays as the cronly id.
- Stripe checkout, webhook, deposits and the transactions API are removed; the statement is tally's.
- Prices rose to carry tally's settlement term (`ledgerTerm`) and two more row writes per run: run 84, read 23, DBA job 102, proof 22, decision 59, site event 53, account event 71 (`docs/business/pricing.md`).
- `balance.deposited` is no longer produced; `balance.low` re-arms when cronly next sees money.
- Tests use `test-utils/fake-tally.js`; browser tests and `test:local` can use `scripts/fake-tally-server.mjs`.
- Remaining (owner): deploy tally, register cronly (`POST /v1/admin/services`), store `TALLY_KEY` in GitHub's production environment, then switch `TALLY_ORIGIN` to a `[[services]]` binding; delete the old Stripe secrets, vars and webhook; Terms/Privacy (L13) still describe cronly deposits and refunds and need the owner's revision.
- Pre-tally history: real $5 deposit verified 2026-11-29 ([acceptance](../docs/acceptance/2026-11-29.md)).
- Tally migration follow-ups verified 2026-12-13: legacy Stripe destination disabled and unused Worker/GitHub copies removed; allowance funded by owner-approved reallocation; first DBA link and a normal live HTTP run each settled once. Books and exports reconcile. Evidence: https://github.com/curtcox/tally/blob/main/docs/SERVICE_ACCEPTANCE.md. External owner sign-off and Terms/Privacy revision remain.
- Owner approved the factual Terms/Privacy update for tally on 2026-12-13; policy text is updated with the verified shared-ledger flow, prepaid credit/refunds and first-link exception. Runtime acceptance and retirement evidence are recorded above; external task remains for owner sign-off.

## ^L14

- Done: domain, queue and namespaces deployed; production secrets in GitHub's `production` environment (keys backed up in the owner's Keychain); Clerk production instance invite-only with email and Google; Stripe catalog, restricted key and webhook; Deploy production runs `verify:production` and opens the live sign-in form ([2026-11-17 evidence](../docs/ops/evidence/production-prelaunch-2026-11-17.json)); fresh healthy cost report verified 2026-11-28.
- Deposits/HTTP launch can proceed without optional Anthropic configuration; unconfigured prose refuses before any hold.
- Clerk sign-in and the zero-balance production dashboard/account page verified 2026-11-29; owner approved Checkout and deployment, release `289af72` passed all deployment checks and reached live itemized Stripe Checkout.
- [Acceptance](../docs/acceptance/2026-11-29.md).
- Real $5 deposit, paid manual and scheduled HTTP 200 runs verified; ledger reconciles to $4.999542 with no holds, and `production-check` remains enabled hourly.
- Automatic production deployment verified 2026-12-06: pushing documentation commit `cee0340` to main triggered successful Deploy production run `47687291797`; CI and independent public checks passed, and live `/health` matched the pushed SHA.
- Owner enabled automatic deployments after diagnosing skipped push runs (`CRONLY_DEPLOY_ENABLED=false`).
- [Deployment acceptance](../docs/acceptance/2026-12-06.md).
- Remaining (owner): publish the Google OAuth app (External / Testing today), Clerk webhook delivery evidence, live JS and the broader HTTP/L9/L12 acceptance checks.
- [Procedure](../docs/ops/launch.md#first-single-user-validation).
