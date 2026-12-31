# cronly: work

The work list for this repository, in [Tasklines](https://github.com/curtcox/todo/blob/82743030a7407ae35a89abcde853a261e8251a09134b2a2c74a07f55ff42eede/docs/formats/tasklines.md):
the only record of what is done, in progress and left. Agents: see "Work tracking" in
[AGENTS.md](AGENTS.md). Notes say what is true now and what is left; history is in git,
and evidence goes in [`docs/acceptance/`](docs/acceptance/README.md).

- **Last audited:** 2026-12-09 (money moved to tally, the shared ledger; L3)
- **Production:** https://cronly.org is live, prelaunch. Every push to main deploys and is
  checked by `scripts/verify-production.mjs`; `/health` names the live release. Clerk sign-in,
  paid manual and scheduled HTTP runs and a real $5 deposit were verified by 2026-12-06.
  Six SQLite Durable Object namespaces and the `cronly-runs` queue are deployed. Payments
  (`CRONLY_LAUNCH_APPROVED`) and automatic deployments (`CRONLY_DEPLOY_ENABLED`) are on with
  the owner's approval; customer JavaScript (`CRONLY_JS_LIVE_ACCEPTED`) is off. Prose runs
  through devicebasedauth.org's broker and needs no model key here; its eval (L9) is still to do.
- **Money is in tally (since 2026-12-09).** cronly takes no deposits and never talks to Stripe.
  Users' money and cronly allowances live in tally (`../tally`); cronly meters each charge
  against a local lease and settles in batches. A live run settled once on 2026-12-13 (L3).
- **Overall:** all launch code is implemented and tested on main. What remains is owner work:
  remaining live service acceptance, the prose eval and edge protection. The owner's
  Clerk sign-in, Stripe fulfillment and manual/scheduled HTTP execution were verified
  on 2026-11-29; L13 is approved. The `production-check` job remains enabled hourly.

Design: [`todo/master_plan.md`](todo/master_plan.md). Prices: [`docs/business/pricing.md`](docs/business/pricing.md).
Deployment and acceptance steps: [`docs/ops/launch.md`](docs/ops/launch.md).

Tasks keep the IDs STATUS.md gave them: `D…` decisions, `L…` launch blockers, `S…` soon
after launch, `B…` backlog. Work needing dashboards, credentials or legal decisions is
`who:curt`; `#external` marks work with outside effects.

- @curt Owner can:decide,review,release,secrets,ops,legal
- @claude Coding agent can:js,tests,docs
- @subetha subetha.us, in ../subetha
- @dba devicebasedauth.org, in ../device-based-auth
- @hashbin hashbin.org, in ../hashbin.org

## Decisions

- [ ] Prose model: `claude-opus-5-5` or `claude-haiku-5-5` ^D3 who:claude after:L9
  Opus is the approved default.
  Final choice per endpoint after the owner runs the 100-case eval on both (L9).
  One constant in `src/utils/llm-policy.js`.
  Owner 2026-12-16 (asked in session): run the 100-case eval, then use the cheapest model that passes. Waits on the owner's run (^L9)
  Owner 2026-12-31 (asked in session): apply the 2026-12-16 rule, the cheapest model that passes, once ^L9 has the eval's results; no need to ask again.
- [/] Shared source for operator identity across hashbin, cronly and future apps ^D7
  Offline snapshot, escaped legal-page rendering, drift tests and launch completeness check are in place; support@cronly.org works.
  Owner supplied legal name/address/privacy contact and approved Missouri law/local courts (2026-11-28); snapshot pins interim `docs/operator/operator.json` to `8c83ce4` here.
  Remaining: choose permanent shared repository and adopt in hashbin.
  [Plan](todo/shared_operator_profile.md), [procedure](docs/operator/README.md).
  - [x] Choose the permanent shared repository ^D7-repo needs:decide who:curt done:2026-12-16
    Owner 2026-12-16 (asked in session): a gist, not a repository; each site pins a revision. Work: ^D7-gist
  - [ ] Adopt the shared profile in hashbin ^D7-hashbin after:D7-gist
    The work is in ../hashbin.org.
  - [ ] Create the operator gist from owner-confirmed facts, once the LLC exists ^D7-gist who:claude after:llc-formed
    Owner 2026-12-31 (asked in session): CONCURRENT VIRTUAL ENTERPRISES LLC is formed; the EIN, the bank account and moving the accounts are still to do. An agent may create the public gist from docs/operator/gist-template and the facts already public in docs/operator/operator.json and profile.json; add nothing else.
- [x] hashbin.org forms the LLC (its ^L21) ^llc-formed who:hashbin #external done:2026-12-31
  Owner 2026-12-31 (asked in session): CONCURRENT VIRTUAL ENTERPRISES LLC is formed; the EIN, the bank account and moving the accounts are still to do. Forced past who:hashbin: the owner confirmed it.

## Launch blockers

- [x] Money: µ$ metering against tally, holds, receipts, `cost-policy.js`, `pricing.js`, price-floor tests, `/api/quote` ^L3 needs:ops,legal who:curt #external done:2026-12-28
  Money lives in tally: metering, holds and settlement work in production, and the books reconcile (2026-12-13).
  Evidence and history: [task notes](todo/task_notes.md).
  - [x] Name tally and what it receives in the privacy page ^privacy-tally needs:decide who:curt done:2026-12-27
    §10.1. The privacy page says "Stripe handles card details and deposits" and never mentions tally, which handles money and payments since 2026-12-09.
    Owner approved publishing the prepared Terms/Privacy revision on 2026-12-13. Privacy names tally, the linked account/lease/settlement data exchanged and Stripe as tally’s processor; Terms identify shared credit, allowances and refund handling and disclose the approved first-link exception. Removed the corrected §10.1 deviation. Owner-assigned checkbox remains unticked.
    Owner approved publishing the revision on 2026-12-13, and frontend/privacy.html names tally. Ticked 2026-12-27: Curt asked that decisions he has made be ticked
  Owner 2026-12-28: signed off
- [ ] Prose: free cron explain; Claude to-cron, ask, change proposals + apply; holds and billing; to-cron eval ^L9 who:claude
  Implemented and tested with a fake provider, including stale-checked proposals with before/after diffs and recovery of lost acknowledgements.
  Remaining (owner): Anthropic API key, run `npm run eval:prose` on both models, decide D3. §3.5.
  Owner 2026-12-31 (asked in session): agents may finish this, with the owner signing in or approving each step and making any new token personally. It shares the $25 total agreed for live checks, from credit already there; never add money. The owner puts the Anthropic key in place. Cap the eval at $10. Check which Claude models are current before running it.
- [ ] JavaScript actions: sandbox, outbound gateway, CPU/subrequest limits and pricing, editor ^L10 who:claude
  Worker Loader sandbox, counted gateway, daily activation billing and editor implemented; runtime limits verified live 2026-11-16 ([evidence](docs/ops/evidence/sandbox-runtime-2026-11-16.json)).
  Remaining: deployed billing/Queue/gateway acceptance (`npm run test:sandbox:live`), then set `CRONLY_JS_LIVE_ACCEPTED`. §2.2, §3.4.
  ^js-cpu-overrun is done. Before setting `CRONLY_JS_LIVE_ACCEPTED`, rerun `npm run test:sandbox:runtime` (paid): `subrequest-control` failed once in three probes on 2026-12-25 and the cause is not known.
  Owner 2026-12-31 (asked in session): agents may do this, production steps included. Limits: at most $25 in total across all repositories, from credit already there; never add money; no test that trips the emergency brake; the owner approves sign-ins. Hand back what only the owner can do.
- [/] Abuse and cost safety: limits, destination rules, rate limits, daily cost reconciliation and brake, invite-only sign-up ^L12 who:claude
  Caps, destination rules, native ingress limiter, daily analytics reconciliation with a fail-closed brake and CI-managed emergency stop implemented; Clerk is invite-only.
  Healthy, fresh live report verified 2026-11-28 (266 µ$ observed infrastructure cost, brake off; no customer revenue).
  Deployment preflight checks all namespace coverage; GitHub's stale three-ID variable corrected to six.
  Remaining (owner): Cloudflare WAF/rate-limit rules and billing alerts; paid traffic acceptance is L14.
  [Evidence](docs/ops/evidence/cost-safety-2026-11-28.json). §8.
  - [x] State a loss budget ^loss-budget needs:js,docs who:claude done:2026-12-20
    §4.3.1. No loss budget is stated anywhere, while production has taken a real deposit.
    Owner 2026-12-16 (asked in session): $300 a year, as for DBA. Left: record it and check the brake fits it
    Recorded the $300/year loss budget (lossBudgetCentsPerYear: 30000) in src/utils/cost-policy.js and docs/ops/loss-budget.md, lowered projectionBrakeCents from 5000 to 2500 ($25/30-day window) so 12 months of brake fits the budget, added boundary tests in cost-monitor.test.js, and narrowed AGENTS.md §4.3.1 deviation to ^billing-alerts. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Configure Cloudflare billing notifications ^billing-alerts needs:ops who:curt #external done:2026-12-31
    §4.3.1. Still an open owner step in L12.
    Owner 2026-12-31 (asked in session): send urgent service alerts to one private SubEtha topic that notifies the owner's phone. Agents may set it up, with the owner approving the topic and token at devicebasedauth.org and confirming one test alert on the owner's phone. The account-wide Cloudflare alert ($10 of usage, by email) and three R2 alerts were seen enabled 2026-12-13 (tally docs/LOSS_MONITORING.md); receiving an email was not tested.
  Owner 2026-12-31 (asked in session): send urgent service alerts to one private SubEtha topic that notifies the owner's phone. Agents may set it up, with the owner approving the topic and token at devicebasedauth.org and confirming one test alert on the owner's phone. Billing alerts are done; the WAF and rate-limit rules are left, by API where a token allows it.
  2026-12-31: the code to post alerts to @curtcox/alerts is live. It waits for the token: ^alert-token in hashbin.org. Until then nothing is posted.
- [ ] Production: DNS and custom domain, live Clerk and Stripe, secrets, end-to-end test with a real deposit, `verify:production` ^L14 who:claude
  **Left** (owner): publish the Google OAuth app (External / Testing today), see a Clerk webhook delivered, and the live JS, ^L9 and ^L12 checks. [Procedure](docs/ops/launch.md#first-single-user-validation).
  Domain, secrets, sign-in, a real $5 deposit, paid runs and automatic deployment are done and verified.
  Evidence and history: [task notes](todo/task_notes.md).
  Owner 2026-12-31 (asked in session): agents may run this as a guided session with the owner present. Limits: the owner starts the session, signs in, approves, accepts any terms and makes any key personally; agents never type passwords or add money; it shares the $25 total agreed for live checks. Where an agent can't click (Firefox, Safari), read the steps out and record the results. ^L9 and ^L12 are Claude's now too.
- [x] Cover the 2,000 ms of CPU Cloudflare allows past a JavaScript action's limit ^js-cpu-overrun needs:js who:claude done:2026-12-25
  Up to 40 µ$ a run that `worstCaseCost` leaves out: a repeat run with a 10 ms limit costs up to 90.4 µ$ and leaves 78.2 µ$ of its price ([measured](docs/acceptance/2026-12-25.md)). Fix before `CRONLY_JS_LIVE_ACCEPTED` (^L10): raise the price, or hold the extra and charge measured time (^S2).
  Built 2026-12-25: each run holds its limit plus 2,000 ms and settles at the CPU time a tail reports ([how](docs/business/pricing.md)). Live probes confirmed the charge for normal, stopped, unparsable and self-calling code. Open: two runs seconds after the probe's deployment had no time, so they would cost the whole hold. Suspected: the account object restarted and lost its memory. The probe now logs which object instance served each call; rerun `npm run test:sandbox:runtime` (paid) to tell.
  Each run holds its limit plus 2,000 ms and is charged the reported time, or the time that passed when no report comes ([evidence](docs/acceptance/2026-12-25.md)).

## Soon after launch

- [x] Charge measured JS CPU instead of the configured limit ^S2 who:claude done:2026-12-25
  §3.4; needs per-invocation CPU data.
  Confirmed live 2026-12-25: a tail reports each run's `cpuTime` once, within half a second ([results](docs/acceptance/2026-12-25.md)). Next: decide the charge (a cap for overlapping runs, a minimum for 0 ms), then settle late from it.
  The probe is done; what is left changes prices, so it waits for a decision.
  Built with ^js-cpu-overrun; done when that task's live probe passes.
  Done with ^js-cpu-overrun.
- [ ] Recalibrate prices from a month of real Cloudflare and Anthropic bills ^S3
  `docs/business/pricing.md`.
  - [ ] Collect a month of real Cloudflare and Anthropic bills ^S3-bills who:claude start:2027-01-25
    Owner 2026-12-31 (asked in session): agents do the monthly bookkeeping from one bill the owner downloads (tally ^monthly-bills, from 2027-01-25). Ask the owner before any price changes. Never commit the bill itself.
  - [ ] Update the cost model and prices from them ^S3-prices after:S3-bills
  - [ ] Reconcile meters against the invoices monthly, treating any gap as underpricing ^invoice-reconcile who:claude start:2027-01-25
    §4.1.7. Meters are reconciled daily against Cloudflare analytics only.
    Owner 2026-12-31 (asked in session): agents do the monthly bookkeeping from one bill the owner downloads (tally ^monthly-bills, from 2027-01-25). Ask the owner before any price changes. Never commit the bill itself.
- [x] Lower per-run row writes and pass the saving into the price ^S4 who:claude done:2026-12-25
  [Cost model](docs/business/pricing.md#cost-assumptions), [evidence](docs/acceptance/2026-12-25.md).
  Worst-case HTTP run is 31 row writes and 29 DO requests, now counting alarms the audit missed (it was really 38 and 33); run price 79 µ$.
- [ ] devicebasedauth.org integration: device-bound API keys, device sessions, online decisions, account linking over OIDC ^S5 needs:ops who:curt start:2027-03-27
  Code done, tested against a fake issuer and deployed (migrations `v3`/`v4`, `DBA_RTT_SECRET` set; DBA's audience record names namespace `cronly` and the callback).
  Operator funded; all six namespaces configured in the live cost monitor and production deployment variable; revocation webhook registered and signed test delivered HTTP 204 (2026-11-27).
  Upstream DBA month-rollover correction raises decision/login costs to 15 µ$; decision price 58 µ$ preserves the required floor.
  Direct sign-in alongside Clerk is the chosen rollout; Stage A optional.
  Left: optional `DBA_API_KEY`, signed-in acceptance explicitly deferred by the owner.
  [Reference](docs/devicebasedauth.md), [plan](todo/dba_integration.md).
  First production DBA link completed on 2026-12-13 with the owner-approved 96-hour window; verified payer charged once before activation (ee2a1e1). HTTP 200 action acceptance and batch settlements passed. No scheduled job was adopted or enabled.
  Put off by the owner, as noted above. No date was named, so this returns for a look on 2027-03-27
- [x] Stop skipping runs of every-minute jobs when alarms jitter ^minute-jitter who:claude done:2026-12-25
  The one-run-a-minute limit compares start times, so a run whose alarm fires sooner after the minute than the last one did (30 ms, then 50 ms before it) is refused and lost. Reproduced in a unit test on 2026-12-25; enforceRunLimits in src/durable-objects/runs.js.
  Scheduled runs and their retries are compared by scheduled time, every other pair by start time; unit tests replay alarms 0 ms to 45 s late.
- [x] Bring the master plan up to date with tally and today's prices ^plan-stale needs:docs done:2026-12-26
  todo/master_plan.md still describes Stripe deposits, the removed POST /api/payments/checkout, token-priced prose, changes at 100 µ$ (71) and reads at 21 µ$ (23). docs/devicebasedauth.md says the job proof costs 20 µ$ (22).
  Done: The master plan now describes money in tally, prose through the Claude broker at a flat 500 µ$, changes at 71 µ$ and reads at 23 µ$, and no longer lists the checkout route. docs/devicebasedauth.md gives the job proof as 22 µ$. Prices were compared with src/utils/pricing.js by script; unit tests, lint, check:arch and tasklines check passed. Docs only: no new test, and browser tests were not run.
  commit 350f1ffa055791f224078b3c3c74fcc173fd4cfd
- [x] Pass the saved destination write into the JavaScript subrequest price ^js-subrequest-price needs:js,tests done:2026-12-26
  Since ^S4 one destination write covers six requests, but jsSubrequest still counts one for each (2.3 µ$ cost, 5 µ$ price). Measure it as run-cost.test.js does for HTTP runs.
  Done: An allowed JavaScript subrequest is priced at 3 µ$ (was 5) on a cost of 1.75 µ$ (was 2.3), the lowest integer price above the floor. src/durable-objects/gateway-cost.test.js counts runs with 0 to 50 requests through the real gateway code. Unit tests, lint, check:arch and price checks passed, and the jobs, site and money browser specs passed in installed Chrome. Not checked: the other browser specs, production bills, and the gateway's CPU time (5 ms is an estimate). Not deployed yet.
  commit 2fc0fc2361aed19d1b55876bbdbbd6235e8bfb58

## Backlog

- [x] SubEtha releases its diagnostics client (its ^diag-client) ^diag-ready who:subetha #external done:2026-12-27
  SubEtha's client is on its main and live, 2026-12-23.
  Finished in subetha as ^diag-client on 2026-12-23 (tasklines audit --fix)
- [-] Anything in master plan §11 that customers ask for ^B1 who:curt
  Add a task per request.
  Owner 2026-12-31 (asked in session): close it; add a task for each request instead.
- [x] One-shot, cancellable future runs for P2PMFA ^B5 done:2026-12-24
  Merged to main and deployed to production 2026-12-06 (31c2cd7): bounded UTC scheduling, prepaid cancellation, reviewed definitions/price ceilings, deterministic dispatch and recovery; [contract](docs/one-shot-runs.md), [plan](done/one_shot_runs.md). 1,330 unit/integration and 51 browser tests pass, including real Worker/Queue/alarm and cancellation; P2PMFA's four-Worker joined check passes against merged main ([acceptance](docs/acceptance/2026-12-06.md)).
  Signed run events are built (^B5-events) and go live with ^B3-events-live; P2PMFA uses status readback.
  - [x] Signed completion and failure events ^B5-events who:claude done:2026-12-24
    Issue: https://github.com/curtcox/cronly/issues/4. run.finished/run.failed are built (B3 J7); missing: a run id in the event data, and an event for runs that expire. Turning them on is ^B3-events-live.
    Event data has run_id, and a run that expires sends run.failed (outcome expired). A run refused before it starts sends nothing. Tests: src/site-event-producer.test.js. Not live until ^B3-events-live.
  - [x] Bump the cronly pin in P2PMFA ^B5-pin who:claude done:2026-12-24
    The work is in ../P2PMFA.
    Moving the pin needs a passing five-service run (docs/phase2-integration.md there) on clean checkouts of all five repos at the new pins. Not run 2026-12-24: the machine was overloaded.
    P2PMFA 59febbd pins the 2026-12-24 deployed commits; its full five-service browser check passes. It found the app refusing reminders on jobs saved since 2026-12-20, fixed in both repos ([record](docs/acceptance/2026-12-24.md)).
  Both parts done; P2PMFA's joined check passes at current commits ([record](docs/acceptance/2026-12-24.md)).
- [ ] Vendor integrations with DBA (devicebasedauth.org B12 GH4 §8.2, B17) ^B4 after:dba-vendors
  Detail and progress moved from STATUS.md: todo/dba_vendor_integrations.md
  2026-12-25: nothing left for an agent. Waits on live vendor connections: a real AI client against production, a real ai link, and DBA's operator apps (its D23, D32, D35).
  Left: check with a real AI client and a real ai link in production
- [ ] Joined accounts with DBA ^B3
  J1: balance-only `account:read`, compact `/api/dba/summary` without job scans, and read-only service token opt-in (no credential/device row).
  Normal read + DBA verification price.
  J8 discovery explicitly advertises deployed service-token support; summary errors also avoid job scans.
  Automatic production deployment is enabled (`CRONLY_DEPLOY_ENABLED=true`, 2026-12-06).
  Shared plan: `../device-based-auth/todo/joined_accounts.md`; further composite phases remain.
  J7 keys: independent optional `SITE_EVENT_KEYS` keyring, public `/.well-known/jwks.json` (empty when unset) and a fixed-issuer `run.*`/account event signer ([docs/ops/site-events.md](docs/ops/site-events.md)); the keyring is set and published; run events still need `DBA_EVENTS_KEY` (^B3-events-live).
  J7 producer: signed `events.consent` from DBA, prepaid `site_event` (53 µ$) staged in the run settlement, queued delivery with a DBA publish token (one retry); needs `DBA_EVENTS_KEY`.
  Account events `balance.deposited`, `balance.low` (below $1, re-armed at $1) and `account.link_removed` at `account_event` 71 µ$, each followed by a best-effort DBA event receipt (cache invalidation); no `account.frozen` (cronly never freezes).
  Progress log moved from STATUS.md: todo/joined_accounts_progress.md
  - [ ] Turn on cronly's site events in production (joined accounts J7) ^B3-events-live who:claude
    node scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/cronly; set DBA_EVENTS_KEY (DBA key, scope events:issue, cronly.org audience); redeploy; check https://cronly.org/.well-known/jwks.json has a key, then one consented run.finished reaches subetha. docs/ops/site-events.md
    2026-12-24: SITE_EVENT_KEYS is set and the live JWKS has its key. Left: DBA_EVENTS_KEY (not among the production environment's GitHub secrets), then the consented run.finished check. Issue 4 waits on this.
    Owner 2026-12-31 (asked in session): agents may do this, including the production secret and the deploy it needs, with the owner approving each key or setting at devicebasedauth.org. Make the key with `dba keys create` piped straight into the secret, as subetha scripts/dba-key.mjs does; never show or save it. Hand back what cannot be done that way, saying what was tried.
  Released: only ^B3-events-live is left, for Curt
- [x] Publish DBA domain proofs for cronly-operated hostnames through REST ^dba-domain-proof needs:js,docs,tests who:claude done:2026-12-18
  Provide operator-authorized REST operations to publish, inspect and remove a DBA proof at /.well-known/devicebasedauth.json on configured cronly hostnames. Bind permissions to the exact hostname and environment so staging credentials cannot publish on production. Evaluate a thin MCP wrapper using the same authorization. Coordinate the contract with curtcox/device-based-auth ^dba-domain-proof.
  Update OpenAPI, the API reference, docs/devicebasedauth.md and the deployment runbook, plus MCP tool docs if exposed. Add an executable DBA verification example and tests for unauthorized writes, host isolation, idempotent retries and cleanup.
  Operator PUT/GET/DELETE publisher + public well-known document; unit tests pass, and DBA's joined check verified REST and MCP publish/cleanup on the local Worker
- [x] Decide the privacy policy paragraph on problem reports ^problem-reports-privacy who:curt done:2026-12-29
  Policy changes need the owner’s approval (docs/ops/launch.md), so only docs/pages/problem-reports.md discloses reports today. Proposed before turning them on: "If you choose to send a problem report, it goes to us through SubEtha, encrypted so that only we can read it. You see its contents first. It holds the steps, errors and request IDs the workspace recorded and what you write, never your secrets, variables or run data unless you type them, and is deleted after the number of days shown."
  Curt chose “Approve that wording and a link to the report guide.” The exact approved paragraph is recorded under ^problem-reports-privacy-copy.
- [ ] Honor DBA named address, area and hours lists in cronly grants ^dba-named-lists needs:js,decide
  Grants naming a list refuse today. The vendored verifier can fetch them; each check then costs fetches that dbaVerification's price must cover.
- [ ] devicebasedauth.org registers with GitHub, Microsoft and Google (its ^D23, ^D32 and ^D35) ^dba-vendors who:dba #external
- [x] Add the approved problem-report disclosure to the privacy policy ^problem-reports-privacy-copy who:claude needs:docs after:problem-reports-privacy done:2026-12-31
  Approved wording: “If you choose to send a problem report, you can review it first. It may include browser details, recent steps, error and request IDs, limited information about a failed run you viewed, and what you write. The report is encrypted on your device for the people who run the deployment and sent through SubEtha. The dialog shows how long the report is kept.” Link to the guide in docs/pages/problem-reports.md.
  Done: Done 2026-12-31; see commit ac8b6f4.

## Ecosystem principles

One task per declared deviation's plan (AGENTS.md, "Deviations"). When a task is done, remove
its deviation from AGENTS.md in the same commit. Plans that finish an existing task are its
parts: `^privacy-tally` (L3), `^loss-budget` and `^billing-alerts` (L12), `^invoice-reconcile` (S3).

- [ ] Reserve model and a dated price review log ^reserves
  §4.3.3, §4.3.4, §4.3.5. There is no reserve target, no published books and no record of a price review.
  - [x] Decide a reserve model, excluding user balances ^reserve-model needs:js,docs who:claude done:2026-12-20
    Owner 2026-12-16 (asked in session): DBA's model: 12 months of own fixed costs, prepaid obligations and one year's loss budget; chargebacks stay in tally; never user balances. Left: compute and publish the target
    Implemented DBA-style reserve target ($311.20 before revenue: $11.20 domain + prepaid obligations + $0 chargebacks + $300 loss budget, never user balances) and public books (GET /api/books, /books.html, SafetyDO monthly totals, docs/business/reserve.md, docs/business/reviews.md). Evidence: docs/acceptance/2026-12-20.md.
  - [ ] Keep a dated review log ^review-log who:claude after:reserve-model start:2027-01-25
    Owner 2026-12-31 (asked in session): agents do the monthly bookkeeping from one bill the owner downloads (tally ^monthly-bills, from 2027-01-25). Ask the owner before any price changes. Never commit the bill itself.
- [x] Set the DBA_DOMAIN_PROOF_KEY deploy secret (random base64url, 32-128 chars, one per environment) ^domain-proof-secret who:curt needs:secrets,ops after:dba-domain-proof done:2026-12-31
  Owner 2026-12-31 (asked in session): tick it. DBA_DOMAIN_PROOF_KEY has been in the production GitHub secrets since 2026-12-18.
- [x] Audit the principle sections AGENTS.md lists as not yet audited ^principles-audit needs:js,docs who:claude done:2026-12-25
  §3.3.2, §3.3.4, §4.1.3, §4.1.4, §4.3.2, §8.3.3, §8.3.4, §10.2 and §11. A deviation found needs the owner's approval before AGENTS.md declares it.
  All nine sections audited, clear gaps fixed with tests; open questions in ^rent-decision. Evidence: docs/acceptance/2026-12-25.md
- [x] Decide whether stored records and definitions pay rent, and whether the runtime needs an adapter ^rent-decision needs:decide who:curt done:2026-12-29
  §4.1.4, §3.3.2. Numbers and findings: docs/acceptance/2026-12-25.md. An approved deviation goes in AGENTS.md
  Owner 2026-12-25 (asked in session): definitions go to hashbin (^hashbin-storage). Left: approve keeping receipts and audit rows without rent, and the missing runtime adapter, as deviations
  Curt chose “Keep receipts and audit rows in cronly without a storage charge.” The runtime adapter is a separate open decision.
  Curt chose “Approve the Cloudflare runtime exception until there is a second runtime to support.” Both approved exceptions are recorded in AGENTS.md.
- [x] hashbin charges its new upload price, without the 1¢ minimum ^hashbin-price done:2026-12-25
  The work is `^upload-price` in ../hashbin.org.
  Live: 465 µ$ an upload plus 28,500 µ$ a GB-month, no minimum. One saved change would add 788 µ$ for 5 KB of definitions (todo/hashbin_storage.md).
- [ ] Store all definitions on hashbin and rebill its charge ^hashbin-storage needs:js,tests who:claude after:hashbin-price
  §4.1.4. Owner 2026-12-25 (asked in session): all definitions; cronly pays and rebills; receipts and audit rows stay here. Plan: todo/hashbin_storage.md
  - [ ] Fund a hashbin account for cronly and set the HASHBIN_API_KEY deploy secret ^hashbin-account who:claude
    The key needs content:write and downloads:spend, plus a download budget on the account and the key: reads of these files are paid by the reader.
    Owner 2026-12-31 (asked in session): agents may finish this, with the owner signing in or approving each step and making any new token personally. It shares the $25 total agreed for live checks, from credit already there; never add money. Give the key a spending limit.
  - [x] Approve naming hashbin.org in the privacy page ^hashbin-privacy who:curt needs:decide done:2026-12-29
    Curt chose “Approve naming hashbin.org and explaining encrypted definition storage when the feature ships.”
  hashbin now sells the upload this needs (include_downloads=false, 76 µ$ plus storage). One saved change would add 154 µ$ for 5 KB; reading a file back costs up to 129 µ$ and needs a payer (see the plan).
  The privacy page may name hashbin.org. During rollout, match the wording on encryption, key custody, and retention to the shipped implementation.
