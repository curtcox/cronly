# Production launch (L9–L14)

How cronly.org is provisioned and deployed, and the owner's remaining acceptance steps.
[`TASKS.md`](../../TASKS.md) says what is done; evidence goes in
[`docs/acceptance/`](../acceptance/README.md). cronly shares hashbin's operating entity and
Cloudflare account but has its own Clerk application and Stripe product (D1); no credentials
are copied from hashbin.

## What production consists of

| Piece | Where | Setup guide |
|-------|-------|-------------|
| Worker `cronly`, custom domain cronly.org, queue `cronly-runs`, Worker Loader | Cloudflare (Workers Paid) | [Cloudflare credentials](cloudflare-credentials.md) |
| SQLite DO namespaces `AccountDO`, `JobDO`, `SafetyDO`, `DbaLinkDO`, `DbaRevocationsDO`, `DbaReplayCacheDO` | `wrangler.toml` migrations `v1`–`v4` | — |
| Sign-in: invite-only, email code and Google | Clerk production instance | [Clerk](clerk.md) |
| Money: users' balances and cronly allowances (cronly holds none since 2026-12-09) | tally, the shared ledger: cronly's service key `TALLY_KEY` | task L3; `../tally/docs/PLAN.md` §6 |
| support@cronly.org | Cloudflare Email Routing | [Support email](support-email.md) |
| Device credentials | devicebasedauth.org | [DBA reference](../devicebasedauth.md#operating-it) |
| Secrets (`TOKEN_SIGNING_KEY`, `SECRETS_MASTER_KEY`, Clerk, `TALLY_KEY`, Cloudflare, `DBA_RTT_SECRET`) | GitHub environment `production`; CI uploads them through stdin | [Secret rotation](secret-rotation.md) |

The full list of Worker secrets is the comment block in `wrangler.toml`. Signing and master
keys are independent random values; recoverable copies are in the owner's macOS Keychain under
service `cronly.org.production` (accounts `TOKEN_SIGNING_KEY`, `SECRETS_MASTER_KEY`). Never
print them into a chat, terminal log or repository, and never overwrite a master key still in
use: rotate through `SECRETS_KEYRING`.

Prose needs no model key on cronly: it runs through devicebasedauth.org's Claude broker with each
account's own prose access (`POST /api/prose/access`, approved on devicebasedauth.org), and answers
`409 prose_access_needed` before any hold until that is set up. The model is paid by the user's
provider link or DBA balance. L9's model evaluation (`npm run eval:prose`, which uses an evaluator's
own `ANTHROPIC_API_KEY`) remains required before offering prose.

## Repository variables

| Variable | Now | Meaning |
|----------|-----|---------|
| `CRONLY_DEPLOY_ENABLED` | `true` | Owner enabled automatic deployments on 2026-12-06; every push to main runs **Deploy production** |
| `CRONLY_LAUNCH_APPROVED` | `true` | Owner approved opening Checkout and deployment on 2026-11-29; operator facts and effective policies are complete |
| `CRONLY_JS_LIVE_ACCEPTED` | `false` | Lets accounts other than `JS_ACCEPTANCE_ACCOUNT` run JavaScript |
| `CRONLY_DO_NAMESPACES` | six IDs | Comma-separated cronly namespace IDs the cost monitor counts (deployed as `COST_SAFETY_DO_NAMESPACES`). Matches all six deployed bindings, including DBA; preflight rejects omitted or foreign namespaces |
| `CRONLY_COST_SAFETY_HARD_STOP` | unset | Optional CI control of the emergency stop (below) |
| `CRONLY_PROBLEM_REPORTS` | unset | Turns on "Report a problem": the JSON of your SubEtha reports topic, public key and days ([setup](../pages/problem-reports.md#turning-reports-on)). Unset means no button |
| `CRONLY_STRIPE_CREDIT_PRODUCT_ID`, `CRONLY_STRIPE_CARD_COST_PRODUCT_ID` | delete | No longer used: money is added in tally (task L3) |

## Deploying

Every push to main runs **Deploy production**; the manual workflow remains available for retries
and redeploys. Only main can deploy; runs are serialized and never cancel an active one.
It runs the dependency audit, lint, unit and browser tests, the operator-profile check,
deployment preflight (`scripts/check-deployment-secrets.mjs`), the Worker deploy, secret upload,
`npm run verify:production` and `npm run verify:production:browser`.

`verify:production` checks public pages, the release SHA in `/health`, live Clerk configuration,
access denial and LocalDev rejection. Public checks retry six times, two seconds apart, while code
and secrets propagate. With `CRONLY_API_KEY` set it adds one billed read, only after the public
checks pass and never retried. `CRONLY_ORIGIN` must be an HTTPS origin; redirects fail.
Failures name the path and status without printing credentials or bodies.

`verify:production:browser` opens the live Clerk email/Google form in a fresh browser without
signing in; screenshots are kept seven days as artifact `production-signed-out-browser`. It
proves the form loads, not that sign-in works.

Before changing deployed variables, `scripts/check-deployment-bindings.mjs` compares
`COST_SAFETY_DO_NAMESPACES` to the actual bindings of Worker `cronly` through the Cloudflare
API. It refuses missing, duplicate, unbound or foreign namespaces. When a migration adds
namespaces, provision them during a controlled prelaunch deployment and update
`CRONLY_DO_NAMESPACES` before the regular workflow. Never copy a namespace list from hashbin.

## First single-user validation

1. Invite your own email in the [Clerk production
   dashboard](https://dashboard.clerk.com/apps/app_3MEi0XGTZX7J6dgu6ezcHdRwyHA/instances/ins_3MEi8pmakrxmN0ExfJI0UhhAicJ)
   and sign in at https://cronly.org/app.html with an email code. Google stays External /
   Testing until published, so only authorized test identities can use it.
2. Confirm the empty dashboard and zero-balance header, visit every workspace page and preview a
   cron expression in Jobs without saving. Check the signed `user.created` delivery in Clerk and
   record your Clerk user ID as GitHub secret `JS_ACCEPTANCE_ACCOUNT`. None of this needs a
   deposit or API key.
3. Before any paid run: confirm the approved effective policies (L13) and get a healthy
   cost-monitor report (below). With the owner's approval, set
   `CRONLY_LAUNCH_APPROVED=true`, redeploy, add $5 and a cronly allowance in
   tally and check that a paid run settles there. Sign-up stays invite-only throughout.
4. Use the same account for the live acceptance below, and a capped API key for the sandbox.
   Record each result in `docs/acceptance/` and update its task in `TASKS.md`.

HTTP runs do not depend on Anthropic or JavaScript acceptance. Keep prose unconfigured and
`CRONLY_JS_LIVE_ACCEPTED=false` until their separate acceptance steps are complete.

## Live acceptance before opening to others

- **Money.** Card payments, refunds and disputes are tally's acceptance. Here: a paid run settles
  to tally once, a refused lease answers 402 with `topup_url`, and new allowance wakes paused jobs.
- **HTTP service.** Scheduled, manual and webhook runs; token revocation; missing input; rate
  caps; key scope and daily cap; budget day/month pauses and resumption; empty balance and
  resumption once tally grants new allowance; redirects and destination blocks; redaction; retention and export.
- **Cost monitor.** With all six namespace IDs in `CRONLY_DO_NAMESPACES`, invoke the daily
  monitor (Cloudflare dashboard or the scheduled endpoint) and inspect the private SafetyDO
  report. Missing or unsupported analytics fields and stale reports keep the brake on. The
  report separates measured Worker/DO cost from the ledger allowance for Queue and Dynamic
  Worker activation.
- **JavaScript.** `CRONLY_LIVE_ACCEPTANCE=1 npm run test:sandbox:live` with a capped
  `CRONLY_API_KEY`. It reserves before running and removes its definitions. Check CPU rejection
  in Cloudflare telemetry, blocked native fetch/connect, counted gateway traffic and separate
  concurrent logs (local Miniflare enforces none of these limits). Then set
  `CRONLY_JS_LIVE_ACCEPTED=true` and redeploy.
- **Prose.** `CRONLY_EVAL_CONFIRMED=1 npm run eval:prose` runs the 100-case to-cron eval on both
  models with an Anthropic key from your secret manager. Inspect ambiguous and DST cases,
  accuracy, tokens and spend, then decide D3.
- **Legal.** Policies are approved and effective November 28, 2026 (L13). Preserve the
  pinned operator snapshot ([procedure](../operator/README.md)) and run
  `npm run legal:check` when changing it. Launch-approved deploys also run
  `node scripts/operator-profile.mjs --require-complete`. Future policy changes need
  the owner's approval and an updated acceptance record.
- **Edge protection.** Add Cloudflare billing notifications and WAF/rate-limit rules for
  anonymous, invalid-key and bad-hook traffic (the native `PUBLIC_LIMITER` is already bound).
  Keep request logging off for hook paths and credentials; never log full trigger URLs,
  `Authorization`, request bodies or secret values.
- **devicebasedauth.org.** The owner steps in [the S5 plan](../../todo/dba_integration.md#owner-steps-ops).

Then record the evidence and release SHA and update `TASKS.md`. Automatic deployments are enabled;
keep the separate launch and JavaScript acceptance gates until their owner checks pass.

### Sandbox runtime probe

Independently of app credentials, the sandbox runtime can be checked with a Wrangler login:

```sh
CRONLY_LIVE_ACCEPTANCE=1 npm run test:sandbox:runtime
```

It deploys a uniquely named `cronly-sandbox-probe-*` Worker on workers.dev with the production
`executeJavaScript` and log wrapper, runs nine fixed cases (controls, explicit CPU and
subrequest rejection, native fetch/connect denial, concurrent log isolation, synthetic-secret
redaction, reported CPU time) behind an ephemeral secret, and removes the Worker in `finally`. It costs under $0.10
and writes a sanitized JSON report to a printed temporary path. If interrupted, delete only the
Worker named in that report with `wrangler delete`. It does not exercise billing, the Queue or
the gateway, so it does not replace the JavaScript acceptance above. Last passed 2026-12-25:
[evidence](evidence/sandbox-runtime-2026-12-25.json), [CPU results](../acceptance/2026-12-25.md). Later runs that day
each failed one or two cases, explained there; rerun it before enabling JavaScript.

## Emergency stop and cost brake

Worker variable `COST_SAFETY_HARD_STOP=true` stops all runs; JobDO, the executor and the gateway
check it. Set it in the Worker dashboard for an immediate stop; deployments preserve dashboard
variables. To manage it through CI, set `CRONLY_COST_SAFETY_HARD_STOP` to `true` or `false` and
deploy; when set, it overrides the dashboard on the next deploy, and an invalid value refuses
deployment. Leave it unset to keep the deployed setting.

The daily cost monitor persists a brake that pauses schedules; missing or stale analytics fail
closed. Queued runs skipped by the stop or the brake release their holds with no charge (and no
paid JavaScript activation). To recover, clear the cause and rerun reconciliation: a healthy
report resumes cost-brake pauses (and only those) through a durable, paged scan that survives
restarts, so rerunning finishes an interrupted one. Do not defeat the brake to get a green check.

## Operational limits

Queue redelivery never repeats a claimed external call; uncertain outcomes expire at the held
maximum, so customers should still make their endpoints idempotent. Keep sign-up
invite-only until every L14 acceptance check is recorded.
