# Reserve, books and reconciliation

How cronly.org keeps enough cash to survive a bad month, and how it publishes the numbers
(PRINCIPLES.md §4.1.7, §4.3.3–§4.3.5; owner decision 2026-12-16 adopting devicebasedauth.org's
model). Quarterly reviews and monthly reconciliations are logged in [reviews.md](reviews.md).

## Reserve target

`reserveTarget` in [`src/services/books.js`](../../src/services/books.js) computes the target,
and `GET /api/books` (rendered at [/books.html](https://cronly.org/books.html)) publishes it.

| Part | Amount | Why |
|---|---|---|
| Twelve months of own fixed costs | $11.20 | The `cronly.org` domain (`fixedAnnualMicrodollars: 11200000`). Cloudflare's Workers Paid plan is shared and accounted for by tally. |
| Prepaid obligations | `ceil(revenue × 0.92 ÷ 1.5)` over the 12-month window | Covers retained run logs, active holds, queued executions and delegated job credential upkeep. Every price keeps at least `1.5×` its worst-case cost after the 8% haircut, so remaining obligations cannot exceed this bound. |
| Chargebacks | $0 | tally takes card payments and holds its own chargeback buffer; counting it here too would double-count it. |
| Incidents and bill spikes | $300.00 | One year's [loss budget](../ops/loss-budget.md) (`lossBudgetCentsPerYear: 30000`). |
| **Target before any revenue** | **$311.20** | `311,200,000` µ$ |

Users' unspent balances are **never** part of the reserve. They belong to customers and are held in
tally, not in cronly.

The reserve **held** is real cash, so only the owner can confirm it. It lives in `RESERVE_HELD` in
[`src/services/books.js`](../../src/services/books.js) and stays `null` ("Not confirmed yet") until
a quarterly review in [reviews.md](reviews.md) records a confirmed figure.

## Books

[/books.html](https://cronly.org/books.html) and `GET /api/books` (`cronly-books/1`) publish up to
twelve UTC months of aggregate totals from `SafetyDO` (`src/durable-objects/safety-books.js`):

- **Revenue** is what tally accepted from cronly settlements, added to the UTC month it settled in.
  No account or payment id reaches `SafetyDO`. If `SafetyDO` is unreachable, the books update is
  dropped rather than delaying or failing a payment; tally's ledger remains the authority.
- **Measured costs** are the daily cost monitor's Cloudflare Worker and Durable Object totals at
  list prices (`days_measured` counts how many UTC days in the month were measured).
- **Fixed costs** are `fixedMonthlyMicrodollars` (`ceil($11.20 / 12) = 933,334` µ$/month) in
  `src/utils/cost-policy.js`.

## Monthly reconciliation

Once Cloudflare's monthly invoice is issued, compare cronly's share with the meters (§4.1.7; task
`^invoice-reconcile`):

1. Read the month's row from `/api/books`. If `days_measured` is less than the days in the month,
   scale the measured cost up by the missing fraction.
2. In Cloudflare's analytics, read the month's requests and CPU time for the `cronly` Worker,
   requests/duration/rows/storage for cronly's six Durable Object namespaces, Queue operations for
   `cronly-runs`, and Dynamic Worker activations. Price them at invoice rates after removing
   cronly's share of any included usage.
3. Compare settled revenue with tally's cronly service total for the month.
4. Add a row to [reviews.md](reviews.md). If real costs exceed what the meters estimated, treat the
   gap as underpricing: update the counts in `src/utils/cost-policy.js` /
   `src/utils/operation-registry.js` and the prices in `src/utils/pricing.js` together.

## Quarterly review

In January, April, July and October, add a dated review entry to [reviews.md](reviews.md) even if
no prices change (`^review-log`): summarize the books, the reserve held vs target, reconciliations
since the last review, and the outcome. Once the confirmed reserve held meets or exceeds the
target, lower prices toward their floors, starting with the highest margins.
