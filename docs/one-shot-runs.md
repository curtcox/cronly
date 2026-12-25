# Run a saved job once at a future time

Live in production since 2026-12-06 (B5). Use a saved, enabled job with a
current authorizing account or credential. Normal action, input, overlap, one-run-per-minute,
budget and revocation rules apply. A one-shot does not inherit the job's automatic retries.

`POST /api/jobs/NAME/once?dry_run=1` with JSON
`{"at":"2026-12-03T12:00:00.000Z","input":{"case":"my-correlation-id"}}` validates and
quotes without charging or writing. Choose a future UTC timestamp ending in Z within 30 days;
dates in this example must be replaced. Input is a string map of at most 8 KiB encoded JSON.
Do not put secrets in input. Use existing encrypted secret references in the saved action.

Apply with `POST /api/jobs/NAME/once`, the same body plus `definition_hash` from the quote and
`execution_limit_microdollars` set to its `execution_quote_microdollars`, and an `Idempotency-Key` header of at most
128 visible ASCII characters. Creation is 58 µ$ (`PRICES.oneShot`, plus DBA verification when
applicable); cancellation is also 58 µ$. API metadata reads use normal read metering. Execution has its own prepaid hold
at dispatch, capped at the execution quote saved when scheduling. A price increase, changed
job/action, expired/revoked credential, insufficient funds, limits, closed account or disabled
job can refuse the run. Funds are not reserved for the whole waiting period.

`definition_hash` is the unpadded base64url SHA-256 of the canonical JSON (keys sorted at every level, no spaces)
of `{"action":…,"job":…}`, using the `value` of `GET /api/actions/NAME` and `GET /api/jobs/NAME` with
the job's `max_run_microdollars` left out: that is today's price, not part of the definition. A client
can compute it to confirm that it reviewed exactly what will run.

The response has `once: { id, at, state, created_at, execution_limit_microdollars, ... }` and a
separate execution quote. `GET /api/jobs/NAME/once` lists at most 100 retained rows for the job;
`GET /api/jobs/NAME/once/ID` reads metadata. Input and private execution snapshots are not
returned. States are `scheduled`, `dispatching`, `dispatched`, `cancelled`, `refused` and
`needs_attention`. `dispatched` means a run was handed to the existing run machinery, not that
its external action succeeded; use its `run_id` with the run API for the result.

`DELETE /api/jobs/NAME/once/ID?dry_run=1` quotes cancellation; applying DELETE commits it under
JobDO's orchestration lock. Repeated cancellation is free. Once the durable dispatch claim
wins, cancellation returns 409 `already_dispatched`: the action may execute. Never treat a
failed or lost cancellation reply as success. Re-read metadata. Repeating creation with the
same caller/key and body returns the original row, including a cancelled row; another body
conflicts. After retention, a replayed past timestamp is rejected and cannot recreate a run.

Alarms use server time, never run early, and can be late. Five bounded infrastructure recovery
attempts share one deterministic run identity; existing execution claims prevent Queue
redelivery from repeating an external request. Ambiguous exhaustion becomes `needs_attention`,
which may still have a paid run outbox: check the run before deciding what to do. Normal action
failures do not create a new attempt. Creation/cancellation prepay bounded bookkeeping,
retention and alarms; actual execution uses the normal run price.

Terminal metadata is retained 30 days; input is discarded when dispatch or cancellation ends.
The total of pending and retained one-shots is capped at 100 per job. Scheduling and cancelling
need the job's `run` scope; metadata needs `read`. DBA resource restrictions apply to `job:NAME`.
The web job editor reviews the UTC/local time and both prices before applying. MCP offers
`quote_one_shot`, `schedule_one_shot`, `list_one_shots` and `cancel_one_shot`. Scheduling needs
both explicit quotes, the definition hash and a stable `idempotency_key`; changed quotes refuse.
P2PMFA callbacks are reminders to query authoritative protection state: a Cronly timer or its
cancellation never approves a protected action or shortens a DBA minimum wait.
