# cronly: work: archive

Finished tasks moved from [TASKS.md](TASKS.md) by `tasklines archive`. Their names are not reused there.

## Decisions

- [x] Operating entity and provider accounts ^D1
  Same LLC and Cloudflare account as hashbin; separate Stripe product and Clerk application (2026-11-15).
- [x] JavaScript sandbox ^D2
  Dynamic Worker Loader; native CPU/subrequest limits verified on Cloudflare 2026-11-16.
  Master plan §3.4.
- [x] Minimum deposit ^D4
  $5, card payment cost itemized on top (hashbin L20 wording).
  Superseded 2026-12-09: money is added in tally (L3).
- [x] API reads billed, web UI reads free and rate-limited ^D5
  Reads 23 µ$ + 2 µ$ per job scanned for aggregate history.
  Upward corrections needed to pass price floors are pre-approved.
- [x] Starting prices ^D6
  Approved 2026-11-15, adjusted upward to pass floors; current prices in `docs/business/pricing.md`.
  Recalibrate from real bills (S3).

## Launch blockers

- [x] Scaffold: wrangler (prod + local), Vitest, ESLint, `dev:local`, CI, `/health` ^L1
  Master plan §10.
- [x] Accounts and auth: Clerk sessions, Clerk webhook → AccountDO, scoped API keys with daily caps, `API_ROUTES` access test ^L2
  Billed key creation/revocation replay their original responses. §4.1.
- [x] Definitions: variables, AES-GCM write-only secrets, HTTP actions, templates, change billing, audit log, dry run, idempotency ^L4
  §2, §3.3, §4.2.
- [x] Scheduler: jobs, croner, JobDO alarms, run queue, HTTP executor, redaction, settlement, pause on refusal, policies, budget windows ^L5
  Retries, missed/overlap policies, budgets, refusal pauses and crash/redelivery recovery (no repeated external call or charge) are tested; real local Worker/Queue path verified.
  Live manual and scheduled HTTP 200 runs each settled once at 79 µ$ on 2026-11-29; hourly job enabled.
  [Acceptance](docs/acceptance/2026-11-29.md). §3, §3.1, §2.3.
- [x] Runs, costs, upcoming, projection APIs; retention pruning ^L6
  Stable run cursors, NDJSON export, permanent UTC cost aggregates, cron/DST projections. §4.3, §6, §7.
- [x] Triggers: run now, trigger tokens, `/hook/*`, per-token rate limits, CORS, `{{input.*}}` ^L7
  Input validated before dispatch; webhook retries reuse one rate attempt; hook-only CORS. §4.1.
- [x] Web UI with balance + runway header on every signed-in page; Playwright tests ^L8
  Every §5 page, review/quote dialogs before every paid action, itemized Stripe card-payment review, run/cost/transaction paging, job budgets and pause reasons, mobile layout.
  Specs in `tests/`; production deposit, action/job saves, run review, scheduled execution and ledger reconciliation verified 2026-11-29.
- [x] Agent surface: OpenAPI + drift test, `llms.txt`, agent docs, MCP server, `/api/config`, browser snippet ^L11
  §4.4, §4.5.
- [x] Terms of Service and Privacy Policy ^L13
  Owner approved proceeding with the service-specific policies, supplied all operator facts and approved Missouri law/local courts.
  Policies effective 2026-11-28, with pinned operator provenance, mandatory-rights wording and current device-sign-in disclosure.
  [Acceptance](docs/acceptance/2026-11-28.md).
- [x] Unblock the first DBA account link after moving money to tally ^first-dba-link needs:js who:claude done:2026-12-13
  Owner approved the fix and production deployment on 2026-12-13. Existing start billing requires a payer identity that only link completion can establish.
  First links identify the payer through OIDC and charge 100 µ$ atomically before activation; failed funding/outages cannot activate. Existing payer links stay prepaid. Owner-approved bootstrap exception documented; approval windows default to 15 minutes and support 96 hours. Validation: 1296 unit tests, 40 existing browser tests and the added billing/window browser regression; lint and strict task checks.

## Soon after launch

- [x] Secret master-key rotation (versioned keys, re-encrypt) ^S1
  Versioned `SECRETS_KEYRING`, resumable held rotation, scoped CLI.
  [Procedure](docs/ops/secret-rotation.md). §3.3.
- [x] Prose through DBA's Claude broker: account prose access (approved dba:models:invoke credential), flat 500 µ$ fee, no operator key (DBA B13 AN8) ^prose-broker who:claude done:2026-12-14
  Prose calls DBA's Claude broker with each account's approved prose credential (POST /api/prose/access, finish, renew, DELETE); flat 500 µ$ fee; ANTHROPIC_API_KEY removed; vitest 1305/1305, Playwright prose 8/8 (2026-12-14)

## Backlog

- [x] "Report a problem": send a diagnostic log through SubEtha ^diagnostics needs:tests who:claude after:diag-ready done:2026-12-23
  Owner decisions 2026-12-22. An app sends a log only when the person agrees: they press "Report a problem", or accept the offer made after an error. They see exactly what will be sent first. Tokens, keys and message contents are always removed. Reports are encrypted on the sender's device; only the topic's owner, and agents the owner gives a read-only key, can read them. Everyone can report, signed in or not. An unpaid user can send 5 reports an hour and 20 a day from one device; a report sent in parts counts once.
  Use SubEtha's diagnostics client, with this app's topic in its configuration (none in a fork until its owner sets one), and record this app's own steps and errors. Cover sign-in, jobs that fail and their request ids, and the CLI. Never record secrets, variables or a job's inputs and output unless the person adds them. Test that reporting works signed out, that planted secrets are removed, and that nothing is sent without agreement. Disclose it where the app says what it sends.
  Claimed with --force: ^diag-ready is external and still open in this list, but SubEtha's client is on its main and served at https://subetha.us/sdk/v0.1.0/reports.js.
  Workspace button, offers after faults and failed sign-ins, and the terminal script (--report, or an offer after a fault), with the vendored SubEtha client pinned by hash. Off until PROBLEM_REPORTS is set: the owner still has to run `subetha reports init @you/cronly-reports` and put the topic, key and days in the repository variable CRONLY_PROBLEM_REPORTS (docs/pages/problem-reports.md). Evidence: src/services/problem-reports.test.js, scripts/report-problem.test.js, tests/problem-reports.spec.js (signed out, planted secrets absent from the opened report, nothing requested before Send, no topic no button); 1,402 unit and 46 browser tests on 2026-12-23.
- [x] Work down the file size ratchet ^B2
  Per-type limits enforced by the pre-push hook, unit tests and CI (`scripts/check-file-sizes.mjs`); baseline is empty.
- [x] Update vendored tally client to client-v0.1.1 ^tally-client-0-1-1 needs:js who:claude done:2026-12-13
  Synced the five exact client-v0.1.1 files and pinned their hashes in a test. 1297 unit tests, 41 browser checks, 24 portable vectors, lint and size checks pass. Deployment tracked by tally client-0-1-1-rollout.
- [x] Publish a dba-docs/1 docs manifest and search index for DBA's federated docs (DBA B18 DX6, todo in ../device-based-auth/todo/interactive_docs.md) ^docs-manifest who:claude done:2026-12-14
  frontend/docs/manifest.json (dba-docs/1, sharded by kind; kit v1.0.7 vendored by sync-docs-kit) + search-index.json: 74 operations, 16 prices, 14 MCP tools, 199 error codes collected from ApiError/assert calls, 8 concepts (docs/concepts), 2 guide pages; generated /docs/api/ and /docs/concepts/ pages, federated search on /docs/; CORS in _headers; scripts/docs/build-docs.test.js (drift, validity, coverage). Left: cronly's move to Markdown (plan Q5) and wave-1 examples, which need DBA's example harness
- [x] Keep constants and per-operation rules in one declarative place (architecture review 2026-12-20) ^arch done:2026-12-20
  Each operation, route and DO operation is defined once in a table that tests read; call sites never repeat its rules. The review found drift already (^max-run-price).
  - [x] Compute a job's max run price in one place, and stop storing it ^max-run-price needs:js who:claude done:2026-12-20
    Bug: services/definitions.js:71 prices without unattended:true, durable-objects/definitions.js:19 with it, so DBA-created jobs differ by dbaUnattendedCheck (11 µ$) between validation and reads. The derived field is then deleted by hand in services/config.js:19 and api/prose.js:20. Derive it in one function on read only.
    Derive current maxima for reads with the unattended DBA fee. New job and scheduler writes omit the derived field; legacy jobs and prepaid holds remain readable. Evidence: docs/acceptance/2026-12-20.md.
  - [x] One operation registry for cost, price, surcharges and quoting ^op-registry needs:js who:claude done:2026-12-20
    operationCost() and operationPrice() branch on the same ops in parallel if-chains; surcharge op lists are repeated in pricing.js:12-13, cost-policy.js:51, index.js:155,158,166. One entry per op; price, worstCaseCost, /api/quote, /api/public/config and the floor test read it. Prepares ^price-generator.
    Centralized operation cost, price, surcharge, quote and public cost rules. Floors cover all registered operations; 49,050 cases match the prior rates exactly. Evidence: docs/acceptance/2026-12-20.md.
  - [x] One metered helper for quote, dry run, hold and charge ^metered-helper needs:js after:op-registry who:claude done:2026-12-20
    About 30 sites call price(op), check dry_run and call charge() by hand (account-do.js, job-credentials.js, dba-account.js, prose-access.js, one-shots.js, ...). Add metered(tx, op, args, work) and a test that charge() is called only from it and the ledger.
    Registry-backed metered helper handles quotes, prepaid holds, immediate charges and dry runs. Existing receipt kinds and settlement paths are preserved, and a test restricts raw charge access. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Routes point at handler functions; remove the handle() switch ^route-handlers needs:js who:claude done:2026-12-20
    index.js handle() lists every API_ROUTES handler name a second time; inline handlers (quote, public-config, dev-deposit, site-discovery) move to modules.
    All 81 routes dispatch their declared functions after access checks. Removed the Worker handler switch and moved inline endpoints into API modules. OpenAPI is unchanged. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Declared Durable Object operation maps with a checked RPC client ^do-ops needs:js who:claude done:2026-12-20
    About 84 bare operation strings go through rpc(); account-do.js dispatches 43 cases in a switch. Declare name -> handler per DO and derive the caller's names from it, so a typo fails a test.
    Five Durable Object maps declare all 115 existing JSON RPC operations. Migrated 170 production call sites to a client and source test that share those maps. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Declare which layers may import which, and fix the violations ^layering needs:js,docs who:claude done:2026-12-20
    src/api and src/auth import src/durable-objects 68 times. Write the allowed graph (api/auth -> services -> durable-objects -> utils, or as decided) in AGENTS.md.
    Documented the allowed production import graph, separated the RPC wire contract from server code, and moved shared helpers and storage code to their owning layers. The audit found zero violations across 505 imports. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Split dense files and lines instead of packing them under the size limit ^dense-code needs:js who:claude done:2026-12-20
    74 non-vendor lines are over 300 characters; index.js (25.8 KiB) and job-do.js (30.8 KiB) near the 32 KiB limit.
    Split dense Worker/DO/OpenAPI/MCP/frontend modules and reduced non-vendor JS lines over 300 chars from 74 to 0. Verified 1336 unit + 42 browser tests, lint, file sizes. Evidence: docs/acceptance/2026-12-20.md.
  - [x] AGENTS.md: new per-operation rules go into the registry, never a call site ^arch-rules needs:docs after:op-registry,metered-helper who:claude done:2026-12-20
    AGENTS.md directs contributors to the operation registry and shared quote and metering helpers. Evidence: docs/acceptance/2026-12-20.md.
  All eight architecture-review tasks completed; constants, routes, DO RPCs, metering, layers and dense files are now declarative and split. Evidence: docs/acceptance/2026-12-20.md.
- [x] Tools in the build and release process that flag duplication and boundary bypasses ^arch-tools done:2026-12-20
  Each tool runs in npm test or npm run lint (and so before deploy in .github/workflows/deploy.yml), with a baseline that may only shrink, as check-file-sizes does.
  - [x] Survey tools that would have flagged the 2026-12-20 review findings ^tool-survey needs:js who:claude done:2026-12-20
    Try each on the current tree and record what it finds against ^arch's findings: jscpd (duplication), dependency-cruiser (layers), ESLint rules (max-len, complexity, max-statements-per-line, no-restricted-syntax), tsc --checkJs with JSDoc types, knip (dead code), semgrep or repo tests for custom rules. Pick the ones worth their noise.
    Evaluated jscpd, dependency-cruiser vs AST layer check, ESLint density/complexity rules, tsc --checkJs, knip, and semgrep vs Vitest arch tests; recorded findings and selections in docs/ops/tool-survey-2026-12-20.md.
  - [x] Duplicate-code detection in CI ^tool-duplication needs:js after:tool-survey who:claude done:2026-12-20
    Added jscpd + scripts/check-duplication.mjs with shrinking baseline (6 pairs, 47 lines / 0.33%) wired into ci.yml and npm test (scripts/check-duplication.test.js). Evidence: docs/acceptance/2026-12-20.md.
  - [x] Enforce the declared import layers in CI ^tool-layers needs:js after:tool-survey,layering who:claude done:2026-12-20
    Added AST import-layer and cycle checker (scripts/check-layers.mjs + test) enforcing AGENTS.md layers across 156 production modules / 607 imports with 0 cycles; wired into ci.yml and npm test. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Stricter ESLint rules for density, complexity and repeated literals ^tool-lint needs:js after:tool-survey who:claude done:2026-12-20
    e.g. max-len, max-statements-per-line, complexity, and no-restricted-syntax for inline op-name arrays outside the registry.
    Added hard ESLint max-len (300) and inline op-name array rules in .eslintrc.cjs plus shrinking-baseline ratchet (max-len 160, max-statements-per-line 1, complexity 15) in scripts/check-lint-ratchet.mjs and npm test. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Type-check JSDoc so operation and RPC names are checked ^tool-types needs:js after:tool-survey who:claude done:2026-12-20
    tsc --noEmit --checkJs with string-literal union types for op names (^op-registry) and DO operations (^do-ops).
    Added typescript + tsconfig.json + JSDoc literal unions for OperationName and RpcBinding/RpcOperation<B> + scripts/check-types.mjs (0 first-party errors; negative probe test verifies bad op/RPC names fail). Wired into ci.yml and npm test. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Architecture tests for this repo's own rules ^tool-arch-tests needs:js,tests after:tool-survey who:claude done:2026-12-20
    Like the API_ROUTES test: charge() only via the metered helper, price/op literals only in the registry, no derived money fields stored. Semgrep or Vitest source scans.
    Added src/architecture.test.js enforcing no stored derived money fields (max_run_microdollars), single-home policy tables, no multi-op billing switches outside operation-registry.js, restricted raw reserve() imports, and no route-handler switch in src/index.js, with negative tests. Evidence: docs/acceptance/2026-12-20.md.
  - [x] Run the new checks before deploy and report their trend ^tool-release-gate needs:js after:tool-duplication,tool-layers,tool-lint,tool-types,tool-arch-tests who:claude done:2026-12-20
    deploy.yml gates on them; a scheduled job reports duplication and baseline counts so drift shows up between reviews.
    Added npm run check:arch gating ci.yml and deploy.yml, plus scripts/report-arch-trend.mjs and weekly .github/workflows/arch-trend.yml reporting duplication and baseline trends. Evidence: docs/acceptance/2026-12-20.md.
  All seven build/release architecture guardrails implemented and enforced in ci.yml, deploy.yml, npm test, and scheduled arch-trend.yml. Evidence: docs/acceptance/2026-12-20.md.
- [x] Work down the duplication baseline to zero ^debt-duplication needs:js who:claude done:2026-12-21
  Eliminated all 7 duplicate-code clones across 6 pairs; scripts/duplication-baseline.json is now empty (0 clones, 0.00%). Verified 1,389 unit tests, lint, and check:arch.
- [x] Work down the ESLint complexity ratchet (complexity <= 15) to zero ^debt-complexity needs:js who:claude done:2026-12-21
  Refactored all 45 complexity > 15 functions across 39 files down to complexity <= 15 (complexity=0 in scripts/lint-baseline.json; max-len 373->228, max-statements-per-line 346->254). Verified 1,389 unit tests, lint, and check:arch.
- [x] Work down the ESLint density and line-length ratchet (max-statements-per-line and max-len) ^debt-density needs:js who:claude done:2026-12-21
  Cleaned all remaining max-len (160) and max-statements-per-line (1) violations across 100 files; scripts/lint-baseline.json is now empty (complexity=0, max-len=0, max-statements-per-line=0 across 156 files). Verified 1,389 unit tests, lint, and check:arch.
- [x] Create or link the account from a terminal, with the owner's approval at DBA ^dba-account-terminal needs:js,docs,tests,decide who:claude done:2026-12-21
  An owner who sets up from a terminal or an agent can make jobs with a DBA device credential, but must first open a browser once: `POST /api/auth/dba/start` and `POST /api/dba/link/start` both end in an OIDC redirect, and until then credentials get `403 account_not_linked` and DBA's shared balances answer with the link address. Proposal: let a `cronly:account` credential create the `dba_<acct>` account, or link it, through the online DBA step-up approval that already guards `ACCOUNT_SESSION` routes, with the first-link charge as today; or offer a device-code start for the CLI. Docs: docs/devicebasedauth.md "Using one" step 1. needs:decide because it changes how a payer is first identified (^first-dba-link).
  Curt approved the signed terminal loopback flow for production on 2026-12-21. DBA still approves the existing OIDC authorization; linking keeps its existing account authentication and billing.
  Added an optional signed loopback handoff and Node terminal helper for the existing OIDC sign-in and link flows. Verified 1,392 tests, lint, architecture, and generated API docs.
- [x] Job credentials for any registered DBA audience, not only the listed services ^job-audiences needs:js,docs,tests who:claude done:2026-12-24
  Issue: https://github.com/curtcox/cronly/issues/5
  Any audience registered at DBA except cronly.org, tally and hosts cronly never calls; its namespace is read from DBA before charging. Tests: src/services/job-identity.test.js, src/executor/job-http.test.js, tests/job-access.spec.js. Not tried against a real third-party site: no todospace instance is deployed.
- [x] Bring dependencies up to date and clear the open security alerts ^debt-deps who:claude done:2026-12-24
  Done: wrangler, vitest, eslint 10 (flat config), cronstrue, all advisories. Left: @clerk/backend 3; croner 11 needs the owner's decision (it drops '5/15 * * * *' unless sloppyRanges is set, and moves fires on DST-change days); Playwright 1.66 is not urgent.
  All advisories cleared; wrangler, vitest, ESLint 10, cronstrue and Clerk 3 are in. croner is ^croner-11; Playwright 1.57 still works and was left.
- [x] Remove exports that nothing uses ^debt-dead-code who:claude done:2026-12-24
  Removed tokenCost, costGroups and jobIdentityMetadata; nothing but tests used them.
- [x] Work the lint baseline back down to zero ^debt-lint-eslint10 needs:js who:claude done:2026-12-24
  ESLint 10 also counts ?. and default parameters as complexity, and .mjs scripts are checked for the first time; scripts/lint-baseline.json holds what that found (2026-12-24).
  scripts/lint-baseline.json is empty again; the docs build is byte-identical.
- [x] Decide whether to move croner from 9 to 11 ^croner-11 who:curt needs:decide done:2026-12-24
  croner decides when paid runs fire. Compared 2026-12-24 over 544 expressions: 11 fixes 5L (9 fires every Friday, not the last) and ?, but rejects 5/15 * * * * by default and moves fires on clock-change days. Before moving, check saved jobs for affected expressions.
  Owner 2026-12-24 (asked in session): move to 11. Runs with sloppyRanges (5/15 still valid) and fixedTimeRule no-wildcard (listed times run once when clocks go back); src/services/cron.test.js pins the firing times. Of 4,020 expressions 9 accepted, 11 refuses none. A saved cron using ? now means *, not a fixed value picked at load.
  Moved to croner 11.2.1.
- [x] Update the vendored tally client to client-v0.1.2 ^tally-client-0-1-2 needs:js who:claude done:2026-12-24
  0.1.1 counts an in-flight settlement twice if a refresh or lease renewal lands before tally answers, so allowance reads low and a run could be refused with 402. Nothing is charged twice.
  client-v0.1.2 synced and pinned; 1,421 unit tests, lint and check:arch pass.
- [x] Check src/ for null and undefined mistakes (strictNullChecks, noImplicitReturns) ^debt-null-checks needs:js who:claude done:2026-12-24
  tsc runs non-strict; turning these on finds 63 first-party errors (2026-12-24).
  strictNullChecks, noImplicitReturns and noUnusedParameters are on in tsconfig.json; assert() narrows types; no first-party errors. No live bug was among them.
- [x] Type-check scripts/ and frontend/js as src/ is ^debt-types-scope needs:js who:claude done:2026-12-24
  check:types covers only src/. The rest has about 25 first-party errors (2026-12-24).
  check:types now also covers scripts/, spec/, test-utils/ and frontend/js (tsconfig.tools.json, tsconfig.frontend.json); no first-party errors. A missing project config fails the check.
- [x] Refresh the vendored DBA verifier ^dba-verify-refresh needs:js,tests who:claude done:2026-12-24
  Ours is 5a63cad; upstream has named lists, polygon areas, server net rules and grantors, which this copy does not know. Check what new constraints may fetch, since verification cost is priced.
  Vendored copy is DBA 17982ee1 (verify 0.3.1). No new fetches: named lists, roles and routes stay unread and refuse. account.changed webhooks are now accepted instead of refused with 400.
- [x] Remove the retry outbox and completion republish that nothing has written since 2026-11-23 ^debt-legacy-outbox needs:js who:claude done:2026-12-24
  Removed; a finished run's redelivery is now just acknowledged. Rows older than the change are past the 30-day retention and Queues' 14 days.

## Ecosystem principles

- [x] Bring the change and DBA link start prices under the ceiling, or list why not ^sku-ceiling needs:js who:claude done:2026-12-20
  §4.2.2. "Change" is 100 µ$ against 20 µ$ (about 78%), and DBA link start is 100 µ$ against 35 µ$ (about 62%), with no reason listed (docs/business/pricing.md).
  Plan: lower "change" toward its floor or list it as an abuse deterrent, and price link start on its own.
  Owner 2026-12-16 (asked in session): lower both under the 50% ceiling, each priced on its own worst case, including the failed-authentication costs "change" absorbs
  Lowered change/secret_rotation to 71 µ$ (on 42 µ$ absorbed worst case), gave dba_link its own 59 µ$ price (35 µ$ worst case) and one_shot its own 58 µ$ price + DBA surcharge (34 µ$ worst case); added 50% ceiling test in pricing.test.js and narrowed AGENTS.md §4.2.2 deviation to prose. Evidence: docs/acceptance/2026-12-20.md.
- [x] Let a DBA identity create the account and reach every account route, with reads priced the same for every session ^dba-only-accounts who:claude done:2026-12-21
  §9.2, §4.2.3a. Accounts are created only through Clerk; export, close, API keys and DBA link are ACCOUNT_SESSION only; device reads cost 28 µ$ while Clerk-session reads are free.
  Owner decision 2026-12-09: cronly works with DBA alone, without Clerk.
  Added DBA OIDC sign-in (POST /api/auth/dba/start, finish, /api/auth/logout) issuing revocable crs_ ACCOUNT_SESSION tokens without Clerk, online-gated cronly:account step-up, and unified session read pricing (single-object reads free for all sessions; unfiltered GET /api/runs metered for all sessions); updated workspace UI, docs, and AGENTS.md. Evidence: docs/acceptance/2026-12-20.md.
- [x] Quantify fixed costs and recover them through tally's top-up fee (tally task topup-fee) ^fixed-costs needs:decide who:curt done:2026-12-16
  §4.2.2a. Fixed costs are named but not quantified, and nothing says how they are recovered (docs/business/pricing.md).
  Owner approved 2026-12-16 (asked in session): no price change. Own fixed cost is the domain, $11.20 a year; tally's top-up fee (5%, at most $5) recovers it and is live. docs/business/pricing.md; deviation removed.
- [x] Meter the unmetered operations, or document why a fixed charge is cheaper ^unmetered-ops who:claude done:2026-12-20
  §4.1.2. Web-session reads, cron explain, quotes, dry runs, and DBA link finish and unlink are unmetered ("Bounded fixed operating cost") with no documented cost comparison.
  Owner approved a bounded first-link bootstrap exception on 2026-12-13: identify the payer through OIDC, then charge and activate atomically; failed or abandoned first links are free. Include these bounded authentication costs in the comparison.
  Added src/utils/free-paths.js and measured src/free-paths.test.js comparing every unmetered path and the bounded §4.1.3 first-link bootstrap against cronly metering cost (3.15 µ$); synced table into docs/business/pricing.md and cleared AGENTS.md §4.1.2 deviation. Evidence: docs/acceptance/2026-12-20.md.
- [x] Generate prices from the cost model, with a ceiling warning ^price-generator who:claude done:2026-12-20
  §4.2.3. Prices are hand-set "approved launch defaults, corrected upward". The CI floor test exists (src/utils/pricing.test.js); nothing warns above the ceiling.
  Generated pricing/prices.json from cost model via scripts/generate-prices.mjs, published labeled GET /api/prices (PRICES_OPERATOR/PRICES_PLATFORM), added scripts/check-price-ceiling.mjs CI warning, and cleared AGENTS.md §4.2.3 deviation. Evidence: docs/acceptance/2026-12-20.md.
- [x] Serve the SDK at exact-version paths and pin the released hash in a test ^sdk-versions who:claude done:2026-12-20
  §8.3.2. The only versioned path is the major-only /sdk/v1/cronly.js, and npm run docs:generate rewrites its SRI for whatever bytes are there. Plan: /sdk/v1.0.0/.
  Published an exact 1.0.0 path with pinned SRI, preserved existing SDK URLs, and removed SRI rewriting from docs generation. Local evidence: docs/acceptance/2026-12-20.md.
- [x] Protocol spec with conformance vectors, and a fork and self-host guide ^protocol-spec done:2026-12-20
  §3.3.1, §3.3.3. There is only the generated frontend/openapi.json; docs/ops/launch.md is the owner's runbook, not a self-hosting guide.
  - [x] Add spec/ with vectors for actions, triggers, quotes and holds ^spec-vectors who:claude done:2026-12-20
    Added spec/protocol.md, implementation-neutral spec/run-vectors.mjs, four cronly-http-v1 suites (actions, triggers, quotes, holds), spec/run-vectors.test.js in npm test, and scripts/check-conformance.mjs (npm run test:conformance). Evidence: docs/acceptance/2026-12-20.md.
  - [x] Write a fork and self-host guide ^self-host-guide who:claude done:2026-12-20
    Added docs/ops/self-hosting.md, linked spec/ and self-hosting guide from README.md, and aligned check-conformance default origin to localhost:8787. Evidence: docs/acceptance/2026-12-20.md.
  Completed ^spec-vectors (spec/protocol.md, spec/run-vectors.mjs, 4 suites, npm run test:conformance) and ^self-host-guide (docs/ops/self-hosting.md); cleared AGENTS.md §3.3.1/§3.3.3 deviation. Evidence: docs/acceptance/2026-12-20.md.
- [x] Docs second pass: kit v1.0.8, docs_search, llms docs, Markdown pages, reference links, cross-site links (DBA ^sibling-docs-second) ^docs-second who:claude done:2026-12-15
  kit v1.0.8 vendored; docs_search on /mcp (free, src/services/docs-mcp.js); docs/pages/{index,agents}.md render to the same /docs/*.html; route mentions link into /docs/api/operations.html; docs/site-manifests/ resolves dba:/hashbin:/subetha: ids (unknown ones fail the build); frontend/llms-docs.txt + llms-docs-index.txt linked from llms.txt; 1318 tests
  Examples: docs/examples/<slug>/ publish through the kit's node/examples.mjs (kit v1.0.10); first is jobs-and-account, recorded on DBA's joined stack; pages are static until the docs runner is enabled
- [x] Publish the DBA audience setup file for one-click registration ^audience-setup needs:js,docs,tests who:claude done:2026-12-18
  GET /.well-known/dba-audience.json (src/api/audience-setup.js); DBA_AUDIENCE_ACCOUNTS names the owner; docs/devicebasedauth.md; unit suite passes
