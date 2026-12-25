# P2PMFA: durable, one-shot, cancellable runs

Owner accepted on 2026-12-02 (P2PMFA D9). Cronly B5. **Runtime API merged and
deployed 2026-12-06; signed run events built and P2PMFA pin moved 2026-12-24 (docs/ops/site-events.md).** Existing cron,
manual and webhook triggers do not supply a durable once-at-T contract.

## Contract to design and build

- An authenticated, scoped request creates one future run at an explicit UTC instant, bound
  to a named action/job, owner, immutable input and idempotency key. Return its ID and server
  deadline. Reject invalid/past/out-of-range times and unbounded payloads. Define retention,
  per-account count and schedule-horizon limits before exposing a route.
- Read its state and cancel it by ID. Cancellation is idempotent; repeated creation with the
  same key returns the same run, and a different body conflicts. Only the account/scoped
  credential may manage it. Creator expiry, revocation, disabled jobs, closed accounts and
  deleted actions follow existing unattended-run rules.
- Reuse JobDO alarms and the Queue/executor/hold machinery. A persisted claim serializes
  cancellation versus execution: cancellation before dispatch prevents the external request;
  cancellation after dispatch reports that it may already have run. A lost reply, restart,
  duplicate queue delivery or watchdog cannot repeat an external side effect or charge.
- Quote schedule/storage/execution/cancellation costs under current cost-floor rules; reserve
  maximum billable work before doing it. Define no-funds and expiry behavior. Never retry a
  cancelled run or execute before the stored deadline. UTC is authoritative, not client time.
- Signed completion/failure events carry a correlation ID without secrets. P2PMFA treats a
  callback as a reminder to query authoritative protection state, never as an approval or
  authority to shorten DBA's wait. Cronly cancellation cannot bypass a DBA gate.

## Verification and acceptance

Implement API_ROUTES/scopes, bounded indexes/pruning, spec/OpenAPI, UI/CLI/MCP and pricing
counts together. Test creation replay/conflict; cancellation before/at/after claim; crashes and
queue redelivery; boundary timestamps; job edits/deletion; credential revocation; unpaid runs;
retention; account isolation; and signed event replay. Run a real local Worker/Queue/alarm test
with P2PMFA's slow-down workflow. Public launch remains subject to Cronly's own release gates.
Recurring drills can keep using cron; do not emulate once-at-T with a recurring cron expression.

## Implementation checkpoint (2026-12-02)

Bounded JobDO once rows, UTC alarms, cancellation/claim serialization, immutable definition
binding, execution price ceilings, prepaid creation/cancellation and existing run-hold recovery
are built. Metadata APIs, OpenAPI and regression tests cover replay, cancellation, restart,
changed/disabled/deleted jobs, expired/capped credentials and lost replies. UI/MCP quote/apply
flows and real local Worker/Queue/alarm acceptance are built and tested. Remaining:
P2PMFA integration, merge and deployment approval. Full regression: 1,323 unit/integration
and 51 browser tests pass, including the real Worker/Queue/alarm and cancelled-run checks. See
[`../docs/one-shot-runs.md`](../docs/one-shot-runs.md) for the contract and limits.
