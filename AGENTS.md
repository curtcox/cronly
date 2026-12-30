# Working in this repository

Guide for coding agents and new contributors. `CLAUDE.md` points here, so keep this file
current instead of copying it.

cronly.org ("cron only") is a pay-as-you-go scheduling service. Customers define named actions
(HTTP requests or JavaScript), the variables and secrets they use, and when they run (cron,
on demand, or webhook). It runs on Cloudflare Workers, Durable Objects and Queues, with Clerk
for sign-in, tally (`../tally`, the shared ledger) for users' money, and Claude for prose ↔ cron.
cronly meters spending locally against a tally lease through the vendored client in
`src/vendor/tally/` (sync with `npm run client:sync` in ../tally); it never talks to Stripe.

It is a sibling of hashbin.org (`../hashbin.org` on the owner's machine). When in doubt about a
convention, do what hashbin does, and port its code (auth, scopes, payments, local mode)
rather than rewriting it.

## Start here

| Question | Answer lives in |
|----------|-----------------|
| What is done, what blocks launch, what's next? | [`TASKS.md`](TASKS.md), kept in step with todospace.org, which gives the work out (see Work tracking) |
| Design | [`todo/master_plan.md`](todo/master_plan.md) |
| Prices, costs and why | [`docs/business/pricing.md`](docs/business/pricing.md) |
| Why something finished was built the way it was | `done/<plan>.md` |
| Evidence that a row was accepted (dated records) | [`docs/acceptance/`](docs/acceptance/README.md) |

## Pushing

Every push to `main` deploys production (`.github/workflows/deploy.yml`). Work directly on
`main`: commit and push without asking, in small commits. There is one real user (the owner),
and easy iteration matters more than keeping the site up, so fix a broken deploy forward. This
is money code, so run `npm test`, `npm run lint` and `npm run check:arch` before every push. Browser
tests run in shards at the same time when each has its own `CRONLY_E2E_SLOT` (`playwright.config.js`). Use a branch or pull
request only when the owner asks for one or a change needs their review first.

## Conventions

Cross-site response and discovery conventions: [DBA spec/conventions.md](../device-based-auth/spec/conventions.md). Existing field names remain aliases.

- **JavaScript:** ES modules, async/await, JSDoc on exported functions. Files kebab-case,
  classes PascalCase. Comments explain *why*.
- **Tests sit beside the code** as `name.test.js` (Vitest). Durable Objects are tested by
  constructing the class with an in-memory storage stub.
- **Every API route declares its access and handler** in [`API_ROUTES`](src/api/routes.js).
  The Worker dispatches the declared function after checking access. A test checks every entry.
- **Durable Object JSON RPCs** declare each operation in the receiving object's map. Call them
  through [`doRpc`](src/rpc/rpc-client.js) with the binding and operation names at the call site.
  Run `npm run rpc:generate` after changing a map. Runtime and source checks use the generated wire
  names, and a test compares them with the server maps.
- **Money is integer micro-dollars (µ$).** Rates live only in `src/utils/cost-policy.js`,
  prices only in `src/utils/pricing.js`, model rates only in `src/utils/llm-policy.js`. Round
  costs up. Never let an operation that costs cronly money run before its maximum price is
  held from the balance.
- **Operation rules live in [the registry](src/utils/operation-registry.js).** Declare each
  operation's cost and price formulas, surcharge eligibility, public quote inputs, and billing
  mode there. Use `meterQuote()` for previews and `metered()` inside the account transaction for
  charges and holds. Keep request validation and receipt replay with the operation's caller.
  Start external work after the prepaid transaction commits, and settle durable holds against
  their original amount.
- **Every price must pass the price-floor test** (`price × revenueKept ≥ 1.5 × worst-case cost`).
- **Secrets** never appear in logs, responses or the repo. Customer secrets are encrypted at
  rest and decrypted only in the executor. Worker secrets are listed in `wrangler.toml`'s
  comment block and pushed by CI.
- **Prose never applies changes by itself.** LLM output becomes a proposal; applying it is a
  separate, billed API call.
- **Frontend:** no framework, no bundler. Escape anything dynamic before `innerHTML`.
- **File sizes** have per-type limits (source code 32 KiB, HTML/CSS 64 KiB, prose 48 KiB, data
  64 KiB, raster images 256 KiB, and 256 KiB for the generated `frontend/openapi.json`; the full
  list is `RULES` in `scripts/check-file-sizes.mjs`). When a file outgrows its limit, split it.
  `scripts/file-size-baseline.json` is empty; it only grandfathers files when a new or tighter
  rule arrives (`--write-baseline`), and those may not grow. After shrinking one, run
  `npm run check:file-sizes -- --update-baseline`.
  Never raise or add baseline entries to make a check pass. `npm install` enables the pre-push
  hook in `.githooks/`, which also rejects big files committed and deleted again before a push.
- **Errors** are JSON `{ error, code, ... }` with the right HTTP status; `402` for balance or
  budget refusals.

## Import layers

Production modules in `src/` may import within their own layer and from the layers below.

| Layer | May import |
|---|---|
| Worker entry points (`index.js`, `platform.js`) | API, auth, executor, Durable Objects, services, RPC, utils, vendor |
| `api/` (HTTP and MCP routing) | Auth, executor, services, RPC, utils, vendor |
| `auth/` (request identity and access checks) | Services, RPC, utils, vendor |
| `executor/` (runs and external work) | Services, RPC, utils, vendor |
| `durable-objects/` (persistent state and transactions) | Services, RPC, utils, vendor |
| `services/` (shared domain logic and service adapters) | RPC, utils, vendor |
| `rpc/` (checked client and wire contract) | Utils |
| `utils/` (shared primitives and policies) | Vendor |
| `vendor/` (upstream libraries) | Other vendored modules |

Use the checked RPC client for JSON calls into account and job state. The generator reads the
Durable Object maps at build time. The Worker loads their operation names from the generated
contract. The docs search adapter in `services/docs-mcp.js` also uses the shared vendored Docs Kit
module at `frontend/docs-kit/docs-mcp.js`. Tests and repository scripts can import any layer.

## Work tracking

Work is tracked in [TASKS.md](TASKS.md), a
[Tasklines](https://github.com/curtcox/todo/blob/82743030a7407ae35a89abcde853a261e8251a09134b2a2c74a07f55ff42eede/docs/formats/tasklines.md) list
of what is done, in progress and left. todospace.org holds its unfinished tasks too, in the queue
`cronly` of the owner's organization, and gives them out; a sync copies changes each way. Tasks keep the stable IDs STATUS.md
gave them (`D…` decisions, `L…` launch blockers, `S…` soon after launch, `B…` backlog) as
names: `^L3`. Run the command line as `npx tasklines` (below as `tl`). Use it instead of
editing the list by hand when it can make the change: its edits are read back and refused if
anything else would change.

The owner's machine has todospace's command line signed in as `../todospace-instance/ts` (below as
`ts`; `ts help OPERATION` shows its flags).

1. See that nobody here holds a task: `ts leases`. Sessions on one machine share a sign-in, and it
   holds one task at a time. Then take one, offering only what an agent can do:
   `ts ask --queues cronly --input '{"status":{"capabilities":["js","tests","docs"]}}'`.
   `tl show REF` explains a task, and `tl next --who claude` (a hook prints it) lists what there is.
   Don't claim it with `tl start`: the sync marks it in progress.
2. Send `ts heartbeat` at least every 20 minutes while you work. Give back what has to wait, or
   needs the owner, with `ts release --reason "…"`, and don't ask again in that session: it may be
   given to you again.
3. Add a note for the next session only when there is something it needs:
   `tl note REF "…"`, one line. Notes say what is true now and what is left; history is in
   git, and evidence goes in `docs/acceptance/`.
4. Finish with evidence: commit the work, naming the task's ID in the message (`L5: pause jobs on
   insufficient balance`), then `ts report_done` with that commit and a short note. The note goes
   into TASKS.md, which is public.
5. Sync before you push: `ts sync "$PWD/TASKS.md" --queue cronly`. Look at the diff, and commit TASKS.md with
   `TASKS.md.sync.json`. It exits with 1 while it lists tasks it can't send; that is no failure.
   When both sides changed something, ask the owner rather than choose with `--prefer`.
6. New work found along the way: `tl add "Title" [fields]`, with `needs:`, and `after:` if it
   waits on something; the sync sends it. Don't start it unless asked.

Without that sign-in, when todospace.org can't be reached, or for a task the sync lists as not
reported, work from the list alone: `tl start REF --who claude`, committed on its own, then
`tl done REF --note "…"` in the commit with the work, or `tl release REF --who claude --note "…"`.
Say that it is still to be synced.

- When the owner answers a decision task in a session, tick it and quote the answer. "Not now"
  is an answer too: `tl defer REF --until DATE`, or `--after NAME` for what it waits for.
- `[/]` means someone is working on it now. When work stops, release it and say what is left.
- Put notes in single quotes, or the shell replaces `$` and backquotes.
- Never finish a task assigned to someone else, or tagged `#external`, in either place; add a note instead.
  Tasks needing dashboards, credentials or legal decisions are `who:curt`: prepare
  everything that can be prepared in code, then say what's left for them.
- Never use `--force` to get past a refusal without saying why in a note.
- Steps within one session stay in the session's own todo list, not here.
- Never put secrets in the list. Name what is needed: `needs:"npm token"`.
- Move finished tasks out only with `tl archive` (to [`TASKS-done.md`](TASKS-done.md)), and only
  when asked: it refuses any task that something left in the list still names.
- CI runs `tl check --strict`, so the list must stay free of warnings.
- `todo/<plan>.md` files hold the design and are written to be picked up cold; their tasks
  link to them. When a plan is fully done, `git mv` it to `done/` in the commit that ticks
  its task.

## Ecosystem principles

This repository is part of the 256t ecosystem and follows
[PRINCIPLES.md](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/PRINCIPLES.md).
Where these instructions and the principles disagree, the principles win unless a deviation below
says otherwise. Do not add an undeclared deviation: if a task needs one, ask the owner, and record
it here once approved (PRINCIPLES.md §13).

### Deviations

- **§4.1.3 (owner approved 2026-12-13)** First-time DBA linking has no payer until OIDC
  verifies one. Its `dba_link` (59 µ$) charge commits with link activation against the verified
  payer's cronly allowance. An unfunded payer gets 402 with no active link or charge; failed and
  abandoned initial sign-ins are free (5.15 µ$ abandoned, up to 23.70 µ$ failed with DBA's 15 µ$
  OIDC login; documented and measured in `docs/business/pricing.md`, `src/utils/free-paths.js`,
  and `src/free-paths.test.js`). Requests remain account-session-only, limited to 10 link requests
  per minute and 10 pending states per account, and recovered from paid margin behind the cost
  brake. Later links remain prepaid.

From the first audit against the default branch on 2026-12-09. Each entry is backed by evidence in
this repository. Remove an entry when it is fixed.

- **§4.2.2** One SKU stays above the 50% margin ceiling by owner decision: prose (500 µ$ against
  64 µ$, about 86%) is a flat fee the owner chose on 2026-12-14 when prose moved to
  devicebasedauth.org's broker, over pricing it at its floor. `change` (71 µ$ on its 42 µ$
  absorbed worst case), `dba_link` (59 µ$ on 35 µ$) and `one_shot` (58 µ$ on 34 µ$) are all under
  the 50% ceiling (`src/utils/pricing.test.js`).
- **§4.3.1** The $300/year loss budget is stated in `docs/ops/loss-budget.md` and enforced by the
  $25/30-day brake (`lossBudgetCentsPerYear` / `projectionBrakeCents` in `src/utils/cost-policy.js`),
  but Cloudflare billing alerts are still an open owner step (task L12 in TASKS.md). Plan:
  configure Cloudflare billing notifications. Task: `^billing-alerts`.
- **§4.3.5** The reserve model (`docs/business/reserve.md`, $311.20 target before revenue,
  excluding user balances) and public books (`/api/books`, `/books.html`) are published, but the
  first owner-confirmed quarterly price review has not yet been recorded in
  `docs/business/reviews.md`. Plan: record the first confirmed review and reserve held. Task:
  `^review-log`.
- **§4.1.7** Meters are reconciled daily against Cloudflare analytics only. Reconciling against
  real bills has not started (task S3 in TASKS.md). Plan: reconcile against invoices monthly, and treat
  any gap as underpricing. Task: `^invoice-reconcile`.
- **§13 and AGENTS.md "When in doubt … do what hashbin does"** This line would carry over
  hashbin's whole-cent money and Clerk-required sign-in. Read it as applying after
  PRINCIPLES.md.

- **§4.1.4** Curt approved keeping receipts and audit rows in cronly without a storage charge.
  The measured cost of metering a charge exceeds the storage cost of these small records
  (`docs/acceptance/2026-12-25.md`). Definitions are tracked separately in `^hashbin-storage`.

- **§3.3.2** Curt approved using Cloudflare Workers, Durable Objects, Queues and Worker Loader directly
  until cronly has a second runtime to support. This exception covers runtime APIs. Service integrations
  continue to use their provider adapters.

The full audit is in `docs/acceptance/2026-12-25.md`.
