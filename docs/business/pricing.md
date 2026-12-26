# cronly pricing and cost model

Constants live only in `src/utils/pricing.js` (prices), `src/utils/cost-policy.js` (provider
rates and allowances), `src/utils/operation-registry.js` (operation rules), and
`src/utils/llm-policy.js` (model rates); the public pricing page, `/api/prices`,
`/api/public/config`, and `/api/quote` read the same constants. Numbers in the master plan
defer to this file.

**Generated price list.** `npm run prices:generate` (`scripts/generate-prices.mjs`) writes
`pricing/prices.json` from the cost model: for each operation its worst-case cost, the band
the model allows (floor to the 50% §4.2.2 margin ceiling), its published price, and its margin.
`scripts/generate-prices.test.js` fails when `pricing/prices.json` drifts, and `GET /api/prices`
serves it labeled with the operator and platform (`PRICES_OPERATOR`, `PRICES_PLATFORM`;
PRINCIPLES.md §4.1.6, §4.2.3, §4.2.4). `src/utils/pricing.test.js` fails below the floor, and
CI warns on any price above the 50% ceiling (`npm run check:price-ceiling`).

## Current prices

| Operation | Price | Estimated worst-case marginal cost |
|---|---|---|
| HTTP run | 79 µ$ | ceil(policy run bound), currently 47 µ$, + 1 µ$ tally settlement |
| Webhook run | HTTP/JS price + 5 µ$ | run bound + 2 µ$ |
| Change: action, variable, secret (including key rotation), job, key, trigger | 71 µ$ | 42 µ$ (20 µ$ base + up to six absorbed DBA verifications) |
| API-key read | 23 µ$ base + 2 µ$ per job scanned for aggregate history | ceil(12 µ$ base + 1.2 µ$/job) |
| devicebasedauth.org credential: read or authorizing run | API-key price + 7 µ$ (reads 30 µ$ base, HTTP runs 86 µ$) | API-key bound + 3.64 µ$ verification |
| devicebasedauth.org online decision | 59 µ$ per decision, allowed or not | 35 µ$ (15 µ$ DBA charge + change-sized hold) |
| Site event (DBA B11 J7, only with the owner's consent at devicebasedauth.org) | 53 µ$ per `run.finished`/`run.failed` event | 31 µ$ (two attempts, each a 10 µ$ DBA publish token, queue message and signing; charge and outbox rows); subetha charges its own message price |
| Account event (DBA B11 J7, with consent) | 71 µ$ per `balance.low`/`account.link_removed` | 42 µ$ (a site event, the low-balance edge row and a 10 µ$ DBA receipt after publishing) |
| Unattended DBA creator check (DBA B11 J5) | +9 µ$ on scheduled, webhook and retry runs attributed to a devicebasedauth.org credential | 6.4 µ$ (two status fetches bounded at 2 s of Durable Object time, two credential-row reads) |
| devicebasedauth.org linking | 59 µ$ (`dbaLink`): first link pays on verified completion; later links pay at start; unlink free | 35 µ$ (15 µ$ DBA sign-in charge + 20 µ$ base change) |
| One-shot schedule or cancellation | 58 µ$ (`oneShot`) + 7 µ$ per DBA verification when applicable; execution reserved separately | 34 µ$ (plus DBA verification when applicable) |
| Single-object session reads (Clerk, DBA sign-in, device session), cron explain, quotes, dry runs | Free, rate-limited | Measured below: 0.34–2.30 µ$ vs. 3.15 µ$ to meter; unfiltered `GET /api/runs` is metered for every session |
| JavaScript run | 79 µ$ + ceil(0.05 × CPU-ms used), at least 5 µ$, + 3 µ$ × allowed subrequests; holds the CPU limit + 100 µ$ | base + CPU used (at most the limit + 2,100 ms) + 0.83 µ$ to report it + counted gateway |
| JS daily activation | 3,300 µ$ on first invocation of each action version per UTC day | 2,000 µ$ provider activation |
| Prose | 500 µ$ per request (owner 2026-12-14); the model and devicebasedauth.org's broker fee are paid by the user's provider link or DBA balance | ≤ 64 µ$ (holds, account reads and tool fan-out, up to three signed broker calls, six verifications) |
| Prose access setup, approval check, renewal | 102 µ$ each (`dbaJob`) | as job access |

Every JS invocation holds the activation maximum. Later invocations of that same
account/action version/day release the activation portion. Both code and sandbox
configuration contribute to the content hash. Retries are separately reserved
and charged as runs. Queue redelivery never repeats a claimed outbound operation.

**CPU time is charged as measured** (owner 2026-12-25). Cloudflare stops a run at its limit plus
about 2,000 ms ([measured](../acceptance/2026-12-25.md)), so each run holds its limit and
`jsCpuOverrun` (100 µ$, 2,000 ms). A tail on the sandbox gives the account the CPU time Cloudflare
reports, and settlement releases the rest. `jsCpuMinimum` (5 µ$, 100 ms) keeps the shortest runs above
the floor, which `src/utils/pricing.test.js` checks for every measured time.

- About 1 report in 65 never came. After 5 seconds the run is charged for the time from its start to
  the first lookup (0.3 seconds after its answer), up to the hold; its log says `cpu_estimated`. That was
  above the reported CPU time in all 127 runs compared, so it stays above the floor.
- Code that does not parse never runs, so it has no report. It is charged the minimum.
- Runs of one action version that overlap can each report some of the other's CPU time, up to 2.5 times
  their own. They always belong to the same account, and neither can exceed its hold.
- The time waits in the account object's memory. A stored row (1 µ$) would need a 200 ms minimum.

Activation uses the UTC day when execution is claimed, even if the reservation was
made before midnight. Job/key budgets still use the original reserved day/month.
An activation is recorded as paid in the same transaction as its settlement,
ledger and receipt. Concurrent first claims keep their full holds; settlement
charges one activation and discounts the others. A safety-braked, fully refunded
claim does not grant a free activation to a later run. Legacy claimed holds retain
their promised maximum. Tests cover UTC month rollover, refunds, settlement order, storage rollback and cold
restarts; a real local Worker/Queue run verifies one activation across three jobs sharing
a version.

### devicebasedauth.org (S5)

Verifying a DBA credential on each request costs cronly the link-index lookup, one write and
one delete in the shared DPoP replay cache, and the account's credential row: `dbaVerification`,
3.64 µ$. Without a surcharge that pushes reads (bound 15.64 µ$: a 23 µ$ read keeps 21.16 µ$ against a
25.5 µ$ floor, tally term included) and runs (bound 53.5 µ$: 77.28 µ$ kept against 82.5 µ$) below the
floor, so D5/D6's standing approval of
upward floor corrections adds `dbaRequest` (7 µ$) to reads and to manual runs and action tests a
DBA caller starts. Jobs saved by a DBA credential retain that creator: scheduled, webhook
and retry work rechecks it and pays the same fee. An account-session adoption changes future
authority and billing. Changes (71 µ$ vs. 42 µ$ worst case including up to six verifications) absorb it.
Grants with `net.client.addresses.dns` names add DNS-over-HTTPS lookups (one A and one AAAA
query per name, at most 16 names, cached per isolate for 30–300 s). Workers subrequests carry
no per-request charge and parsing the answers is well under a millisecond of CPU, so they stay
inside the CPU allowance of `dbaVerification`; DBA prices DNS checks as free (its D17).

Sessions are priced the same across Clerk, DBA OIDC sign-in (`crs_` token), and DBA device
sessions (`cronly:session`, PRINCIPLES.md §4.2.3a): single-object workspace reads are free for
every session, while unfiltered cross-job `GET /api/runs` (scanning up to 100 jobs) is metered
for every session (23 µ$ + 2 µ$/job, plus `dbaRequest` when verified by a DPoP proof). Non-session
API keys and scoped DBA credentials remain metered on every read.

Grants with `net.client.latency` are timed by challenging the device: each challenge is a refused
request verified like any other, so the request that finally passes carries one `dbaRequest` per
challenge it answered (counted by the sealed nonce, at most 5: `DBA_MAX_VERIFICATIONS` is 6). A
read after one challenge is 35 µ$ (bound 1.5 × 20 / 0.92 = 32.6) and passes the floor at every
count; changes (71 µ$ vs. 41.84 µ$ at six verifications) and prose absorb it. Challenges a device
abandons are unpaid, like any refused request.

DBA bills cronly.org 15 µ$ for each online decision (including denials) and each OIDC
sign-in. The owner chose to pass both on (2026-11-22): `dba_decision` (59 µ$) is held under the
credential's monthly cap before DBA is asked, charged once DBA answers and released when it
cannot (5xx, unfunded, unreachable). Linking is priced on its own worst case (`dbaLink`: 59 µ$,
owner 2026-12-16): first link charges on verified completion; later links pay at start.

A regular hourly HTTP job is about $0.05688 per 30 days; a minutely job is $3.4128. These
are run charges only. Changes, API polling, prose and JS activation are additional.

## Units and money

Internal money is integer micro-dollars: $1 = 1,000,000 µ$; 1¢ = 10,000 µ$.
Round charges and costs up. A balance cannot go negative; every billable operation
reserves its maximum before external work, and settles no more than that hold.
Lost or uncertain results expire against the held maximum. Outstanding holds count
against account availability, job UTC daily/monthly budgets, key UTC daily caps and
devicebasedauth.org credentials' UTC monthly caps (a grant's `spend_usd_per_month`, in µ$).

Since 2026-12-09 users' money is held in [tally](https://tally.devicebasedauth.org), the shared
ledger, not in cronly (task L3). A user adds money and a cronly allowance there; tally takes the
card payment and its cost. cronly reserves and charges against a local lease of that allowance
and settles with tally in batches, so cronly no longer pays card costs or handles refunds.

**Ledger term.** tally charges nothing per operation, but settling has a cost: tally's estimate
is 21 µ$ per settlement batch, and cronly settles at the latest once 10,000 µ$ has been spent
(tally T4). Each price therefore carries `ledgerTerm(p) = ceil(p × 21 / 10,000)` (1 µ$ for every
current price below 477 µ$), and the floor test is
`p × 0.92 ≥ 1.5 × (ceil(worst-case cost) + ledgerTerm(p))` (`floorCost` in `src/utils/pricing.js`).
Metering the lease added two row writes to a run's worst case. Raising prices to
the lowest integers that pass again gave (2026-12-09): run 84 (was 79; 79 again since 2026-12-25), read 23 (21), a DBA-authorized job run
its own 102 so changes stay 100, DBA job proof 22 (20), DBA decision 59 (58), site event 53 (51)
and account event 71 (69).

## Cost assumptions

Included provider allowances are ignored, so every operation pays its own way.

**HTTP run bound: 47 µ$.** `worstCaseCost('run')` allows 31 SQLite row writes (two for the tally lease), 29 DO requests,
five Worker invocations, 3,000 row reads, six Queue operations, 20 ms of Worker CPU, 0.2 s of
DO wall time and 16 KB of retained log storage, which sums to 46.16 µ$ and rounds up to 47.
At 79 µ$, `79 × 0.92 = 72.68 ≥ 1.5 × (47 + 1)`. The allowance covers the whole schedule, manual,
action-test and webhook paths: up to six HTTP requests when following redirects, alarms,
retention deletes, ingress counters, production safety lookups, three Queue redeliveries
(the production retry count) with separately billed consumer batches, and the bookkeeping
of a retry refused by its budget, which has no charge of its own. Each paid retry carries
its own allowance.

**The audit.** `src/durable-objects/run-cost.test.js` counts real storage operations over 570
paths: every trigger with compact and standalone reservations, compact and oversized money
summaries, UTC day/month rollovers, full ledger buffers, recent-activity eviction, refused and
successful retries, and injected failures of settlement, completion, runtime publication and
lost responses. Requests are slow and go to six different hosts, and alarms that come due during
and after the run fire and are counted (since 2026-12-25; before that the audit missed them, and the
real worst case was 38 writes and 33 requests against an allowance of 35 and 27). It fails if any path exceeds the policy's row, request or invocation
allowance. Batching separate keys into one storage call would not reduce billed rows, so the
savings come from sharing rows:

- Small reservations, active daily/monthly summaries (which double as job and key budget
  counters), the recent ledger buffer, recent-job activity and run cooldowns all share the
  account's balance row, bounded so it stays below the 128 KiB value limit. Larger or legacy
  records stay standalone and are still counted.
- Pending-run metadata shares the job's compact history row; finalization commits only the
  history index and billing metadata beside the durably staged result.
- Completion publishes the job's runtime row inside the settlement transaction; scheduled
  dispatch leaves publishing its advancement to that settlement and rearms once per turn.
- Retries are reserved before their failed parent finalizes, so no retry outbox is written.
- Unchanged alarms, settings and repeated refusal pauses are not rewritten.
- The per-minute limits of all destination hosts share one row, and each write of it admits six
  requests, so a chain of redirects costs one write instead of six
  (`src/durable-objects/destination-rates.js`). After a restart the limit may refuse up to five
  requests to a host early; it never admits more.
- A run that makes the job's next occurrence certain to be refused (one run a minute) moves the
  schedule past it in the transaction that queues the run, so the job does not wake for it.

**JavaScript gateway requests: 1.75 µ$ each.** `src/durable-objects/gateway-cost.test.js` counts whole
JavaScript runs that make 0 to 50 requests to different hosts, in turn and together. Each request
takes one DO request, one row write that counts it on the run's hold and at most five row reads, and
every six share one destination write. With a Worker request and an allowance of 5 ms of CPU for the
gateway that is 1.73 µ$. 3 µ$ is the lowest integer price above the floor (since 2026-12-25; it was
5 µ$ on 2.3 µ$, which counted a destination write for every request).

**Reads and changes.** A read is bounded at 12 µ$ plus 1.2 µ$ per job scanned for aggregate
history (priced 23 µ$ + 2 µ$/job, checked for every job count from 0 to 100); a change at
20 µ$, including ledger, key budget, audit and rate-counter writes. Transactional reads and
changes enforce balance and budgets without durable holds; action, variable and secret
edits do not rewrite or resynchronize jobs. New money (a lease tally once refused and now grants) and cost-brake recovery wake jobs
through one bounded batch per cause; jobs paused for funds also look again hourly.

**Prose.** Since 2026-12-14 (DBA B13) prose calls devicebasedauth.org's Claude broker with the
account's prose access, a credential the owner approved for `dba:models:invoke` on the prose model,
its three read-only tools and a monthly budget. Cronly pays no tokens, so it charges a flat 500 µ$
per request (the owner's choice over pricing it at its floor); the hold is that fee, settled in full
once a model call starts, and nothing when devicebasedauth.org refuses the access or the payment.
The fee is above the §4.2.2 ceiling (about 87% margin against the 64 µ$ worst case); see the
deviation in AGENTS.md.

These are conservative engineering estimates, not measured costs. L12's daily monitor
compares measured Worker/DO totals plus a ledger allowance for Queue and sandbox usage, and
brakes on missing or stale analytics or whenever projected 30-day uncovered loss exceeds $25
(one twelfth of the $300/year [loss budget](../ops/loss-budget.md)). S3 recalibrates from real bills; S4 continues to lower
the run bound. A price change applies to new reservations and quotes; existing holds keep
their original maximum.

## Free operations and what metering them would cost

PRINCIPLES.md §4.1.2 allows a cost to go unmetered when metering it would cost more than the use,
provided the comparison is written down. Worst-case per-call counts live in `FREE_PATHS`
(`src/utils/free-paths.js`) at `COST_POLICY` rates; `src/free-paths.test.js` measures real
Durable Object requests and row writes for each path and fails if this table drifts.

Metering one billed call in cronly costs at least **3.15 µ$** (`METER_CHARGE`): one `AccountDO`
transaction (0.15 µ$) plus three row writes in `src/durable-objects/ledger.js` (`balance`,
`receipt:<id>`, and the `tally:a:<account>` lease row, 1.00 µ$ each).

| Path | Worst case per call | Metering ÷ call | Routes | Recovered by | Capped by |
|------|---------------------|-----------------|--------|--------------|-----------|
| `cron_explain` | 0.40 µ$ | 7.9× | `POST /api/cron/explain` | margin on paid operations | PUBLIC_LIMITER (240/min/IP); stateless |
| `public_quote` | 0.34 µ$ | 9.3× | `GET /api/quote (flat ops)` | margin on paid operations (§4.2.4) | PUBLIC_LIMITER (240/min/IP); stateless |
| `prices_and_discovery` | 0.34 µ$ | 9.3× | `GET /api/prices`, `GET /api/public/config`, `GET /openapi.json`, `GET /health`, `GET /.well-known/*` | margin on paid operations (§4.2.4 requires public prices) | PUBLIC_LIMITER (240/min/IP); computed, nothing stored |
| `books` | 0.49 µ$ | 6.4× | `GET /api/books` | margin on paid operations (§4.3.4 requires public books) | PUBLIC_LIMITER; cached 1 hour at each edge |
| `account_quote` | 0.70 µ$ | 4.5× | `GET /api/quote?op=run&job=…`, `GET /api/quote?op=read&resource=runs` | margin on the paid operation being quoted | PUBLIC_LIMITER (240/min/IP); read-only |
| `dry_run_read` | 2.00 µ$ | 1.6× | `GET /api/*?dry_run=1` | margin on paid operations | per-account rate:api (120/min) and PUBLIC_LIMITER |
| `dry_run_mutation` | 2.15 µ$ | 1.5× | `PUT/POST/DELETE /api/*?dry_run=1` | margin on the paid mutation or run it previews | per-account rate:api (120/min) and PUBLIC_LIMITER |
| `session_read` | 2.30 µ$ | 1.4× | `GET /api/account`, `/api/config`, `/api/jobs`, `/api/audit`, `/api/costs`, `/api/keys`, `/api/dba/link`, `/api/runs?job=…`, `/api/runs/:id` | margin on paid operations (same free single-object reads for Clerk, DBA OIDC, and device sessions; unfiltered /api/runs is metered) | per-account rate:api (120/min) and authenticated session |
| `account_export` | 2.10 µ$ | 1.5× | `GET /api/account/export` | margin on paid operations (user data portability) | ACCOUNT_SESSION (or stepped-up cronly:account) and per-account rate:api (120/min) |
| `dba_signin_start` | 0.40 µ$ | 7.9× | `POST /api/auth/dba/start` | margin on paid operations (stateless signed OIDC ticket) | PUBLIC_LIMITER (240/min/IP); stateless |
| `dba_signin_finish` | 26.40 µ$ | — | `POST /api/auth/dba/finish` | margin on paid operations (account sign-in without Clerk; DBA OIDC login is 15 µ$) | PUBLIC_LIMITER (240/min/IP) and a real DBA OIDC approval per sign-in |
| `dba_link_bootstrap_abandoned` | 5.15 µ$ | — | `POST /api/dba/link/start (unlinked first payer, never finished)` | margin on paid operations (§4.1.3 owner-approved 2026-12-13; no verified payer yet) | ACCOUNT_SESSION, 10/min rate:dba-link, and 10 pending states per account |
| `dba_link_bootstrap_failed` | 23.70 µ$ | — | `POST /api/dba/link/finish (unfunded first payer, 402 after OIDC)` | margin on paid operations (§4.1.3 owner-approved 2026-12-13; unfunded payer returns 402) | ACCOUNT_SESSION, 10/min rate:dba-link, 10 pending states, and DBA OIDC approval per attempt |
| `dba_link_unlink` | 7.75 µ$ | — | `DELETE /api/dba/link` | prepaid in dba_link (59 µ$) so unlinking always works at zero balance | ACCOUNT_SESSION and 10/min rate:dba-link |
| `account_close` | 8.40 µ$ | — | `DELETE /api/account` | margin on paid operations (must work at zero balance so users can always leave) | ACCOUNT_SESSION; at most once per account |
| `unfunded_revocation` | 6.60 µ$ | — | `DELETE /api/keys/:id`, `DELETE /api/jobs/:name/triggers/:id` (only when the charge cannot be collected) | margin on the paid creation (71 µ$ each); a leaked credential must be revocable at zero balance (§10.2) | one per paid credential, and per-account rate:api (120/min) |
| `auth_logout` | 22.00 µ$ | — | `POST /api/auth/logout` | margin on paid operations (everywhere: ends up to 20 sign-ins, whose rows would be deleted at expiry anyway) | per-account rate:api (120/min) and at most 20 live sign-ins |
| `dba_security_webhooks` | 5.10 µ$ | — | `POST /api/dba/events`, `POST /api/dba/leaked-keys` | operator security service (protects linked accounts and revokes leaked credentials) | issuer-signed DBA JWTs and PUBLIC_LIMITER |

Every stateless/discovery path, quote, dry run, account export, and single-object web-session read
costs strictly less than metering it (0.34–2.30 µ$ vs. 3.15 µ$ to meter), so charging per call
would spend more on ledger bookkeeping than the call itself. The remaining entries have explicit
reasons:

- **DBA link finish** (`POST /api/dba/link/finish`) is not unmetered on success: subsequent links
  prepay `dba_link` (59 µ$) at `start` (its 35 µ$ worst case covers start, OIDC login, and finish),
  and a successful first link pays `dba_link` (59 µ$) atomically on activation.
- **First-link bootstrap failures** (`dba_link_bootstrap_abandoned`, 5.15 µ$; `dba_link_bootstrap_failed`,
  23.70 µ$ including DBA's 15 µ$ OIDC login fee when a verified first payer is unfunded and receives
  402) cannot be prepaid because no payer exists before OIDC completes (owner-approved 2026-12-13
  §4.1.3 exception in `AGENTS.md`). Both are capped to `ACCOUNT_SESSION`, 10 requests/minute, and
  10 pending states per account, and recovered from paid margin (each successful `dba_link` keeps
  about 18.3 µ$ margin after worst-case cost and tally share) behind the $25/30-day cost brake.
- **DBA unlink** (`dba_link_unlink`, 7.75 µ$ base, including ending prose access) is prepaid by `dba_link`'s 20 µ$ local change
  allowance and must stay free so an account with zero balance or a broken/compromised link can
  always disconnect. **Account closure** (`account_close`, 8.40 µ$ idle base, once per account)
  and **DBA security webhooks** (`dba_security_webhooks`, 5.10 µ$, issuer-signed) are likewise
  zero-balance safety invariants.
- **Revoking an API key or a trigger** costs 71 µ$ like any change, except when that cannot be
  collected (empty balance, spent budget, ledger outage): then it is free (`unfunded_revocation`,
  6.60 µ$, once per paid credential), because a leaked credential must be revocable at any time
  (PRINCIPLES.md §10.2). **Signing out** (`auth_logout`) is free, here or in every browser.
- **DBA OIDC sign-in** (`dba_signin_start`, 0.40 µ$ stateless; `dba_signin_finish`, 26.40 µ$
  including DBA's 15 µ$ OIDC login fee) lets users create and access cronly accounts without Clerk,
  bounded by `PUBLIC_LIMITER` and a real DBA OIDC approval per sign-in, and recovered from paid
  margin behind the $25/30-day cost brake.
- **Unfiltered `GET /api/runs`** is metered for every session (Clerk, DBA sign-in, and device
  sessions alike) because scanning up to 100 jobs costs up to 17.55 µ$ (above the 3.15 µ$
  metering threshold). Single-job `GET /api/runs?job=<name>` remains a free single-object read
  for all sessions.

## Verified provider sources

- [Workers](https://developers.cloudflare.com/workers/platform/pricing/)
- [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Queues](https://developers.cloudflare.com/queues/platform/pricing/)
- [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/pricing/)
- [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)
- tally's settlement estimate: `../tally/docs/PLAN.md` §7

Workers: 0.30 µ$/request, 0.02 µ$/CPU-ms. DO: 0.15 µ$/request, 1 µ$/row written,
0.001 µ$/row read, approximately 0.2 µ$/KB-month, 1.5625 µ$/second at 128 MB.
Queues: 0.40 µ$/operation per 64 KB chunk. Dynamic Worker activation: 2,000 µ$/day
per distinct worker. Opus 5.5: 4 µ$/input token, 20 µ$/output, 0.2 µ$/cache read,
5 µ$/five-minute cache write (hold permits 8). Haiku 5.5 eval rates are centralized
beside these. Model choice remains Opus pending the owner-run 100-case comparison.

Fixed costs: cronly's own is its domain, $11.20 a year. The Workers Paid plan, $60 a year, is shared
and belongs to tally. No Workers for Platforms monthly plan is required. Since 2026-12-15 both are
recovered by tally's top-up fee (5% of the credit, at most $5.00; PRINCIPLES.md §4.2.2a), and tally
publishes every bill in `costs.fixed` at
[`GET /v1/prices`](https://tally.devicebasedauth.org/v1/prices). No price here includes a share of
them, so none changed. Every operation except prose sits between its floor and the 50% §4.2.2
margin ceiling (`src/utils/pricing.test.js`); prose is a flat 500 µ$ fee chosen by the owner on
2026-12-14 (AGENTS.md, §4.2.2).

### Delegated job broker (joined J6, private implementation)

Public setup routes and the approval UI are not exposed yet. Automatic renewal at two-thirds
lifetime and bounded retirement queue processing are implemented privately. A broker setup, explicit
completion, master-key rewrap or renewal prepays one 102 µ$ operation (`dbaJob`), plus normal incoming
DBA verification fees. Job and authorizing-key budgets apply. Setup/renewal limits issuer
retries to three; setup also covers at most five retirement attempts. Unknown approvals retain
their encrypted key until safe expiry. HTTP waits run outside Durable Objects. Root charges
its own normal issuance/renewal prices from the linked DBA balance; sibling calls charge
their normal prices separately.

An HTTP run using a whole Authorization template such as `{{dba.hashbin.org}}` (any registered
site) reserves an
additional 22 µ$ before signing. The bound covers six fresh proofs (including redirects/nonce
retries), six hold-counter writes, eighteen private calls, bounded crypto/DO time and reads.
Its rounded cost is 12 µ$; 22 µ$ is the smallest integer price meeting the floor with the tally term. A customer
JavaScript action never receives the job key, credential or proofs.

Renewal preserves the approved key/account/cid and may only retain narrowed permission. A
refusal or three failed attempts stops further automatic billing and requires reapproval; the
old credential/key stays available for self-revoking the same cid, including a lost renewal
reply. No failed operation starts another fee by choosing a new background operation id.

Maintenance uses one secret-free queue message and the original operation id across retries
and redelivery. A failed or interrupted send pauses maintenance for owner recovery; watchdogs
retain the key and expose the pause. No empty-wallet retry loop or new background fee is
started. Private state (20 KiB), a 1 KiB revocation watch, and bounded expiry/schedule/outbox/
watchdog metadata fit the existing 25 KB-month allowance even across a short February.
