# Loss budget

**cronly.org may lose at most $300 a year** to costs no customer paid for (PRINCIPLES.md §4.3.1;
owner decision 2026-12-16, matching devicebasedauth.org). The figure is `lossBudgetCentsPerYear`
(`30000`) in [`src/utils/cost-policy.js`](../../src/utils/cost-policy.js). It is twelve months of
the cost brake's $25 limit (`projectionBrakeCents: 2500`), and
[`src/services/cost-monitor.test.js`](../../src/services/cost-monitor.test.js) fails if the brake
would allow more than `lossBudgetCentsPerYear`.

Paid operations are not a risk to it: every paid operation reserves its maximum price inside the
account transaction before external work starts, and every price covers at least `1.5×` its
worst-case marginal cost after the revenue haircut and tally settlement term
([pricing](../business/pricing.md)). What can lose money is free paths (web-session reads, quotes,
cron explain, dry runs, failed or abandoned first DBA links), a bug, or a provider price change.

## What stops or reports a loss

| Cost | Stopped by | Reported by |
|---|---|---|
| Workers and Durable Objects | Daily cost brake: pauses scheduled/queued execution when `(max(observed, estimated) − revenue × 0.92) × 30` exceeds $25 | Daily `SafetyDO` cost report; `ALERT_WEBHOOK_URL` webhook when the brake activates |
| Queues and Dynamic Workers | Prepaid holds per run and daily activation; ledger estimate folded into `max(observed, estimated)` for the brake | Daily `SafetyDO` cost report; Cloudflare billing usage |
| Missing or stale analytics | Fail-closed brake: no fresh report within 36 hours, or an incomplete/truncated GraphQL dataset, turns the brake on | `SafetyDO` status (`stale: true`); `ALERT_WEBHOOK_URL` |
| Shared Cloudflare account usage | Operator emergency switch `COST_SAFETY_HARD_STOP=true` | Cloudflare billing notifications (owner task `^billing-alerts`) |
| devicebasedauth.org OIDC sign-ins, online decisions, event tokens | Online decisions and later links are prepaid; first-time link starts are rate-limited to 10/min and 10 pending states per account and billed on verified activation | Daily ledger reconciliation; DBA operator balance |
| tally settlement batches | Included in every price via `ledgerTerm(p)` | tally settlement records |

## Limits of this

- The cost monitor measures yesterday's UTC day, so one bad day is caught on the next run. Per-IP
  and per-account rate limits (plus Cloudflare WAF/rate rules in L12) bound that single day.
- Changing `projectionBrakeCents` above `2500` would exceed the $300/year loss budget and fails
  `src/services/cost-monitor.test.js`; update the loss budget here and in `cost-policy.js` first.
- Cloudflare billing notifications send email only and do not stop traffic; the brake and
  `COST_SAFETY_HARD_STOP` are what stop traffic.

## When an alert fires

1. Inspect the `SafetyDO` cost report and Cloudflare's Workers/DO/Queues usage dashboards to see
   which product or route grew.
2. If the spike is not plainly covered by paid revenue, set `COST_SAFETY_HARD_STOP=true` in
   GitHub's `production` environment and redeploy (or run the emergency stop procedure in
   [launch.md](launch.md)).
3. Find and fix the cause, then clear `COST_SAFETY_HARD_STOP=false` once a fresh report is healthy.
4. If an operation's real cost exceeded its estimate, update its counts in
   `src/utils/cost-policy.js` / `src/utils/operation-registry.js` and its price in
   `src/utils/pricing.js` together (the floor test enforces consistency).
