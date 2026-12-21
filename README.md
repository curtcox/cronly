# cronly — cron only

Named HTTP/JavaScript actions, variables and encrypted secrets, cron/manual/webhook
triggers, and prepaid micro-dollar metering on Cloudflare Workers, SQLite Durable
Objects and Queues. Vanilla frontend; Clerk auth, prose through devicebasedauth.org's Claude broker. Money lives in
[tally](https://tally.devicebasedauth.org), the shared ledger: cronly spends a user's cronly
allowance there through the vendored meter in `src/vendor/tally/`.

## Local development

```sh
npm ci
npm run dev:local
# Open http://localhost:8787/app.html, choose a local account, add development credit.
```

### Local tally

Paid work needs a local tally. In `../tally` run `npm run dev:local` (port 8790), then register
cronly once and keep the key it returns in cronly's `.dev.vars`:

```sh
curl -s -X POST http://localhost:8790/v1/admin/services \
  -H 'Authorization: LocalDev local-operator' -H 'X-Operator-Key: local-operator-key-not-secret-0000' \
  -H 'Content-Type: application/json' -d '{"id":"cronly","name":"cronly.org"}'
echo 'TALLY_KEY=tly_cronly_…' >> .dev.vars
```

"Add development credit" tops up the local tally and moves the money into the cronly allowance.
Without a local tally, paid operations answer 503 `ledger_unavailable`.

LocalDev credentials and development credit only work with ENVIRONMENT=local. No external
credentials are required for the local HTTP/JS workspace. Use only trusted test code in
local JS: Miniflare does not enforce production resource limits.

```sh
npm run lint
npm run check:arch
npm test
npm run test:conformance # with the local server running (spec/vectors/*.json)
npm run test:e2e
npm run test:local       # with the local server running
npm run prices:generate  # after changing cost policy or prices
npm run docs:generate    # after changing routes or releasing the SDK
```

Protocol specification and conformance vectors: [spec/protocol.md](spec/protocol.md) ([spec/README.md](spec/README.md)).
Forking and self-hosting guide: [docs/ops/self-hosting.md](docs/ops/self-hosting.md).
Owner deployment runbook: [docs/ops/launch.md](docs/ops/launch.md).
Status and remaining owner steps: [TASKS.md](TASKS.md).
Design: [todo/master_plan.md](todo/master_plan.md).
Prices and model: [docs/business/pricing.md](docs/business/pricing.md).

Besides Clerk sessions and `crk_` API keys, cronly accepts device-bound credentials from
[devicebasedauth.org](https://devicebasedauth.org) (`Authorization: DBA` + DPoP, or a
short-lived DBA bearer token) once the account is linked on the Account page; the verifier
is vendored unmodified in `src/vendor/devicebasedauth/`. Reference:
[docs/devicebasedauth.md](docs/devicebasedauth.md); plan and owner steps:
[todo/dba_integration.md](todo/dba_integration.md) (task S5).

Money is integer micro-dollars. Billable work reserves its maximum first against the local
tally lease and settles in batches; proposals
never apply themselves. Every route declares authority in API_ROUTES. Tests cover
ledger concurrency/idempotency, scopes, secrets, queues, cron/DST, proposals, cost
floors, safety brakes, OpenAPI drift and browser quote/escape flows.
