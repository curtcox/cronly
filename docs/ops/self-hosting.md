# Forking and self-hosting cronly

Anyone may fork and run their own instance of cronly (PRINCIPLES.md §3.3.3, §3.3.4). This guide
is for an independent operator running their own deployment; the `cronly.org` owner's runbook is
[launch.md](launch.md).

## Try it locally first

Local mode runs without any third-party cloud accounts:

1. Start a local ledger ([tally](https://github.com/curtcox/tally)) on port `8790` and register
   your cronly service to obtain a `TALLY_KEY`:

   ```bash
   # In a tally checkout:
   npm run dev:local
   curl -s -X POST http://localhost:8790/v1/admin/services \
     -H 'Authorization: LocalDev local-operator' \
     -H 'X-Operator-Key: local-operator-key-not-secret-0000' \
     -H 'Content-Type: application/json' \
     -d '{"id":"cronly","name":"cronly-local"}'
   ```

2. Save the returned key in `.dev.vars` at the root of this repository:

   ```bash
   echo 'TALLY_KEY=tly_cronly_…' >> .dev.vars
   ```

3. Install dependencies and start the local Worker:

   ```bash
   npm ci
   npm run dev:local
   ```

The workspace is served at `http://localhost:8787/app.html` with `Authorization: LocalDev <name>`
sign-in and in-memory Durable Objects. Run the protocol conformance suite against your local
instance:

```bash
npm run test:conformance
```

`npm test` also runs the same conformance vectors (`spec/vectors/*.json`) in-process against
cronly's Worker and Durable Objects, and `npm run test:local` runs an end-to-end local check.

## What a production instance needs

| Need | Why | Where to configure |
|---|---|---|
| Cloudflare account (Workers Paid) | Workers, SQLite Durable Objects (`v1`–`v5`), Queues (`cronly-runs`), Worker Loader (`LOADER`), daily cron (`0 2 * * *`), `PUBLIC_LIMITER` | `wrangler.toml` (`name`, `routes`, `queues`) |
| Your own HTTPS origin | Custom domain, webhook URLs, OpenAPI/discovery metadata | `APP_ORIGIN` in `wrangler.toml` |
| Signing and encryption keys | Signs `crk_` API keys / `tk_` trigger tokens; AES-GCM encrypts customer secrets | `TOKEN_SIGNING_KEY`, `SECRETS_MASTER_KEY` (or `SECRETS_KEYRING`; see [secret-rotation.md](secret-rotation.md)) |
| A tally ledger | Holds user balances and cronly allowances; cronly settles in batches and never touches Stripe | `TALLY_ORIGIN`, secret `TALLY_KEY` |
| Identity provider | Browser sign-in (`CLERK_*` secrets) and/or [devicebasedauth.org](https://devicebasedauth.org) (`DBA_ISSUER`, and `DBA_AUDIENCE` set to your hostname) | `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_WEBHOOK_SECRET`, `DBA_ISSUER`, `DBA_AUDIENCE` |
| Cost-safety monitoring | Daily Cloudflare analytics check and emergency cost brake | `COST_SAFETY_DO_NAMESPACES` (all 6 DO namespace IDs), `CLOUDFLARE_ANALYTICS_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| Operator identity & legal pages | Populates Terms, Privacy, and contact details | `docs/operator/profile.json` + `npm run legal:generate` |

Optional secrets (every feature stays safely off when omitted):

- `DBA_API_KEY`: enables online DBA decisions for gated, step-up, and use-limited grants.
- `DBA_RTT_SECRET` (32+ random characters): seals timed DPoP nonces for `net.client.latency` rules.
- `DBA_DOMAIN_PROOF_KEY`: enables `PUT /api/dba/domain-proof` for automated DBA audience proof.
- `SITE_EVENT_KEYS` and `DBA_EVENTS_KEY`: enables signed `run.finished`/`run.failed` and
  `balance.low`/`account.link_removed` site events ([site-events.md](../site-events.md)).
- `PROBLEM_REPORTS` (a variable, not a secret): your own SubEtha topic for "Report a problem"
  ([setup](../pages/problem-reports.md#turning-reports-on)). A fork starts without one.
- `ALERT_WEBHOOK_URL`: receives cost-monitor failure and brake notifications.

## Replacing a provider

Provider code sits in a few files, each behind the functions the rest of cronly calls:

| Provider | File | To replace it |
|---|---|---|
| Clerk (hosted sign-in) | `src/auth/providers/clerk.js` | Export the same `sessionAccount` and `eventAccount`, and load your sign-in in `boot()` in `frontend/js/app.js`; or leave `CLERK_*` unset and use devicebasedauth.org alone |
| Cloudflare usage analytics | `src/services/providers/cloudflare-usage.js` | Export the same `observedCost` |
| Payments | none here: tally holds the money | Point `TALLY_ORIGIN` at your own ledger |
| Model vendors | none here: calls go through devicebasedauth.org's broker | Add the vendor to `AI_PROVIDERS` in `src/services/ai-action.js` |

The runtime itself (Workers, Durable Objects, Queues and Worker Loader) has no adapter.

## Your prices and reserve are yours

Prices depend on what your infrastructure costs you, so copy the method rather than `cronly.org`'s
numbers (PRINCIPLES.md §4.1.5, §4.1.6):

1. Put your provider unit rates, fixed annual costs, and annual loss budget in `COST_POLICY`
   (`src/utils/cost-policy.js`).
2. Run `npm test` (`src/utils/pricing.test.js` fails if any SKU falls below its 1.5× floor) and
   `npm run check:price-ceiling` (warns on any SKU above the 50% margin ceiling).
3. Update `PRICES` in `src/utils/pricing.js` within each operation's floor-to-ceiling band and
   regenerate the checked-in price list and docs:

   ```bash
   npm run prices:generate
   npm run docs:generate
   ```

4. Set `PRICES_OPERATOR` (your name or domain) and `PRICES_PLATFORM` (for example
   `cloudflare-workers`) in `wrangler.toml` so `GET /api/prices` and `GET /api/books` identify
   your instance.
5. Record your own reserve model and quarterly price reviews in `docs/business/reserve.md` and
   `docs/business/reviews.md`.

## Provisioning and deploying

1. Edit `wrangler.toml`:
   - Change `name`, `routes`, `APP_ORIGIN`, `TALLY_ORIGIN`, `DBA_ISSUER`, and
     `DBA_AUDIENCE_ACCOUNTS` to match your domain and accounts, and add `DBA_AUDIENCE` with your
     hostname. Without it your instance accepts only credentials issued for `cronly.org`.
   - Create the Queue named in `wrangler.toml`:

     ```bash
     npx wrangler queues create cronly-runs
     ```

2. Update `docs/operator/profile.json` with your operator details and run:

   ```bash
   npm run legal:generate
   npm run legal:check
   ```

3. Deploy the Worker once so Cloudflare provisions the six SQLite Durable Object namespaces
   (`AccountDO`, `JobDO`, `SafetyDO`, `DbaLinkDO`, `DbaRevocationsDO`, `DbaReplayCacheDO`, plus
   `DomainProofDO`), then record their namespace IDs in `COST_SAFETY_DO_NAMESPACES`:

   ```bash
   npx wrangler deploy
   ```

4. Upload your Worker secrets (never commit them):

   ```bash
   for name in TOKEN_SIGNING_KEY SECRETS_MASTER_KEY TALLY_KEY \
     CLERK_SECRET_KEY CLERK_PUBLISHABLE_KEY CLERK_WEBHOOK_SECRET \
     CLOUDFLARE_ANALYTICS_TOKEN CLOUDFLARE_ACCOUNT_ID; do
     npx wrangler secret put "$name"
   done
   ```

5. Verify the deployment:

   ```bash
   npm run lint
   npm run check:arch
   npm test
   CRONLY_ORIGIN=https://your-domain.example npm run verify:production
   ```

   For JavaScript actions, keep `JS_LIVE_ACCEPTED` unset/`false` until you verify sandbox
   enforcement on your own Cloudflare account (`CRONLY_LIVE_ACCEPTANCE=1 npm run test:sandbox:live`
   and `CRONLY_LIVE_ACCEPTANCE=1 npm run test:sandbox:runtime`).

6. If you connect your instance to a [devicebasedauth.org](https://devicebasedauth.org) server
   (public or self-hosted), register your domain as an audience using your instance's
   `GET /.well-known/dba-audience.json` and point DBA's revocation webhook at
   `https://your-domain.example/api/dba/events`.

## Verifying protocol conformance

Any fork or independent server implementation can run the implementation-neutral conformance
suite in [`spec/`](../../spec/README.md):

```bash
CRONLY_ORIGIN=http://localhost:8787 npm run test:conformance
```

See [`spec/protocol.md`](../../spec/protocol.md) for the v1 wire contract covering actions,
triggers, quotes, dry runs, and prepaid holds.
