# The Cronly protocol, version 1

How a client defines named actions and jobs, creates and invokes webhook triggers, previews
prices and dry runs, and places prepaid holds for runs. Any server that follows this document
can stand in for `cronly.org`. The conformance tests are the JSON files in [`vectors/`](vectors/);
where this text and the vectors disagree, one of them has a bug.

`MUST`, `MUST NOT`, `SHOULD`, and `MAY` have their usual meanings (RFC 2119). Sign-in methods,
settlement ledgers (`tally`), prose translation, and delegated job brokers are outside this
version; [`docs/business/pricing.md`](../docs/business/pricing.md) and
[`frontend/openapi.json`](../frontend/openapi.json) describe cronly's full API surface.

## Requests, money, and errors

- Requests that act for an account carry credentials. How an account signs in is outside this
  version; vectors name logical identities (`alice`, `bob`, `unfunded`) and leave authentication
  to the test adapter.
- A request that requires an account without credentials MUST answer `401`.
- Errors MUST be JSON objects with string `error` and `code` fields. Where this document names
  an error `code`, the server MUST use that exact string. Clients MUST ignore unknown fields.
- Money is integer micro-dollars (`*_microdollars`; `$1 = 1,000,000 µ$`). Responses SHOULD carry
  `X-Cost-Microdollars` and, when a balance is disclosed, `X-Balance-Microdollars`.
- Paid mutations accept `Idempotency-Key` (at most 128 visible ASCII characters). Repeating the
  same key with the same payload MUST replay the original result and MUST NOT charge again.
  Reusing the same key with a different payload MUST answer `409 idempotency_conflict`.

## Actions and definitions

An account owns four named collections: `variables`, `secrets`, `actions`, and `jobs`. Names are
1–64 lowercase ASCII letters, digits, or hyphens.

- `PUT /api/variables/{name}` with `{ "value": "<string>" }` creates or updates a variable and
  answers `200` with `cost_microdollars` and `balance_microdollars`. `GET /api/variables/{name}`
  answers `200 { "name": "…", "value": "…" }`, or `404 not_found` when absent.
- `PUT /api/secrets/{name}` with `{ "value": "<string>" }` encrypts a write-only secret.
  `GET /api/secrets/{name}` MUST return metadata only (for example `fingerprint`, `updated_at`)
  and MUST NOT return plaintext or ciphertext.
- `PUT /api/actions/{name}` creates or updates an action (default `type: "http"`).
  - HTTP `GET` and `HEAD` actions with a nonempty `body` MUST fail with `400 invalid_body`
    without charging.
  - Template references `{{var.X}}` and `{{secret.Y}}` MUST reference existing variables or
    secrets; missing references MUST fail with `400` without charging.
  - `GET /api/actions/{name}` returns `{ "name": "…", "value": { … } }`.
- `PUT /api/jobs/{name}` with `{ "action": "<action>", "cron": "<5-field cron | null>" }`
  associates a schedule (or manual/webhook-only job when `cron` is `null`) with an existing
  action.
- `DELETE /api/{kind}/{name}` deletes a definition. Deleting a variable, secret, or action that
  is still referenced by an action or job MUST fail with `400` without deleting or charging.
- `PUT /api/config` replaces the supplied collections atomically in one billed change.

## Triggers

A trigger is a signed, job-scoped webhook credential.

- `POST /api/jobs/{name}/triggers` with `{ "rate_per_minute"?: 1–60, "verify"?: { "github": true } | { "subetha": true } }`
  creates a trigger and answers `200` with `id`, `token` (prefixed `tk_`), `url`,
  `cost_microdollars`, and `balance_microdollars`.
- `GET /api/jobs/{name}/triggers` lists trigger metadata (`items: [{ id, rate_per_minute, revoked }]`)
  and MUST NOT return trigger tokens or transport verification secrets.
- `POST /hook/{token}` invokes the job without account credentials.
  - A valid active trigger token queues a run and answers `200` with
    `run: { id, status: "queued" }`, `reserved_microdollars`, and `Access-Control-Allow-Origin: *`.
  - A malformed, unknown, or revoked token MUST answer `401`.
- `DELETE /api/jobs/{name}/triggers/{id}` revokes the trigger. Subsequent calls to
  `POST /hook/{token}` MUST answer `401`.

## Quotes and dry runs

Every paid operation can be previewed before money moves.

- `GET /api/prices` is public and answers `200` with `operator`, `platform`, `version`,
  `currency: "USD"`, `unit: "microdollars"`, and `skus` containing at least `run`, `hook`,
  `change`, and `read`, each with integer `price_microdollars`, `worst_case_cost_microdollars`,
  `floor_microdollars`, and `ceiling_microdollars`.
- `GET /api/quote?op={op}` is public for flat operations (`change`, `read`, `prose`) and
  answers `200 { "operation": "…", "quote_microdollars": n, "price_microdollars": n, "cost_microdollars": 0 }`.
  Passing `job={name}` (authenticated) quotes the saved job's run or hook price.
- `POST /api/cron/explain` with `{ "cron": "<5-field>", "timezone"?: "<IANA>" }` is public,
  deterministic, costs `0`, and answers `200 { "cron", "timezone", "explanation", "next_fires", "cost_microdollars": 0 }`.
  Invalid expressions or time zones MUST answer `400 invalid_cron`.
- Appending `?dry_run=1` to any billed mutation or run validates input and returns `200` with
  `quote_microdollars`, `price_microdollars`, `sufficient` (boolean), and `cost_microdollars: 0`.
  A dry run MUST NOT mutate definitions, open holds, change `balance_microdollars`, or consume an
  `Idempotency-Key`.

## Holds and runs

No external work may begin until its maximum price is held from the account's spendable balance.

- `POST /api/jobs/{name}/run` with `{ "input"?: { … } }` reserves the job's maximum price,
  queues one run, and answers `200` with `run: { id, status: "queued" }` and
  `reserved_microdollars` (an integer greater than `0`). `GET /api/account` MUST reflect the
  active hold in `held_microdollars`.
- If the account lacks spendable funds for the hold, the server MUST answer
  `402 insufficient_balance` with `required_microdollars`, `needed_microdollars`, `topup_url`,
  and `cost_microdollars: 0`, and MUST leave `held_microdollars` unchanged.
- Repeating `POST /api/jobs/{name}/run` with the same `Idempotency-Key` MUST return the same run
  `id` without creating a second hold.
- Starting a second distinct run for a job whose `overlap` is `"skip"` (the default) while a
  prior run is still held MUST answer `409 overlap` without adding a second hold.
- `POST /api/actions/{name}/test` reserves a run hold and queues a one-off test execution of a
  saved action without requiring a saved job.

## Conformance vectors

Each file in `spec/vectors/` is a JSON suite in format `cronly-http-v1`:

```json
{
  "format": "cronly-http-v1",
  "vectors": [
    { "id": "…", "says": "….", "steps": [ … ] }
  ]
}
```

Each vector runs independently with fresh identities derived from `{{run}}`:

| Field | Meaning |
|---|---|
| `as` | Logical identity (`alice`, `bob`, `unfunded`); absent sends no credentials |
| `method`, `path` | HTTP method (default `GET`) and path (may include query string) |
| `json` | JSON request body (`Content-Type: application/json`) |
| `headers` | Extra request headers |
| `expect` | `{ status, body?, headers? }`: listed fields must match; extra fields are allowed |
| `capture` | Map of `varName -> dot.path` saved from `{ status, body, headers }` for later steps |

`{{name}}` in any string is substituted from captured variables (whole-string `"{{n}}"` preserves
its JSON type). Expected values support these matchers:

| Matcher | Passes when the value is |
|---|---|
| `{"$type": "string" \| "integer" \| "boolean" \| "array" \| "object"}` | matching JSON type (`string` must be non-empty; `integer` must be safe integer) |
| `{"$min": n}` / `{"$max": n}` | safe integer `>= n` / `<= n` |
| `{"$prefix": "tk_"}` | string starting with the prefix |
| `{"$not": v}` | strictly not equal to `v` |
| `{"$absent": true}` | `undefined` (missing) |
| `{"$contains": "sub"}` | string containing `"sub"` |
