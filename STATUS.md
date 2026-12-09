# cronly Project Status

**This file is the single source of truth for project status.** If another document
disagrees with it, this file wins and the other document is stale.

- **Last audited:** 2026-12-09 (money moved to tally, the shared ledger; L3)
- **Production:** https://cronly.org is live, prelaunch. Last verified release: `cee0340`
  (automatic deployment from a push to main, 2026-12-06). Public checks, Clerk sign-in
  and itemized live Stripe Checkout pass; the real $5 deposit is credited and paid
  manual and scheduled HTTP runs succeeded.
  Six SQLite Durable Object namespaces and the `cronly-runs` queue are deployed. Payments
  (`CRONLY_LAUNCH_APPROVED`) are enabled with the owner's explicit approval. Automatic
  deployments (`CRONLY_DEPLOY_ENABLED`) are enabled with owner approval and verified
  end to end (2026-12-06); customer JavaScript (`CRONLY_JS_LIVE_ACCEPTED`) is off;
  prose returns 503 because no Anthropic key is set.
- **Money moved to tally (2026-12-09).** cronly no longer takes deposits or talks to Stripe.
  Users' money and cronly allowances live in tally (`../tally`); cronly meters each charge
  against a local lease and settles in batches (L3). Until tally is deployed and the `TALLY_KEY`
  secret is set, every paid operation in production answers 503 `ledger_unavailable` (owner
  accepted this outage; there were no real balances to move).
- **Overall:** all launch code is implemented and tested on main. What remains is owner work:
  remaining live service acceptance, the prose eval and edge protection. The owner's
  Clerk sign-in, Stripe fulfillment and manual/scheduled HTTP execution were verified
  on 2026-11-29; L13 is approved. The `production-check` job remains enabled hourly.

Design: [`todo/master_plan.md`](todo/master_plan.md). Prices: [`docs/business/pricing.md`](docs/business/pricing.md).
Deployment and acceptance steps: [`docs/ops/launch.md`](docs/ops/launch.md).

---

## How this file works

| Symbol | Meaning |
|--------|---------|
| ✅ | Done and verified |
| 🚧 | In progress |
| 🟨 | Implemented; live acceptance or an owner step remains (see notes) |
| ⬜ | Not started |
| ❓ | Needs a decision or information from the project owner |

**Owner** says who can move an item forward:

- `code` — can be done entirely in this repo (by a contributor or an agent)
- `ops` — needs dashboard or credential access (Cloudflare, Clerk, Stripe, Anthropic, DNS); project owner only
- `legal` — needs legal input or a decision only the owner can make

**Rules for keeping it current**

1. A change that finishes, starts, or discovers an item updates its row here **in the same commit**.
2. Each row has a stable ID (`D…` decision, `L…` launch blocker, `S…` soon after launch,
   `B…` backlog). Reference IDs in commits (e.g. `L5: pause jobs on insufficient balance`).
3. Rows say what is true now and what is left. History is in git; evidence goes in
   [`docs/acceptance/`](docs/acceptance/README.md).
4. Detailed design lives in `todo/<plan>.md`. When a plan is fully done, `git mv` it to `done/`
   and update its row here.

---

## Decisions

| ID | Decision | Owner | Status | Outcome / remaining |
|----|----------|-------|--------|---------------------|
| D1 | Operating entity and provider accounts | legal/ops | ✅ | Same LLC and Cloudflare account as hashbin; separate Stripe product and Clerk application (2026-11-15). |
| D2 | JavaScript sandbox | code/ops | ✅ | Dynamic Worker Loader; native CPU/subrequest limits verified on Cloudflare 2026-11-16. Master plan §3.4. |
| D3 | Prose model: `claude-opus-5-5` or `claude-haiku-5-5` | owner | 🟨 | Opus is the approved default. Final choice per endpoint after the owner runs the 100-case eval on both (L9). One constant in `src/utils/llm-policy.js`. |
| D4 | Minimum deposit | owner | ✅ | $5, card payment cost itemized on top (hashbin L20 wording). Superseded 2026-12-09: money is added in tally (L3). |
| D5 | API reads billed, web UI reads free and rate-limited | owner | ✅ | Reads 23 µ$ + 2 µ$ per job scanned for aggregate history. Upward corrections needed to pass price floors are pre-approved. |
| D6 | Starting prices | owner | ✅ | Approved 2026-11-15, adjusted upward to pass floors; current prices in `docs/business/pricing.md`. Recalibrate from real bills (S3). |
| D7 | Shared source for operator identity across hashbin, cronly and future apps | code/owner | 🟨 | Offline snapshot, escaped legal-page rendering, drift tests and launch completeness check are in place; support@cronly.org works. Owner supplied legal name/address/privacy contact and approved Missouri law/local courts (2026-11-28); snapshot pins interim `docs/operator/operator.json` to `8c83ce4` here. Remaining: choose permanent shared repository and adopt in hashbin. [Plan](todo/shared_operator_profile.md), [procedure](docs/operator/README.md). |

## Launch blockers

| ID | Item | Owner | Status | Notes / reference |
|----|------|-------|--------|-------------------|
| L1 | Scaffold: wrangler (prod + local), Vitest, ESLint, `dev:local`, CI, `/health` | code | ✅ | Master plan §10. |
| L2 | Accounts and auth: Clerk sessions, Clerk webhook → AccountDO, scoped API keys with daily caps, `API_ROUTES` access test | code | ✅ | Billed key creation/revocation replay their original responses. §4.1. |
| L3 | Money: µ$ metering against tally, holds, receipts, `cost-policy.js`, `pricing.js`, price-floor tests, `/api/quote` | code/ops | 🟨 | 2026-12-09: money lives in tally (tally PLAN §8 Phase 2). Each charge is metered inside the account's storage transaction with the vendored `@tally/client` `localMeter`; a short lease rolls back, renews from tally outside the transaction and retries. Settlement is batched by the account alarm. Refusals are 402 with `topup_url` (`deposit_url` alias) or 503 `ledger_unavailable`. Paying needs a DBA link (tally T10); local mode pays as the cronly id. Stripe checkout, webhook, deposits and the transactions API are removed; the statement is tally's. Prices rose to carry tally's settlement term (`ledgerTerm`) and two more row writes per run: run 84, read 23, DBA job 102, proof 22, decision 59, site event 53, account event 71 (`docs/business/pricing.md`). `balance.deposited` is no longer produced; `balance.low` re-arms when cronly next sees money. Tests use `test-utils/fake-tally.js`; browser tests and `test:local` can use `scripts/fake-tally-server.mjs`. Remaining (owner): deploy tally, register cronly (`POST /v1/admin/services`), store `TALLY_KEY` in GitHub's production environment, then switch `TALLY_ORIGIN` to a `[[services]]` binding; delete the old Stripe secrets, vars and webhook; Terms/Privacy (L13) still describe cronly deposits and refunds and need the owner's revision. Pre-tally history: real $5 deposit verified 2026-11-29 ([acceptance](docs/acceptance/2026-11-29.md)). |
| L4 | Definitions: variables, AES-GCM write-only secrets, HTTP actions, templates, change billing, audit log, dry run, idempotency | code | ✅ | §2, §3.3, §4.2. |
| L5 | Scheduler: jobs, croner, JobDO alarms, run queue, HTTP executor, redaction, settlement, pause on refusal, policies, budget windows | code | ✅ | Retries, missed/overlap policies, budgets, refusal pauses and crash/redelivery recovery (no repeated external call or charge) are tested; real local Worker/Queue path verified. Live manual and scheduled HTTP 200 runs each settled once at 79 µ$ on 2026-11-29; hourly job enabled. [Acceptance](docs/acceptance/2026-11-29.md). §3, §3.1, §2.3. |
| L6 | Runs, costs, upcoming, projection APIs; retention pruning | code | ✅ | Stable run cursors, NDJSON export, permanent UTC cost aggregates, cron/DST projections. §4.3, §6, §7. |
| L7 | Triggers: run now, trigger tokens, `/hook/*`, per-token rate limits, CORS, `{{input.*}}` | code | ✅ | Input validated before dispatch; webhook retries reuse one rate attempt; hook-only CORS. §4.1. |
| L8 | Web UI with balance + runway header on every signed-in page; Playwright tests | code | ✅ | Every §5 page, review/quote dialogs before every paid action, itemized Stripe card-payment review, run/cost/transaction paging, job budgets and pause reasons, mobile layout. Specs in `tests/`; production deposit, action/job saves, run review, scheduled execution and ledger reconciliation verified 2026-11-29. |
| L9 | Prose: free cron explain; Claude to-cron, ask, change proposals + apply; holds and billing; to-cron eval | code/ops | 🟨 | Implemented and tested with a fake provider, including stale-checked proposals with before/after diffs and recovery of lost acknowledgements. Remaining (owner): Anthropic API key, run `npm run eval:prose` on both models, decide D3. §3.5. |
| L10 | JavaScript actions: sandbox, outbound gateway, CPU/subrequest limits and pricing, editor | code/ops | 🟨 | Worker Loader sandbox, counted gateway, daily activation billing and editor implemented; runtime limits verified live 2026-11-16 ([evidence](docs/ops/evidence/sandbox-runtime-2026-11-16.json)). Remaining: deployed billing/Queue/gateway acceptance (`npm run test:sandbox:live`), then set `CRONLY_JS_LIVE_ACCEPTED`. §2.2, §3.4. |
| L11 | Agent surface: OpenAPI + drift test, `llms.txt`, agent docs, MCP server, `/api/config`, browser snippet | code | ✅ | §4.4, §4.5. |
| L12 | Abuse and cost safety: limits, destination rules, rate limits, daily cost reconciliation and brake, invite-only sign-up | code/ops | 🟨 | Caps, destination rules, native ingress limiter, daily analytics reconciliation with a fail-closed brake and CI-managed emergency stop implemented; Clerk is invite-only. Healthy, fresh live report verified 2026-11-28 (266 µ$ observed infrastructure cost, brake off; no customer revenue). Deployment preflight checks all namespace coverage; GitHub's stale three-ID variable corrected to six. Remaining (owner): Cloudflare WAF/rate-limit rules and billing alerts; paid traffic acceptance is L14. [Evidence](docs/ops/evidence/cost-safety-2026-11-28.json). §8. |
| L13 | Terms of Service and Privacy Policy | legal | ✅ | Owner approved proceeding with the service-specific policies, supplied all operator facts and approved Missouri law/local courts. Policies effective 2026-11-28, with pinned operator provenance, mandatory-rights wording and current device-sign-in disclosure. [Acceptance](docs/acceptance/2026-11-28.md). |
| L14 | Production: DNS and custom domain, live Clerk and Stripe, secrets, end-to-end test with a real deposit, `verify:production` | ops | 🟨 | Done: domain, queue and namespaces deployed; production secrets in GitHub's `production` environment (keys backed up in the owner's Keychain); Clerk production instance invite-only with email and Google; Stripe catalog, restricted key and webhook; Deploy production runs `verify:production` and opens the live sign-in form ([2026-11-17 evidence](docs/ops/evidence/production-prelaunch-2026-11-17.json)); fresh healthy cost report verified 2026-11-28. Deposits/HTTP launch can proceed without optional Anthropic configuration; unconfigured prose refuses before any hold. Clerk sign-in and the zero-balance production dashboard/account page verified 2026-11-29; owner approved Checkout and deployment, release `289af72` passed all deployment checks and reached live itemized Stripe Checkout. [Acceptance](docs/acceptance/2026-11-29.md). Real $5 deposit, paid manual and scheduled HTTP 200 runs verified; ledger reconciles to $4.999542 with no holds, and `production-check` remains enabled hourly. Automatic production deployment verified 2026-12-06: pushing documentation commit `cee0340` to main triggered successful Deploy production run `47687291797`; CI and independent public checks passed, and live `/health` matched the pushed SHA. Owner enabled automatic deployments after diagnosing skipped push runs (`CRONLY_DEPLOY_ENABLED=false`). [Deployment acceptance](docs/acceptance/2026-12-06.md). Remaining (owner): publish the Google OAuth app (External / Testing today), Clerk webhook delivery evidence, live JS and the broader HTTP/L9/L12 acceptance checks. [Procedure](docs/ops/launch.md#first-single-user-validation). |

## Soon after launch

| ID | Item | Owner | Status | Notes / reference |
|----|------|-------|--------|-------------------|
| S1 | Secret master-key rotation (versioned keys, re-encrypt) | code | ✅ | Versioned `SECRETS_KEYRING`, resumable held rotation, scoped CLI. [Procedure](docs/ops/secret-rotation.md). §3.3. |
| S2 | Charge measured JS CPU instead of the configured limit | code | ⬜ | §3.4; needs per-invocation CPU data. |
| S3 | Recalibrate prices from a month of real Cloudflare and Anthropic bills | ops/code | ⬜ | `docs/business/pricing.md`. |
| S4 | Lower per-run row writes and pass the saving into the price | code | 🚧 | Worst-case HTTP run is now 33 row writes, 27 DO requests and five Worker invocations, checked by a 456-path audit; run price 79 µ$. Further reductions remain. [Cost model](docs/business/pricing.md#cost-assumptions). |
| S5 | devicebasedauth.org integration: device-bound API keys, device sessions, online decisions, account linking over OIDC | code/ops | 🟨 | Code done, tested against a fake issuer and deployed (migrations `v3`/`v4`, `DBA_RTT_SECRET` set; DBA's audience record names namespace `cronly` and the callback). Operator funded; all six namespaces configured in the live cost monitor and production deployment variable; revocation webhook registered and signed test delivered HTTP 204 (2026-11-27). Upstream DBA month-rollover correction raises decision/login costs to 15 µ$; decision price 58 µ$ preserves the required floor. Direct sign-in alongside Clerk is the chosen rollout; Stage A optional. Left: optional `DBA_API_KEY`, signed-in acceptance explicitly deferred by the owner. [Reference](docs/devicebasedauth.md), [plan](todo/dba_integration.md). |

## Backlog

| ID | Item | Owner | Status | Notes / reference |
|----|------|-------|--------|-------------------|
| B1 | Anything in master plan §11 that customers ask for | — | ⬜ | Add a row per request. |
| B5 | One-shot, cancellable future runs for P2PMFA | code/ops | 🟨 | Merged to main and deployed to production 2026-12-06 (31c2cd7): bounded UTC scheduling, prepaid cancellation, reviewed definitions/price ceilings, deterministic dispatch and recovery; [contract](docs/one-shot-runs.md), [plan](todo/one_shot_runs.md). 1,330 unit/integration and 51 browser tests pass, including real Worker/Queue/alarm and cancellation; P2PMFA's four-Worker joined check passes against merged main ([acceptance](docs/acceptance/2026-12-06.md)). Remaining: signed completion/failure events (not built; P2PMFA uses status readback), P2PMFA pin bump. |
| B2 | Work down the file size ratchet | code | ✅ | Per-type limits enforced by the pre-push hook, unit tests and CI (`scripts/check-file-sizes.mjs`); baseline is empty. |
| B4 | Vendor integrations with DBA (devicebasedauth.org B12 GH4 §8.2, B17) | code | 🚧 | GitHub-verified triggers: `verify: { github: true }` on a trigger, secret derived from the trigger's identity (nothing stored, shown at creation), `X-Hub-Signature-256` checked, once per `X-GitHub-Delivery`, 1 MiB bodies for these triggers only, flat `input.github_*` summary by id, `ping` answered. MCP tools carry titles and all four annotation hints, and `frontend/mcp/tools.json` (dba-tools/1, `npm run docs:generate`) is the catalog DBA vendors (VX8). `run_job` and `prose_to_cron` answer DBA's J8 dry run over MCP (`_meta` `org.devicebasedauth/dry_run`: their `?dry_run=1` quote, nothing run) and are marked `dry_run` in the catalog, so DBA's `quote_plan` can price them; other tools refuse the meta with `dry_run_unsupported`. DBA connector tokens on `/mcp` (VX6/AN2): vendored verify at DBA `f49baad` with `acceptConnectorTokens`, grants map to scopes as for device credentials, linked account required, the grant's monthly cap enforced, no session, `403 connector_token_mcp_only` off `/mcp`; RFC 9728 metadata at `/.well-known/oauth-protected-resource[/mcp]` naming devicebasedauth.org, and `/mcp`'s 401 carries `WWW-Authenticate: Bearer resource_metadata=…`. **Left**: an end-to-end connection from a real AI client against production once DBA's connector records are live there; jobs saved through a connector stop an hour after the client's last token (the J5 creator binding) unless adopted; the `github`/`microsoft`/`google` actions framework (DBA VX11, wave 2). **`agent_session` action built** (provider `anthropic`): starts one of the owner's Claude Managed Agents through DBA's `/api/v1/claude/sessions` with the job credential (`claude-agents/<agent id>` grant), optional outcome rubric and session budget, optional wait (≤60 s, ≤6 signed requests) mapping idle/terminated/requires_action/budget_reached/errors to the run result; OpenAI waits on its Agents API re-check. `mode: "result"` (2026-12-01) finishes long sessions from Anthropic's webhooks: a job triggered by a Subetha subscription (ingest source, tag filter `session.status_idle`) reads the session named in the event through the broker and maps its outcome the same way, skipping events it cannot finish (`docs/devicebasedauth.md`). **`ai` action built** (DBA VX10): `{type:'ai', provider, model, prompt, system?, max_tokens, output_schema?, link?}` calls DBA's model broker with the job's J6 credential (new audience `devicebasedauth.org`, only `dba:models:invoke`), paid by the owner's provider link; prompts refuse secrets and input (the input is sent as a data block); structured output requested from the vendor and checked locally; editor and job-access form support it ([docs/devicebasedauth.md](docs/devicebasedauth.md#model-calls-ai-actions)). Not yet run against a real link. VX13: agent browsers (Web Bot Auth headers or Cloudflare verified bots) are refused API keys, DBA links, job credentials, secrets, adopting jobs and deposits with 403 `agent_not_allowed`, as on devicebasedauth.org (`src/services/agent-traffic.js`); changes an agent makes are audited with `via`, its claimed name (`authenticate` adds it). | Provider actions (DBA B17 VX11; GH6, MS5, GO5): `github`, `microsoft` and `google` action types on one operation table (`src/services/provider-action.js`: create_issue, comment, dispatch_workflow, set_status; send_mail, create_event, append_excel_row, add_list_item, post_teams_message, create_todo; send_gmail, create_event, append_sheet_row, create_task, post_chat_message; plus a raw `request`) run through DBA's grant-enforcing proxy with the job's vendor-audience credential (job grants may now name `github.com`, `graph.microsoft.com`, `googleapis.com`), refusing secrets in parameters and mapping DBA refusals to `needs approval`/`needs scope`/`needs admin consent`/`needs installation`; not yet run against a live vendor (DBA's operator apps are behind flags until D23/D32/D35). HashBin living documents (DBA VX12, hashbin `d9f90fd`) run as a plain `http` job with `{{dba.hashbin.org}}` and `hashbin:content:write`; documented in `docs/devicebasedauth.md`, no new action. GH8 leaked keys (`src/api/dba-leaked-keys.js`): `POST /api/dba/leaked-keys` (PUBLIC) takes DBA's `leaked-keys+jwt` notices and revokes, free, each `crk_` API key whose digest matches (`revoked_reason: leaked`, the GitHub URL kept, audited, a consented `credential.revoked` account event) and each `tk_` trigger its token names; one label per key. Vendored verifier refreshed to DBA `5a63cad`. Waits on DBA's GitHub enrolment (D23), and `tk_` tokens may need a checksum suffix for GitHub's patterns.

| B3 | Joined accounts with DBA | code | 🚧 | J1: balance-only `account:read`, compact `/api/dba/summary` without job scans, and read-only service token opt-in (no credential/device row). Normal read + DBA verification price. J8 discovery explicitly advertises deployed service-token support; summary errors also avoid job scans. Automatic production deployment is enabled (`CRONLY_DEPLOY_ENABLED=true`, 2026-12-06). Shared plan: `../device-based-auth/todo/joined_accounts.md`; further composite phases remain. J7 keys: independent optional `SITE_EVENT_KEYS` keyring, public `/.well-known/jwks.json` (empty when unset) and a fixed-issuer `run.*`/account event signer ([docs/ops/site-events.md](docs/ops/site-events.md)); no producer enabled yet. J7 producer: signed `events.consent` from DBA, prepaid `site_event` (51 µ$) staged in the run settlement, queued delivery with a DBA publish token (one retry); needs `DBA_EVENTS_KEY`. Account events `balance.deposited`, `balance.low` (below $1, re-armed at $1) and `account.link_removed` at `account_event` 69 µ$, each followed by a best-effort DBA event receipt (cache invalidation); no `account.frozen` (cronly never freezes). |

B3 / joined J5: summaries accept at most 32 distinct `credentials=crd_…,…` filters and return current UTC-month per-credential spend, without scanning jobs or exposing another account. Discovery advertises credential_spend_version 1.

B3 / joined J5 recurring work: saved jobs now retain the credential that authored their definition. Scheduled/webhook/retry holds enforce that credential’s caps and attribute spend to it; revoked/expired creators stop unattended work. Only an ACCOUNT_SESSION can explicitly adopt a delegated job. Device sessions cannot turn their permissions into permanent account authority. 1102 tests cover creator caps across jobs, expiry/revocation, provider failures, explicit adoption and accurate quotes. Full recurring readiness remains closed pending legacy attribution migration and retry cost review.

B3 / joined J6 identity foundation: `executor/job-identity.js` creates per-job P-256 keys sealed
with the existing versioned AES-GCM/HKDF keyring, under a separate job/account-bound name.
Broker code reopens non-extractable keys; customer secrets/config exports never receive them.
Enrollment requests pin the already-linked DBA account and notify Cronly on revocation without
adding audience authority. Explicit sibling grants and finite micro-dollar budgets are bounded
to 4 KiB; master-key rotation preserves the device identity. Crypto/rotation tests pass. This
foundation is not yet exposed by an API; enrollment polling, renewal, templates and UI remain.

B3 / joined J6 issuer boundary: bounded enrollment/poll helpers reject redirects and foreign
issuer URLs; returned credentials must pass real signature/status verification plus saved
owner/key, audience, action/resource/budget and lifetime checks. Owner-narrowed audiences are
accepted. These helpers remain internal; paid state/queue/runtime integration is next. External
issuer HTTP must stay in Worker/queue turns so Durable Objects do not wait on remote networks.

B3 / joined J6 paid state: private AccountDO broker rows now keep key creation and its fixed
prepayment atomic, encrypt poll tokens and issued credentials, bound same-operation retries,
and separate verified approval from activation so a concurrent revocation wins. Quotes preserve
state; failed key sealing rolls back the charge. Setup/completion/rotation use the existing
100 µ$ change price, with normal DBA verification fees when applicable; the bounded operation
model passes the floor at 61 µ$ worst-case cost. This private foundation has no public routes yet;
retention, retirement, queue renewal, coordinator, execution templates and UI remain before rollout.

B3 / joined J6 revocation watches: private cid-to-job registrations are installed before
activation and report earlier signed revocations. Renewals cannot clear a revocation. Failed
AccountDO notifications return 503 so the issuer retries; duplicate callbacks do not rewrite
job state. Watches expire with the credential and pruning is transactional. The 100 µ$ broker
operation still passes its minimum cost floor with watch storage included. Setup routes remain
private pending coordinator, retention/retirement and runtime integration.

B3 / joined J6 coordinator: Worker-only setup/completion/rotation now select public response
fields, confirm both link halves and the configured issuer, and refuse Cronly self-call grants.
Issuer I/O runs after atomic prepayment, outside AccountDO transactions. Completion polls once,
verifies the real signature/key/account/grants and registers a revocation watch before activation.
Retry after watch failure reuses the saved verified approval without polling or charging twice;
earlier revocation and a callback during activation both win. No public route is exposed yet;
retention/retirement, renewal and execution are still required.

B3 / joined J6 retention: setup prepays a <=20 KiB encrypted row and <=256-byte sorted expiry
index. Account alarms prune at most 25 expired keys per turn, preserving earlier run-hold
alarms and permanent billing receipts. Interrupted/denied/expired enrollment keys are retained
through the last possible credential expiry (requested lifetime plus bounded enrollment/skew),
and cannot be silently replaced. This closes indefinite key storage and premature key loss;
early upstream retirement, renewal and runtime integration remain before public setup.

B3 / joined J6 retirement: private Worker cleanup stops access before network I/O, uses fresh
DPoP proofs bound to the issuer self-revoke endpoint, and handles nonce challenges in at most
five prepaid attempts. It also works after job deletion or unlink. Pending approval can be
collected solely to revoke it, never activated; ambiguous expired tickets and exhausted cleanup
retain keys with needs_attention until safe expiry. Confirmed single-ticket revocation frees
the encrypted key. Signed webhook confirmation avoids redundant issuer calls. Public routes,
automatic maintenance/renewal, template execution and UI still remain.

B3 / joined J6 HTTP runtime: only whole Authorization headers may use {{dba.hashbin.org}} or
{{dba.subetha.us}}. A claimed prepaid hold binds the job/key/template; at most six fresh proofs
are signed for exact method/audience URLs, including nonce retries and same-origin redirects.
Cross-origin forwarding is refused. Local/global links, revocation watch, enabled job and
creator-key expiry/revocation are checked; broker material never enters customer secret context.
Echoed credentials/proofs are redacted without replacing customer redaction labels. Runs reserve
a minimum-floor 20 µ$ surcharge before signing (six writes, 18 private requests). Public broker
routes, automatic renewal/retirement queue and UI remain.

B3 / joined J6 renewal foundation: private paid maintenance reuses one receipt for at most
three issuer attempts, answers nonces with fresh proofs, verifies stable identity/narrowed
approval, and extends key retention before upstream work (including a lost reply). Watch
registration retries do not renew or charge again. Job/creator caps, expiry and DBA revocation
are checked; disabled/unlinked jobs cannot renew. Refusal/exhaustion stops further automatic
billing and retains the old key/credential for revoking the same cid. Queue scheduling at
two-thirds lifetime and public surfaces are still unbuilt.

B3 / joined J6 scheduling: Account alarms prepay one renewal at two-thirds lifetime, then a
secret-free Queue message performs at most three issuer attempts under the same receipt.
Deleted/unlinked jobs stop in the definition/link transaction and queue at most five prepaid
retirement attempts. Disabled jobs leave the renewal schedule. Empty wallets/caps pause once;
failed or interrupted enqueue has a watchdog, and stale/replayed queue messages cannot create
new billing or use a replacement key. Issuer HTTP stays in Worker turns. Bounded watch/status
metadata, schedule/outbox/watchdog sizes and a month-rollover/redelivery test preserve the
100 µ$ broker cost floor. Public routes/UI, rotation tooling and real J9 job checks remain.

B3 / joined J6 public broker API: declared scopes, paid-operation idempotency, free mutation
quotes, metadata-only status and bounded retirement are exposed under /api/jobs/:name/dba.
Issuer failures report the prepaid broker cost. Public JSON cannot supply trusted approval
payloads or billing authority. Retained-key inventory is paginated and requires secrets:write;
master rotation/script includes deleted/unlinked jobs, preserves identity and skips current
versions. Full suite: 1,195 tests; lint and file sizes pass. UI and the real local broker
scenario remain; production deployment stays gated.

B3 / joined J6 editor: saved jobs now offer explicit sibling actions/resources/monthly budgets,
a separate paid approval check, same-operation retries and cleanup with retained-key status.
No background approval polling. Approval links are issuer-bound and metadata is escaped.
Run maxima include broker proof and DBA creator verification prices. Mobile browser checks
cover both color preferences, quote/apply separation, no polling, cleanup and unsafe metadata.
The interrupted-setup check reuses its original payment identity/grants. Full unit/integration
suite: 1,195 tests; full browser suite: 43 tests plus the targeted retry check; lint/sizes pass.

B3 / joined J9 broker transport: local mode can map canonical sibling URLs to the configured
four-site loopback origins. AccountDO still checks the frozen audience before signing the
actual transport URL. Nonces and same-site redirects get fresh proofs; arbitrary loopback,
cross-site redirects and ordinary-action internal requests remain refused. Production ignores
the mapping. Full suite: 1,198 tests; lint/sizes pass. The real local job enrolls and uploads
to Hashbin; the complete four-Worker scenario is under acceptance.

B3 / joined J5 legacy authority: newly owner-created/adopted jobs record creator_key_id:null.
Missing legacy authority pauses unattended runs/retries and broker renewal before any hold or
issuer call. Ordinary owner edits preserve the unknown state; an explicit paid account-session
adoption or a fresh scoped save establishes authority. The editor explains the pause and offers
quoted adoption with account sign-in. Config imports ignore readonly provenance during diffing,
so unchanged exports remain free. Full 1,202 tests, 45 browser tests, lint and file sizes pass.
Recurring discovery remains gated on the retry-cost audit.

B3 / joined J5 cost audit: pushed-revocation checks now perform one indexed status lookup, with
a bounded per-status 30-second cache. Authentication and unattended creator checks no longer
scan or copy the revoked fleet. Verified events still invalidate immediately; provider status
remains authoritative on storage outages. Large-fleet, expiry and concurrent-binding regressions
pass; full 1,206 tests, lint and file sizes pass. Retry provider-wait/recovery budgeting closed 2026-12-01: DBA fetches time out at 2 s, a retry's pre-check outage reserves and settles as one paid failure, and DBA-attributed unattended runs/hooks add `dbaUnattendedCheck` 11 µ$ (lowest passing the floor). Discovery advertises `credential_spend_covers_recurring: true`.

B3 / joined J8 account lifecycle (2026-12-01): `GET /api/account/export` (account session, free:
definitions with secrets redacted, key metadata without hashes, DBA link, ledger and audit first
pages) and `DELETE /api/account` (`{"confirm":"delete"}`, refused to agent browsers; only with a
zero balance and no holds, so no money changes hands; deletes definitions, stops jobs, revokes keys,
unlinks DBA; ledger/audit kept; later sign-ins answer 403 `account_closed`).

B3 / joined J8 conventions: JSON replies and errors mirror integer money in standard cost/balance
headers; MCP aggregates nested tool billing. Free quotes retain quote_microdollars and add
operation/price_microdollars/sufficient. Read previews return only a free quote, without the
paid payload or balance. Insufficient balance includes the full required price,
existing shortfall field and a deployment-bound deposit link. MCP balance now uses the narrow
account:read summary without job scans; existing read keys and the id alias still work. The
workspace offers balance-only keys. Full 1,213 tests, 45 existing browser checks plus the new
real key/MCP flow, lint and file sizes pass. Prices are unchanged. Root gateway catalog scope
changes wait for the existing Cronly production release gate.

B3 / joined J7 trigger foundation: `verify:{subetha:true}` creates a per-trigger HMAC secret
for a Subetha webhook endpoint. Only fresh, exact-body signatures reach a prepaid run; the
HMAC-covered message id controls deduplication. Plain hooks and GitHub triggers cannot bypass
that check. Embedded site-event claims remain untrusted until separately verified. Producers,
consent, event tokens and delivery pricing remain in DBA's shared plan. Production remains gated.
