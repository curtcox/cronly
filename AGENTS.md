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
| What is done, what blocks launch, what's next? | [`STATUS.md`](STATUS.md) (the only source of truth for status) |
| Design | [`todo/master_plan.md`](todo/master_plan.md) |
| Prices, costs and why | [`docs/business/pricing.md`](docs/business/pricing.md) |
| Why something finished was built the way it was | `done/<plan>.md` |
| Evidence that a row was accepted (dated records) | [`docs/acceptance/`](docs/acceptance/README.md) |

## Conventions

Cross-site response and discovery conventions: [DBA spec/conventions.md](../device-based-auth/spec/conventions.md). Existing field names remain aliases.

- **JavaScript:** ES modules, async/await, JSDoc on exported functions. Files kebab-case,
  classes PascalCase. Comments explain *why*.
- **Tests sit beside the code** as `name.test.js` (Vitest). Durable Objects are tested by
  constructing the class with an in-memory storage stub.
- **Every API route declares its access** in `API_ROUTES` (`src/index.js`): `PUBLIC`,
  `SESSION`, or scopes. A test fails for any undeclared route.
- **Money is integer micro-dollars (µ$).** Rates live only in `src/utils/cost-policy.js`,
  prices only in `src/utils/pricing.js`, model rates only in `src/utils/llm-policy.js`. Round
  costs up. Never let an operation that costs cronly money run before its maximum price is
  held from the balance.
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

## Plans and status

- STATUS rows have stable IDs: `D…` decisions, `L…` launch blockers, `S…` soon after launch,
  `B…` backlog. Reference them in commits.
- A change that finishes, starts or discovers an item updates its STATUS row in the same commit.
- `todo/<plan>.md` files are written to be picked up cold. When a plan is fully done, `git mv`
  it to `done/`.
- Items owned by `ops` or `legal` need the project owner. Prepare everything that can be
  prepared in code, then say what's left for them.

## Ecosystem principles

This repository is part of the 256t ecosystem and follows
[PRINCIPLES.md](https://github.com/curtcox/Tools-for-pages-with-state-in-URL-fragments/blob/main/PRINCIPLES.md).
Where these instructions and the principles disagree, the principles win unless a deviation below
says otherwise. Do not add an undeclared deviation: if a task needs one, ask the owner, and record
it here once approved (PRINCIPLES.md §13).

### Deviations

From the first audit against the default branch on 2026-12-09. Each entry is backed by evidence in
this repository; rules not yet checked are listed separately. Remove an entry when it is fixed.

- **§4.2.2** Two SKUs are above the ceiling with no reason listed (docs/business/pricing.md).
  "Change" is 100 µ$ against 20 µ$ (about 78%), and DBA link start is 100 µ$ against 35 µ$ (about
  62%). Plan: lower "change" toward its floor or list it as an abuse deterrent, and price link start
  on its own.
- **§9.2** You can only create an account by signing in through Clerk (invite, email code or
  Google; docs/ops/launch.md). Device sign-in needs the DBA account "already linked … from a
  regular sign-in" (docs/devicebasedauth.md). Export, close, API keys and DBA link are
  `ACCOUNT_SESSION` only, which never accepts a device session. Device reads cost 28 µ$ each,
  while Clerk-session reads are free. Plan (owner decision 2026-12-09: cronly works with DBA alone,
  without Clerk): let a DBA identity create the account and reach every account route, export
  included, and price reads the same whichever session makes them (§4.2.3a).
- **§4.3.1** No loss budget is stated anywhere, and Cloudflare billing alerts are still an open owner
  step (STATUS.md L12), while production has taken a real deposit. Plan: state a loss budget and
  configure billing notifications.
- **§10.1** The privacy page says "Stripe handles card details and deposits" and never mentions
  tally, which handles money and payments since 2026-12-09. Plan: name tally and what it receives.
- **§4.2.2a** Fixed costs are named but not quantified, and nothing says how they are recovered
  (docs/business/pricing.md). Plan: quantify them and recover them through tally's top-up fee.
- **§4.3.3, §4.3.4, §4.3.5** There is no reserve target, no published books and no record of a
  price review. Plan: add a reserve model (without user balances) and a dated review log.
- **§4.1.2** Some operations are unmetered with no documented cost comparison: web-session reads,
  cron explain, quotes, dry runs, and DBA link finish and unlink ("Bounded fixed operating cost").
  Plan: document the metering-versus-fixed-charge comparison, or meter them.
- **§4.2.3** Prices are hand-set "approved launch defaults, corrected upward", not generated from
  the cost model. The CI floor test exists (src/utils/pricing.test.js), but there is no warning
  above the ceiling. Plan: generate the prices and add a ceiling warning.
- **§4.1.7** Meters are reconciled daily against Cloudflare analytics only. Reconciling against
  real bills has not started (STATUS.md S3). Plan: reconcile against invoices monthly, and treat
  any gap as underpricing.
- **§8.3.2** The SDK's only versioned path is the major-only `/sdk/v1/cronly.js`, and
  `npm run docs:generate` rewrites its SRI for whatever bytes are there. Plan: use exact-version
  paths (`/sdk/v1.0.0/`) and pin the released hash in a test.
- **§3.3.1, §3.3.3** There is no written protocol spec or conformance vectors, only the generated
  frontend/openapi.json. There is also no self-hosting guide: docs/ops/launch.md is the owner's
  runbook. Plan: add spec/ with vectors (actions, triggers, quotes, holds) and a fork and
  self-host guide.
- **§13 and AGENTS.md "When in doubt … do what hashbin does"** This line would carry over
  hashbin's whole-cent money and Clerk-required sign-in. Read it as applying after
  PRINCIPLES.md.

Not yet audited: §3.3.2, §3.3.4, §4.1.3, §4.1.4, §4.1.6 (prices are public at
`/api/public/config`, without operator and platform labels), §4.3.2, §8.3.3, §8.3.4, §10.2, §11.
