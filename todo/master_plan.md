# cronly master plan

cronly ("cron only") is a pay-as-you-go scheduling service at `https://cronly.org`. A customer
defines **named actions**, the **variables** and **secrets** those actions use, and **when**
they run: on a cron schedule, on demand from the web UI, or from a webhook. cronly runs them,
logs what happened, and charges the customer's prepaid balance a few micro-dollars per run.

It is a sibling of [hashbin.org](https://hashbin.org) and copies its shape: Cloudflare Workers
and Durable Objects, Clerk for sign-in, a prepaid balance (no subscription), integer money, and
an API built for scripts and agents. Where hashbin decided something already (local mode, route
access table), cronly reuses the decision and the code rather than reopening it.

Users' money lives in [tally](https://tally.devicebasedauth.org), the shared ledger, since
2026-12-09 (task L3). A user adds money there and sets aside an allowance for cronly; cronly
spends from that allowance and never talks to Stripe.

Status of every item lives in [`TASKS.md`](../TASKS.md); this file holds
the design. Pricing numbers and their derivation live in
[`docs/business/pricing.md`](../docs/business/pricing.md).

---

## 1. Principles

1. **Cron plus the least that makes it a service.** Actions, variables, secrets, schedules,
   logs, budgets, a balance. No workflows, no DAGs, no chaining, no retries-with-backoff
   language, no templates gallery. Anything else a customer wants they can build as an action.
2. **No account can cost more than it paid.** Every operation that costs cronly money is
   priced above its worst-case marginal cost and is **reserved from the balance before it
   runs**. A balance can never go negative. Unattributable traffic (anonymous requests, bad
   webhook tokens) is bounded by rate limits and counted as fixed cost.
3. **Profit grows with volume.** Every metered unit (run, CPU-ms, change, prose request) has
   a positive margin. Fixed costs are small, so total profit = volume × unit margin − fixed.
4. **Thin margins, shown openly.** Target roughly 1.5–2× worst-case marginal cost, not 10×.
   The pricing page shows our cost estimate beside the price.
5. **Agents and scripts are first-class users.** Everything the web UI does is a JSON API
   call; every mutating call can be quoted first; every response says what it cost.
6. **Prose is a convenience, never an authority.** An LLM can translate prose to cron and
   propose changes, but a person (or the calling agent) confirms every change, and the
   deterministic cron engine is the only thing that decides when a job fires.

## 2. Concepts

| Concept | What it is | Example |
|---------|------------|---------|
| **Variable** | Named plain value, readable through the API, usable in templates | `base_url = https://api.example.com` |
| **Secret** | Named value, write-only after creation, encrypted at rest, redacted from logs | `api_token` |
| **Action** | Named thing to do: an HTTP request template or a JavaScript module | `ping-health`, `nightly-report` |
| **Job** | An action plus *when*: a cron expression and time zone, plus policies and a budget. One action can have several jobs. | `ping-health` every 5 min, `America/Chicago` |
| **Trigger** | A way to run a job now: "Run now" in the UI, `POST /api/jobs/{name}/run`, or a webhook URL with a trigger token | `https://cronly.org/hook/tk_…` |
| **Run** | One execution of a job, with its log, outcome and cost | run `r_01J…` at 2026-11-16T09:00Z, 200 OK, 79 µ$ |
| **Budget** | Limits on what a job may spend: per run, per day, per month | max 1,000 µ$/day |
| **Balance** | The user's cronly allowance in tally, in micro-dollars, including what is held for runs | $4.81 |

Names are `[a-z0-9-]{1,64}`, unique per account. The API addresses things by name so scripts
and agents don't have to track IDs; stable IDs exist too.

### 2.1 Templates

Variables and secrets reach actions through one tiny substitution syntax, with no logic:

- `{{var.NAME}}`, `{{secret.NAME}}`
- built-ins: `{{run.id}}`, `{{run.scheduled_at}}` (ISO 8601), `{{run.trigger}}`
  (`schedule` | `manual` | `webhook`), `{{job.name}}`, `{{account.id}}`
- `{{input.FIELD}}` for webhook-triggered runs: top-level fields of a JSON body sent to the
  hook (size-capped, strings only), so a web page can pass a value through

Unknown names are an error when the action is saved, not when it runs.

### 2.2 Action types

**HTTP action** (launch): method, URL, headers, body, timeout (1–30 s), success rule (status
ranges, default 2xx), and `follow_redirects`. Templates allowed in URL, headers and body.
Redirect following is capped at five hops, checks every destination and strips
headers on an origin change. Method/body rewrites follow the
[Fetch redirect rules](https://fetch.spec.whatwg.org/#http-redirect-fetch), including
preserving HEAD on 303; discarded bodies lose their representation headers.

**JavaScript action** (launch, after HTTP): an ES module whose default export is
`async run(ctx)`. `ctx` holds `vars`, `secrets`, `run`, `input`, and a `fetch` routed through
cronly's outbound gateway. The return value (JSON, size-capped) and `console.log` output go into
the run log. Each action declares a **CPU limit** (10 ms–30 s) and a **subrequest limit**
(0–50); both are priced. Source size cap 256 KB, no npm resolution (bundle it yourself).

No other action types (email, SMS, queues) at launch. Customers call those services over HTTP.

### 2.3 Job policies (the only knobs)

| Policy | Values | Default |
|--------|--------|---------|
| `timezone` | IANA zone; DST handled by the cron library | `UTC` |
| `overlap` | `skip` (don't start if the previous run is unfinished) or `allow` | `skip` |
| `missed` | `skip` or `run_once` after an outage longer than one interval | `skip` |
| `retries` | 0–3 immediate retries on failure; each retry is billed as a run | 0 |
| `enabled` | on / off | on |
| `budget` | max per run (derived, read-only), per day, per month, in µ$ | none beyond balance |

Minimum interval is one minute (standard 5-field cron). 6-field (seconds) cron is rejected.
Runs start within a few seconds of the scheduled minute; the docs say so plainly.

## 3. Architecture

```
            ┌──────────── cronly.org (main Worker) ────────────┐
 browser ──▶│ static frontend · /api/* · /hook/* · /mcp         │
 scripts    │ Clerk & DBA webhooks · route access table         │
 agents     └──────┬──────────────────────┬──────────────────────┘
                   │                      │
           ┌───────▼────────┐     ┌───────▼────────┐
           │ AccountDO      │◀───▶│ JobDO (1/job)  │── alarm at next fire
           │ (1/account)    │     │ run history    │
  tally ◀──│ lease, holds,  │     └───────┬────────┘
           │ receipts       │             │ enqueue run (reservation id)
           │ actions/vars/  │     ┌───────▼────────┐
           │ secrets/jobs   │     │ Queue: runs    │
           │ API keys       │     └───────┬────────┘
           │ audit log      │     ┌───────▼────────────────┐
           └────────────────┘     │ executor (queue)       │
                                  │ HTTP: fetch directly   │
                                  │ JS: sandboxed isolate ─┼──▶ outbound gateway ──▶ internet
                                  └────────────────────────┘
```

- **AccountDO** (one per account, SQLite-backed) is the source of truth for definitions and
  metering: the tally lease, holds, receipts, actions, variables, encrypted secrets, jobs (with
  their computed next fire time for the "upcoming" view), API keys and the change audit log. It is
  the only place in cronly that spends, so reservation and settlement are transactional.
- **tally** holds the money. AccountDO charges against a local lease of the user's cronly
  allowance (the vendored client in `src/vendor/tally/`) inside its own storage transaction. A
  short lease rolls the transaction back, is renewed from tally outside it, and the operation runs
  again. Charges settle with tally in batches. When tally can't be reached to renew a lease, paid
  work is refused with 503 `ledger_unavailable`.
- **JobDO** (one per job) owns the job's **alarm** and its **run history**. Splitting per job
  keeps a busy account from making one object hot and keeps each job's log storage separate
  (Durable Object storage is capped per object).
- **Runs go through a Queue** so no Durable Object stays awake while an outbound request
  waits. Durable Objects bill wall-clock duration; Workers bill CPU. A 30 s fetch held in a DO
  would cost ~47 µ$ — more than the price of a run.
- **The executor** (the same Worker's queue handler) consumes the queue, renders the template (secrets decrypted only here,
  only for this run), performs the action, redacts secrets from what it logs, and reports the
  result to the JobDO, which asks the AccountDO to settle.
- **Cron Triggers are not used for customer schedules** (Cloudflare allows only a few per
  Worker). Each JobDO's alarm is the schedule. One platform Cron Trigger runs the daily
  cost monitor.

### 3.1 Life of a scheduled run

1. JobDO alarm fires for scheduled time `T`. Run id = `job_id:T` (stable, so an alarm that
   fires twice cannot run or charge twice).
2. JobDO asks AccountDO to **reserve** the job's max run price (§6). AccountDO checks, in one
   transaction: balance − holds ≥ price, job's daily and monthly budget not exceeded, reservation
   id not already used. On success it records a hold.
3. On refusal the JobDO **pauses the job** (`paused: insufficient_balance` or
   `paused: budget_day` / `budget_month`), writes one log entry, and stops scheduling runs while paused.
   Money is added in tally, which does not tell cronly, so a balance pause looks again hourly and
   ends early when a lease tally had refused is granted, or when the user resumes the job. A budget
   change or the next budget window (daily/monthly reset alarm) resumes a budget pause. New money
   and cost-brake recovery each persist one bounded, versioned account wake batch, separate from definition
   edits. Delivery targets its own pause reason, preserves other pauses/schedules and
   retries safely after partial delivery or restart without delaying hold expiry.
   Pausing instead of logging every skipped run keeps a broke account from costing anything.
   HTTP schedules that require `{{input.FIELD}}` also pause (`missing_input`) with
   one unpaid log, since cron cannot supply webhook input. Correct the action and
   save its job to resume, or leave cron blank for manual/webhook-only use. Manual
   runs with supplied input remain available while the schedule is paused.
   Publish the pause before committing it in JobDO so a failed publication leaves
   the due schedule available for alarm redelivery without requiring a paid hold.
4. JobDO computes the next fire time, sets its alarm, and enqueues the run.
5. Executor runs the action and posts the result (status, timing, excerpts, CPU used,
   subrequests) to the JobDO.
6. JobDO stores the run record and asks AccountDO to **settle**: charge actual cost (never more
   than the hold), release the rest, write a receipt. The observed result is durable
   before settlement; Queue redelivery or the pending alarm can finish a staged completion
   after an outage without repeating external work. Configured retries are reserved
   before their failed parent finalizes, with the original input and key cap, a deterministic
   child run id and a separate reservation. Budget, revoked/expired-key and invalid-input refusals end that
   retry; transient dispatch failures remain recoverable.
7. A hold older than the maximum run time + margin is settled at the full held amount by an
   AccountDO alarm (the run's result was lost; we did the work, or may have).

On-demand runs (UI, API, webhook) enter at step 2 with a fresh run id.

### 3.2 Time and cron

- Library: [`croner`](https://github.com/hexagon/croner) in the Worker for next-fire
  computation with IANA time zones; [`cronstrue`](https://github.com/bradymholt/cRonstrue) for
  deterministic, free cron → English in both the UI and API. Pin versions; both are small,
  dependency-free and run in Workers (verify during L6).
- Upcoming runs and projections are computed from the cron expression, not stored per run.

### 3.3 Secrets

- Encrypted with AES-256-GCM. Key per account derived with HKDF from a Worker secret
  (`SECRETS_MASTER_KEY`) and the account id. Ciphertext lives in AccountDO.
- Write-only: the API returns name, created/updated time and a fingerprint, never the value.
- Decrypted only inside the executor for the run that needs it or a separately reserved
  key-rotation operation.
- Redaction: before anything is logged, every secret value used by the run (and its URL- and
  base64-encoded forms, including JSON escapes) is replaced with `«secret:NAME»`.
  Scrub complete values before excerpt/size limits; JS console and return-value
  capture apply the same redactor inside the sandbox before truncating output.
- Key rotation is S1 (re-encrypt under a new master key version), not launch. The
  implementation uses an atomic `SECRETS_KEYRING` binding and a separately held,
  `secrets:write`-scoped rotation endpoint. See [operator procedure](../docs/ops/secret-rotation.md).

### 3.4 JavaScript sandbox

User code must run in an isolate that has **no bindings** except the values cronly passes,
with **enforced CPU and subrequest limits**, and whose outbound traffic goes through a
cronly-controlled gateway (the `OutboundGateway` entrypoint) that counts subrequests, enforces the destination rules in §8,
and strips cronly's own hosts.

**Selected in D2/L10: Dynamic Worker Loader.** Each account/action version has a
content-addressed isolate supplied at load time. Its version includes the source,
limits, trusted wrapper and redactor. `globalOutbound: null` blocks native networking;
the wrapper supplies only the scoped gateway capability. Loader and entrypoint limits
set `cpuMs` and `subRequests`; the gateway separately enforces the action's counted
outbound allowance. No Workers for Platforms dispatch namespace is used.

Local execution, network denial and gateway counting are verified. Production CPU
enforcement still requires the live L10 acceptance in [the launch handoff](../docs/ops/launch.md).
Pricing (§6) holds the CPU limit plus the 2,000 ms Cloudflare allows past it, then charges the
CPU time a tail reports for the run (S2; details in [pricing](../docs/business/pricing.md)).

Dynamic Worker activation is held on every run and charged once per account/action
version and UTC execution-claim day. Record paid activation atomically with
settlement so concurrent runs share one charge and a fully refunded safety-braked
claim cannot discount later execution. Queue delay across midnight changes the
activation day while preserving the reservation's job/key budget day and month.

### 3.5 Prose (Claude)

Three endpoints, all metered and all reserved before the call (§6):

| Endpoint | In | Out | Side effects |
|----------|----|-----|--------------|
| `POST /api/prose/to-cron` | text, time zone | cron, explanation (deterministic, from cronstrue), next 5 fires, confidence, alternatives | none |
| `POST /api/prose/ask` | a question ("what runs tonight?", "what will next month cost?") | answer with cited jobs/runs | none (read-only tools over the account) |
| `POST /api/prose/change` | an instruction ("move the report to 7am weekdays and pause the pinger") | a **change proposal**: a list of concrete API mutations with a quote | none until applied |
| `POST /api/changes/{id}/apply` | proposal id | applied changes | charged as normal changes |

- Translation is checked deterministically: the returned cron must parse, and the server
  regenerates the English explanation from the cron itself so the user sees what the cron
  says, not what the model claims it says.
- Cron → English is free and needs no LLM.
- Calls go through devicebasedauth.org's Claude broker, never to Anthropic with a cronly key. Each
  account first sets up **prose access**: a credential the owner approves there for the prose model,
  three read-only tools and a monthly budget
  ([setup](../docs/devicebasedauth.md#prose-through-the-claude-broker-dba-b13)). Without it prose
  answers `409 prose_access_needed` before any hold. Model id is one constant in
  `src/utils/llm-policy.js`. **Default `claude-opus-5-5` at low effort**; `claude-haiku-5-5`
  costs ~40× less per token and may be accurate enough for translation — the owner decides
  (task D3) after an eval of ~100 prose/cron pairs.
- Cronly charges a flat fee per request (§6). The model is paid by the owner's provider link or
  devicebasedauth.org balance, and the broker's fee by that balance. Prompt text from the user is
  data; tools only read the caller's own account.

## 4. API and agent surface

Everything is JSON over HTTPS under `/api/`. Access is declared per route in an `API_ROUTES`
table (`PUBLIC`, `SESSION`, or scopes) exactly as in hashbin, and a test fails for an
undeclared route.

### 4.1 Credentials

| Credential | Header | For |
|------------|--------|-----|
| Clerk session | `Authorization: Bearer <clerk-jwt>` | web UI |
| API key | `Authorization: ApiKey crk_…` | scripts, agents, CI |
| Trigger token | in the hook URL: `/hook/tk_…` | webhooks and web pages; can only run one job |
| Local dev | `Authorization: LocalDev <user>` | local mode only |
| devicebasedauth.org device credential | `Authorization: DBA <credential>` + `DPoP: <proof>`, or `Bearer <dba-access+jwt>` | device-bound scripts, agents and browsers; needs a linked account ([plan](dba_integration.md), S5) |

API keys have **scopes** (`read`, `run`, `change`, `prose`, `secrets:write`) and an optional
**spend cap** per day, so an agent can be handed a key that can run jobs and ask questions but
spend at most $0.50/day. Port hashbin's `src/auth/scopes.js` and key storage.

Trigger tokens are stateless: `tk_` + base64url(account, job, token id) + HMAC. Revocation is
a token-id check in the JobDO. Each has its own rate limit (default 10/min) and counts against
the job budget, so one embedded in a public web page can at worst spend the job's budget.
Webhook retries with the same `Idempotency-Key` reuse one rate-limit attempt, including
recovery after a lost reservation response or failed queue dispatch. New operation IDs
consume the token's limit; revocation is checked before every replay.

### 4.2 Conventions every endpoint follows

- Mutations accept `?dry_run=1` → returns the quote and validation result, costs nothing.
- Mutations accept `Idempotency-Key`.
- Responses carry `cost_microdollars` and `balance_microdollars`.
- Errors are `{ error, code, ... }` with the right status; `402` for insufficient balance
  or budget, with the amount needed.
- Plain names in paths: `PUT /api/jobs/nightly-report`.

### 4.3 Endpoints (sketch)

```
GET  /api/account                      balance, holds, runway, monthly spend
GET  /api/quote?op=...                 price of any operation, free
GET|PUT|DELETE /api/variables/{name}
GET|PUT|DELETE /api/secrets/{name}     GET returns metadata only
GET|PUT|DELETE /api/actions/{name}
GET|PUT|DELETE /api/jobs/{name}
POST /api/jobs/{name}/run              run now
POST /api/jobs/{name}/pause|resume
POST /api/jobs/{name}/triggers         create trigger token; DELETE to revoke
GET  /api/upcoming?from&to             scheduled runs with per-run price and totals
GET  /api/runs?job&status&from&to      recent runs
GET  /api/runs/{id}                    full run log
GET  /api/costs?from&to&group=job|action|day   past spend
GET  /api/projection                   daily/monthly burn, date the balance runs out
GET|PUT /api/config                    whole account as one document (§4.4)
POST /api/cron/explain                 cron → English + next fires, free
POST /api/prose/to-cron|ask|change     §3.5
POST /api/changes/{id}/apply
POST /hook/{trigger-token}             webhook trigger (also accepts GET for dumb clients)
```

### 4.4 Account as code

`GET /api/config` returns actions, variables, jobs and secret *names* as one JSON (or YAML)
document. `PUT /api/config?dry_run=1` returns the diff and its price; `PUT` applies it
atomically. This lets developers keep their cronly setup in git and lets an agent make a
reviewed batch of changes. Each created/updated/deleted item is billed as one change.

### 4.5 For agents and web pages

- `GET /openapi.json` (OpenAPI 3.1) generated from `API_ROUTES` plus schemas; a test fails on
  drift.
- `GET /llms.txt` and `/docs/agents.html`: what cronly is, auth, pricing, the dry-run/quote
  pattern, curl examples.
- **Remote MCP server** at `/mcp` (Streamable HTTP, API-key auth): tools `list_jobs`,
  `upcoming`, `recent_runs`, `get_run`, `explain_cron`, `prose_to_cron`, `quote`, `apply_change`
  (always quote first), `run_job`, `balance`. Same scopes and spend caps as the key.
- Tiny browser snippet `/sdk/cronly.js` (immutable versioned releases with SRI, like hashbin's
  SDK) with `trigger(token, input)`; CORS open on `/hook/*` only.
- Copy-paste curl and `fetch` examples on every action/job page in the UI.

## 5. Web UI

Vanilla HTML/CSS/JS ES modules, no build step, served by the main Worker (hashbin's frontend
conventions, including `escapeHtml`).

- **Header on every signed-in page:** balance, and "Actions run until **Dec 3** at the current
  schedule" (or "for more than a year"). Turns amber under 7 days, red under 1 day or when any
  job is paused for balance. Links to tally to add money.
- **Dashboard:** next 10 upcoming runs with price; last 10 runs with outcome; spend today /
  this month; projected spend this month; paused jobs and why.
- **Jobs:** list with cron, plain-English schedule, next run, last outcome, monthly projected
  cost, budget use. Editor with a cron field, live English and next-5 preview (free, local),
  a "describe it in words" box (prose, metered — shows the price before the call), policies,
  budget, triggers. Show read-only scheduled/manual and webhook maximum holds derived from
  the selected action beside the daily/monthly budgets, including JS activation and retry
  guidance. Translation results show the deterministic explanation, time zone, next five
  fires, confidence, alternatives and actual prose charge. An explicit choice adds the translated
  cron and time zone to the requesting draft; save remains a separate billed confirmation.
  Delayed translations cannot change another editor. Save shows the change price.
- **Actions / Variables / Secrets:** editors; HTTP action editor with "test run" (billed as a
  run); JS editor (textarea + basic highlighting) with CPU/subrequest limits and the per-run
  price they imply.
- **Upcoming:** calendar-ish list for a chosen window with per-run and total cost.
- **Runs:** filterable history; run detail shows rendered request (secrets redacted),
  response excerpt, console output, timing, cost breakdown.
  (Log excerpts total at most 16 KB per run; see §7.)
- **Costs:** past spend by day/job/action; projection by job.
- **Ask:** one prose box for questions and change requests; change proposals render as a
  before/after diff from the reserved account snapshot, with the explanation, expiry, server
  application quote and an Apply button. Show the prose charge separately; a delayed reply
  must not replace a later Ask visit, and no-op proposals need no Apply button.
- **Account:** the cronly allowance, links to tally to add money and see the statement, API keys
  (scopes, spend caps), config export and import, and the devicebasedauth.org link (S5), which is the
  identity that pays. A workspace signed in
  with a DBA device session hides key and link management.
- Public pages: home, pricing (with our cost beside each price), docs, API, agents, terms,
  privacy.

## 6. Pricing and money

Detailed derivation in [`docs/business/pricing.md`](../docs/business/pricing.md). Summary:

- **Unit:** integer micro-dollars (µ$, $0.000001; 1¢ = 10,000 µ$) everywhere. Every cost
  computation rounds **up**.
- **Adding money:** in tally, which takes the card payment, its cost and any refunds. The user
  moves money into a cronly allowance and can withdraw what is unused. Paying needs a linked
  devicebasedauth.org account (`402 dba_link_required` without one).
- **Current prices** (audited in [`docs/business/pricing.md`](../docs/business/pricing.md)
  and enforced by price-floor tests):

| Operation | Price | Worst-case marginal cost (est.) |
|-----------|-------|----------------------|
| HTTP run (scheduled, manual, or retry) | 79 µ$ | 47 µ$ + 1 µ$ tally term |
| Webhook-triggered run | run price + 5 µ$ | run bound + 2 µ$ |
| JS run | 79 µ$ + ceil(0.05 µ$ × CPU-ms used), at least 5 µ$, + 3 µ$ per allowed subrequest | HTTP bound + CPU used + counted gateway |
| JS daily activation | 3,300 µ$ per account/action version/UTC execution day | 2,000 µ$ |
| Change (create/update/delete action, variable, secret, job, key, trigger) | 71 µ$ | 42 µ$ (20 µ$ including billing and audit, plus up to six DBA verifications) |
| Prose request | 500 µ$ flat; the model and the broker's fee are paid separately (§3.5) | ≤ 64 µ$ |
| API reads with an API key | 23 µ$ + 2 µ$ per job scanned for aggregate history | ceil(12 µ$ + 1.2 µ$/job) |
| Web UI reads (except run history across all jobs, charged as an API read), cron explain, quotes, dry runs | free, rate-limited | bounded fixed operating cost |

  Prices for devicebasedauth.org callers, linking, job access, one-shot runs and events are in
  [`docs/business/pricing.md`](../docs/business/pricing.md#current-prices).

  HTTP run charges for 30 days are $0.05688 for an hourly job and $3.4128 for a
  minutely job. Changes, API polling, prose and JS activation are additional.
- **Reservation rule:** an operation runs only after its maximum price is held. Max price is
  computable up front for every operation (runs: from the action's limits; prose: its flat
  fee). Settlement charges `min(actual, held)`.
- **Budgets:** per job per day and per month, enforced in the same transaction as the
  reservation. Per API key per day. Account balance is the final budget.
- **Projection:** for each enabled job, expected runs in the next 30 days (from cron) × max
  run price, capped by its budget; sum per day; runway = (balance − holds) / daily burn,
  shown as a date. Jobs without cron use their trailing 7-day average at the webhook
  maximum, including its surcharge; manual-only activity may cost less.
- **Fixed costs:** cronly's own is its domain. The shared Workers Paid plan belongs to tally, whose
  top-up fee recovers both; the selected Loader adds no Workers for Platforms subscription. See
  the current cost model for provider rates.
- **Price floor:** tests assert
  `price × revenueKept ≥ 1.5 × (ceil(worst-case cost) + ledger term)`, where `revenueKept` is 0.92
  and the ledger term is the price's share of a tally settlement (1 µ$ for most), using constants in
  `src/utils/cost-policy.js`.

## 7. Logs and retention

- Per run: trigger, scheduled/started/finished times, outcome, HTTP status, rendered request
  (redacted), response headers and the first 8 KB of the body (redacted), JS return value and
  console output (8 KB), CPU ms, subrequests, cost.
- Kept 30 days or the last 1,000 runs per job, whichever is fewer; pruned by the JobDO alarm.
  Pending runs, which hold their retries' input, survive these limits until recovery finishes;
  completed log bodies and indexes are then pruned atomically.
  The run price includes this storage. Receipts and the change audit log are kept for the
  life of the account (they are small and needed for billing disputes).
- Export: `GET /api/runs?format=ndjson`.

## 8. Abuse and safety

cronly makes outbound requests on a schedule, so it can be pointed at someone else. Limits:

- Per account: max jobs (100 to start; raise on request), max 1 run/minute/job (scheduled runs
  are compared by their scheduled times, others by when they start), max
  concurrent runs (10).
- Per destination host per account: max 60 requests/minute across all jobs, and at most 4,000
  different hosts a minute.
  HTTP actions and JavaScript gateway requests share the same bucket; DNS names
  with a trailing root-label dot use the same bucket as their undotted spelling.
- New accounts: job limit 10 for the first week. tally caps their top-ups.
- Blocked destinations: cronly's own hosts (no loops through hooks; use "run now"),
  link-local/private address literals, Cloudflare internal hosts. JS outbound goes through the
  gateway, which applies the same rules.
- Response bodies are never executed or rendered as HTML in the UI.
- Cloudflare rate-limiting rules on `/hook/*` and `/api/*` for anonymous and bad-token traffic;
  Cloudflare billing notifications; daily cost reconciliation against Cloudflare analytics
  with an alert and a brake (pause all runs) like hashbin's `projectionBrakeCents`.
- Sign-up starts invite-only (Clerk Restricted mode), as hashbin's L23 decided.
- Terms: acceptable use (no unsolicited load, no attacks, no scraping against robots/ToS),
  suspension policy, refunds.

## 9. Repository layout

```
src/
  index.js              fetch/queue/scheduled handlers, API_ROUTES, DO exports
  platform.js           deployed entry: re-exports index.js plus the OutboundGateway entrypoint for JS
  api/                  definitions, jobs, reporting, prose, config, mcp, dba link and events
  auth/                 Clerk, API keys, scopes, trigger tokens, local auth, devicebasedauth.org
  durable-objects/      AccountDO (metering, definitions, keys), JobDO (alarm, runs), SafetyDO, DBA link/revocations
  executor/             queue consumer, HTTP and JS actions, templates, destinations, redaction, secrets
  services/             cron, reporting/projection, llm client, OpenAPI, cost monitor, config
  utils/                cost-policy.js, pricing.js, llm-policy.js, errors, rpc
  vendor/devicebasedauth/  DBA verifier, vendored unmodified
  vendor/tally/         tally's metering client, vendored unmodified
frontend/               static site, no build: js/ css/ docs/ sdk/ vendor/
tests/                  Playwright browser specs
test-utils/             in-memory DO storage, fake DBA issuer
docs/                   ops guides, pricing, acceptance records, operator profile, DBA reference
todo/ done/             plans
scripts/                deploy, verification, secret rotation, eval, doc and legal generators, file-size check
```

## 10. Build order

Each step has a task in `TASKS.md`. Later steps depend on earlier ones unless noted. The steps are
as first built, except that L3, L9 and L14 describe money and prose as they work now.

1. **L1 Scaffold:** wrangler config (prod + local), Vitest, ESLint, `dev:local` with LocalDev
   auth and dev deposits, CI running lint and unit tests, `/health`.
2. **L2 Accounts and auth:** Clerk session auth, Clerk webhook creates AccountDO, API keys with
   scopes and spend caps, `API_ROUTES` with access declarations and its test.
3. **L3 Money:** µ$ metering in AccountDO against a tally lease, reserve/settle/expire holds,
   receipts, `cost-policy.js`, `pricing.js`, price-floor tests, `/api/quote`.
4. **L4 Definitions:** variables, secrets (encryption, write-only, fingerprints), HTTP actions,
   template validation, change billing, audit log, `?dry_run`, `Idempotency-Key`.
5. **L5 Scheduler:** jobs, croner, JobDO alarms, queue, executor for HTTP actions, redaction,
   settlement, pause-on-refusal, overlap/missed/retries policies, budget windows.
6. **L6 Runs and costs:** run history, retention pruning, `/api/runs`, `/api/costs`,
   `/api/upcoming`, `/api/projection`.
7. **L7 Triggers:** run now, trigger tokens, `/hook/*`, per-token rate limit, CORS, `{{input.*}}`.
8. **L8 Web UI:** every page in §5, balance/runway header, Playwright tests.
9. **L9 Prose:** cron explain (free), Claude broker client, to-cron, ask (read-only tools), change
   proposals and apply, reservation and billing, eval set for to-cron.
10. **L10 JavaScript actions:** sandbox decision (§3.4), outbound gateway, limits, pricing,
    editor. Can start in parallel with L8/L9 once L5 is done.
11. **L11 Agent surface:** OpenAPI generation and drift test, `llms.txt`, agent docs, MCP
    server, `/api/config` import/export, browser snippet.
12. **L12 Safety:** limits in §8, rate-limit rules, reconciliation and brake, invite-only.
13. **L13 Legal:** Terms/Privacy, confirmed operator facts and owner/legal approval.
14. **L14 Production:** cronly.org DNS and Workers custom domain, production Clerk,
    tally service key, end-to-end production test with real money added in tally,
    `verify:production`.

## 11. What is deliberately left out

Job chaining or dependencies; conditional logic in templates; per-second schedules; built-in
email/SMS; teams and shared accounts; subscriptions; free tier; log search beyond filters;
custom domains for hooks; outbound result notifications (make a second action that calls
your own endpoint, or poll `/api/runs`). Each can be a backlog row if customers ask.
