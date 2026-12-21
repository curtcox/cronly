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
| What is done, what blocks launch, what's next? | [`TASKS.md`](TASKS.md) (the only source of truth for status; see Work tracking) |
| Design | [`todo/master_plan.md`](todo/master_plan.md) |
| Prices, costs and why | [`docs/business/pricing.md`](docs/business/pricing.md) |
| Why something finished was built the way it was | `done/<plan>.md` |
| Evidence that a row was accepted (dated records) | [`docs/acceptance/`](docs/acceptance/README.md) |

## Pushing

Every push to `main` deploys production (`.github/workflows/deploy.yml`). Work directly on
`main`: commit and push without asking, in small commits. There is one real user (the owner),
and easy iteration matters more than keeping the site up, so fix a broken deploy forward. This
is money code, so run `npm test`, `npm run lint` and `npm run check:arch` before every push. Use a branch or pull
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
[Tasklines](https://github.com/curtcox/todo/blob/v0.1.0/docs/formats/tasklines.md) list:
the only record of what is done, in progress and left. Tasks keep the stable IDs STATUS.md
gave them (`D…` decisions, `L…` launch blockers, `S…` soon after launch, `B…` backlog) as
names: `^L3`. Run the command line as `npx tasklines` (below as `tl`). Use it instead of
editing the list by hand when it can make the change: its edits are read back and refused if
anything else would change.

1. At the start, `tl next --who claude` lists what you can do (a hook prints it).
   `tl show REF` explains a task.
2. Before working on a listed task, claim it: `tl start REF --who claude`. Commit the claim
   on its own.
3. Add a note for the next session only when there is something it needs:
   `tl note REF "…"`, one line. Notes say what is true now and what is left; history is in
   git, and evidence goes in `docs/acceptance/`.
4. Finish with evidence, in the commit with the work: `tl done REF --note "…"`. Or give it
   back with a reason: `tl release REF --who claude --note "…"`. Name the task's ID in the
   commit message (`L5: pause jobs on insufficient balance`).
5. New work found along the way: `tl add "Title" [fields]`, with `after:` or `needs:` if it
   waits on something. Don't start it unless asked.

- Never tick a task assigned to someone else, or tagged `#external`; add a note instead.
  Tasks needing dashboards, credentials or legal decisions are `who:curt`: prepare
  everything that can be prepared in code, then say what's left for them.
- Never use `--force` to get past a refusal without saying why in a note.
- Steps within one session stay in the session's own todo list, not here.
- Never put secrets in the list. Name what is needed: `needs:"npm token"`.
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
  verifies one. Its 100 µ$ charge commits with link activation against the verified payer's
  cronly allowance. An unfunded payer gets 402 with no active link or charge; failed and
  abandoned initial sign-ins are free. Requests remain account-session-only, limited to 10
  link requests per minute and 10 pending states per account. Later links remain prepaid. Plan:
  review recovery of this bounded authentication bootstrap cost with the unmetered-operation
  comparison. Task: `^unmetered-ops`.

From the first audit against the default branch on 2026-12-09. Each entry is backed by evidence in
this repository; rules not yet checked are listed separately. Remove an entry when it is fixed.

- **§4.2.2** Three SKUs are above the ceiling, two with no reason listed (docs/business/pricing.md).
  "Change" is 100 µ$ against 20 µ$ (about 78%), and DBA link start is 100 µ$ against 35 µ$ (about
  62%). Prose (500 µ$ against 64 µ$, about 87%) is a flat fee the owner chose on 2026-12-14 when
  prose moved to devicebasedauth.org's broker, over pricing it at its floor. Plan: lower "change"
  toward its floor or list it as an abuse deterrent, and price link start on its own. Task:
  `^sku-ceiling`.
- **§9.2** You can only create an account by signing in through Clerk (invite, email code or
  Google; docs/ops/launch.md). Device sign-in needs the DBA account "already linked … from a
  regular sign-in" (docs/devicebasedauth.md). Export, close, API keys and DBA link are
  `ACCOUNT_SESSION` only, which never accepts a device session. Device reads cost 28 µ$ each,
  while Clerk-session reads are free. Plan (owner decision 2026-12-09: cronly works with DBA alone,
  without Clerk): let a DBA identity create the account and reach every account route, export
  included, and price reads the same whichever session makes them (§4.2.3a). Task:
  `^dba-only-accounts`.
- **§4.3.1** The $300/year loss budget is stated in `docs/ops/loss-budget.md` and enforced by the
  $25/30-day brake (`lossBudgetCentsPerYear` / `projectionBrakeCents` in `src/utils/cost-policy.js`),
  but Cloudflare billing alerts are still an open owner step (task L12 in TASKS.md). Plan:
  configure Cloudflare billing notifications. Task: `^billing-alerts`.
- **§4.3.5** The reserve model (`docs/business/reserve.md`, $311.20 target before revenue,
  excluding user balances) and public books (`/api/books`, `/books.html`) are published, but the
  first owner-confirmed quarterly price review has not yet been recorded in
  `docs/business/reviews.md`. Plan: record the first confirmed review and reserve held. Task:
  `^review-log`.
- **§4.1.2** Some operations are unmetered with no documented cost comparison: web-session reads,
  cron explain, quotes, dry runs, and DBA link finish and unlink ("Bounded fixed operating cost").
  Plan: document the metering-versus-fixed-charge comparison, or meter them. Task:
  `^unmetered-ops`.
- **§4.2.3** Prices are hand-set "approved launch defaults, corrected upward", not generated from
  the cost model. The CI floor test exists (src/utils/pricing.test.js), but there is no warning
  above the ceiling. Plan: generate the prices and add a ceiling warning. Task: `^price-generator`.
- **§4.1.7** Meters are reconciled daily against Cloudflare analytics only. Reconciling against
  real bills has not started (task S3 in TASKS.md). Plan: reconcile against invoices monthly, and treat
  any gap as underpricing. Task: `^invoice-reconcile`.
- **§3.3.1, §3.3.3** There is no written protocol spec or conformance vectors, only the generated
  frontend/openapi.json. There is also no self-hosting guide: docs/ops/launch.md is the owner's
  runbook. Plan: add spec/ with vectors (actions, triggers, quotes, holds) and a fork and
  self-host guide. Task: `^protocol-spec`.
- **§13 and AGENTS.md "When in doubt … do what hashbin does"** This line would carry over
  hashbin's whole-cent money and Clerk-required sign-in. Read it as applying after
  PRINCIPLES.md.

Not yet audited: §3.3.2, §3.3.4, §4.1.3, §4.1.4, §4.1.6 (prices are public at
`/api/public/config`, without operator and platform labels), §4.3.2, §8.3.3, §8.3.4, §10.2, §11.
