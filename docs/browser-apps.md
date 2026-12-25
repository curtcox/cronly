# Browser apps

A static web app on any site can schedule, run and show cronly jobs for its user without an API
key and without a server of its own. It reaches cronly through the devicebasedauth.org ("DBA")
frame, with a device credential limited to the app's own namespace. Fragment Kit's services
client (`todo/services_contract.md` in that repository) is one such app. How cronly accepts DBA
credentials in general: [`devicebasedauth.md`](devicebasedauth.md).

## How requests reach cronly

1. The app embeds `https://devicebasedauth.org/frame/v1/` and talks to it over a `MessagePort`
   (DBA's `spec/frame.md`). The frame holds a device key per app origin; credentials, DPoP proofs
   and keys never reach the app.
2. On a click, the app asks the frame to `connect` with the grants below. DBA shows the user the
   app's origin and the grants, and the user approves, narrows or refuses them.
3. The app sends `request { method, url, headers, body }` messages for `https://cronly.org/...`.
   The frame adds `Authorization: DBA <credential>` and a fresh DPoP proof, answers timed DPoP
   nonce challenges and waits while gates decide. cronly answers any origin: preflights asking to
   send `DPoP` are allowed, and responses expose `X-Next-Cursor`, `X-Next-Before`,
   `X-Cost-Microdollars` and `X-Balance-Microdollars`.

The user's DBA account must be linked to their cronly account once, from cronly itself
(**Account → devicebasedauth.org → Link**). Until then every request answers
`403 account_not_linked`; the app should open `https://cronly.org/app.html` from a click and never
try to link by itself.

### Grants to ask for

```json
{
  "audience": "cronly.org",
  "actions": ["cronly:read", "cronly:run", "cronly:change"],
  "resources": ["job:pages--*", "action:pages--*"],
  "limits": { "spend_usd_per_month": 5 }
}
```

- Ask only for the actions the app needs; `cronly:read` alone is a viewer.
- Name both `job:` and `action:` resources if the app saves jobs: jobs refer to an action by name
  (there are no inline actions), and saving a job needs the grant to allow its action too.
- Never ask for `cronly:prose`, `cronly:secrets:write` or `cronly:session`. The frame refuses
  session and secret-writing actions; prose is not offered to apps.
- `spend_usd_per_month` becomes the credential's UTC-month cap in cronly
  (`402 key_budget_month` past it). The account's balance and job budgets also apply.

## Namespaces

An app owns the jobs and actions named `<namespace>--<name>`. A namespace matches
`^[a-z0-9]+(-[a-z0-9]+)*$`, so it never contains `--`; the whole name is cronly's usual
`[a-z0-9-]{1,64}`. A resource ending in `*` matches by prefix, anything else exactly, so
`job:pages--*` covers `pages--nightly` but never `pages-pro--x` (another namespace) or `pages-x`
(the account's own job). Check names in the app before sending; cronly enforces the same rule.

## What a namespaced grant reaches

| Request | Needs, on `<ns>--*` | Does |
|---|---|---|
| `GET /api/jobs?prefix=<ns>--` | read, `job:` | `{ items: [{ name, value, runtime }], prefix }`: the granted jobs, sorted. Without `prefix`, the jobs the grant allows |
| `GET`, `PUT`, `DELETE /api/jobs/<name>` | read or change, `job:` (`PUT` also `action:` for the job's action) | One job's definition |
| `POST /api/jobs/<name>/run`, `/pause`, `/resume` | run or change, `job:` | Run now (body `{ input }`), pause, resume |
| `GET`, `POST /api/jobs/<name>/triggers`, `DELETE …/triggers/<id>` | read or change, `job:` | Webhook trigger tokens for the job |
| `GET /api/runs?job=<name>` | read, `job:` | That job's retained runs, paged with `cursor` |
| `GET /api/runs?prefix=<ns>--` | read, `job:` | Latest 20 run summaries across the granted jobs |
| `GET /api/runs/<id>` | read, `job:` of the run's job | `{ run, result }`; see [Results](#results) |
| `GET`, `PUT`, `DELETE /api/actions/<name>` | read or change, `action:` | One action. Actions saved this way must be HTTP actions that use no `{{var.…}}` or `{{secret.…}}` (`403 resource_scoped_action`); `{{input.…}}`, `{{run.…}}`, `{{job.name}}` and `{{account.id}}` are fine |
| `POST /api/actions/<name>/test`, `GET /api/runs?job=_test:<name>` | run or read, `action:` | Test an action; its test runs |
| `GET /api/quote` | read or run, `job:` | Free quotes; see below |

Everything else answers `403 insufficient_scope`: the account, configuration, variables,
secrets, other jobs and actions, upcoming fires, costs, transactions, the audit log, prose and
MCP. Each response still carries the account's `balance_microdollars`, so an app can tell when
the account needs more cronly allowance (added at tally).

A run that does not exist answers like a run outside the grant (`403`), except that a missing run
of a granted job is `404 not_found`.

## Quotes and costs

Every paid request can be quoted first, for free:

- `?dry_run=1` on any `PUT`, `POST` or `DELETE` validates and returns `quote_microdollars` without
  changing or charging anything.
- `GET /api/quote?op=run&job=<name>` is the most one run of that job can cost.
- `GET /api/quote?op=read&resource=runs&prefix=<ns>--` is the price of that runs read; reads of
  unfiltered runs scan only the granted jobs that have runs.

Quotes and dry runs never buy a DBA decision. If the grant needs DBA online (gates, step-up, use
counts), a dry run answers `403 online_decision_required` and a quote `403 insufficient_scope`;
send the real request, which DBA decides (`dba_decision`, billed). Lists are decided online only
when they name a `prefix`, since that is the resource DBA is asked about.

Requests by a DBA credential are metered like API-key requests: each read costs a read plus
`dbaRequest`, and runs add `dbaRequest` to the run price
([`business/pricing.md`](business/pricing.md)). Responses say what they cost in
`cost_microdollars`. Send an `Idempotency-Key` with each change and run so a retried request is
not applied twice.

## Results

`GET /api/runs/<id>` returns `result`, the bounded shape a viewer needs, beside `run`, the full
stored record (which may gain fields). All text is untrusted: render it as text, never as HTML.

| Field | Type | Meaning |
|---|---|---|
| `id`, `job` | string | The run and its job (`_test:<action>` for an action test) |
| `status` | string | `queued`, `running`, `success`, `failure` or `expired` |
| `trigger` | string | `manual`, `schedule` or `webhook` |
| `created_at`, `finished_at` | integer or null | Milliseconds since the epoch |
| `scheduled_at` | string or null | ISO 8601 time it was due |
| `duration_ms` | integer or null | Time the HTTP request took |
| `cost_microdollars` | integer or null | Charged so far; final once finished |
| `http_status` | integer or null | Status of the action's HTTP response |
| `error`, `error_code` | string or null | Why the run failed, and its stable code (`timeout`, `blocked_destination`, `action_failed`, …) |
| `reason` | string or null | Why the job was paused instead of run |
| `output` | object or null | Null until the action produced something |
| `output.type` | string | `http` or `javascript` |
| `output.text` | string | The response body (HTTP) or return value (JavaScript), secrets redacted |
| `output.content_type` | string or null | The HTTP response's `Content-Type` |
| `output.truncated` | boolean | Some output was left out |
| `output.console` | string | JavaScript console output (JavaScript only) |

`output.text` and `output.console` are at most 8,192 characters; other strings at most 256.
cronly reads at most 128 KiB of a response. A queued or running run has no output yet: poll
`GET /api/runs/<id>` (each poll is a read) or list `GET /api/runs?job=<name>`.

## Errors

Errors are JSON `{ error, code, ... }`, with `cost_microdollars` and `balance_microdollars`
where known. Show the code and a fixed message; do not echo the body.

| Status | Code | Means |
|---|---|---|
| 400 | `invalid_name`, `invalid_prefix`, `invalid_definition`, `invalid_url`, `unknown_template`, … | The request is malformed; fix it |
| 401 | `invalid_proof`, `stale_proof`, `replayed_proof`, `revoked`, `expired`, `invalid_auth`, … | The credential or proof was not accepted; reconnect through the frame |
| 401 | `use_dpop_nonce` | A latency rule needs a timed retry; the frame answers it |
| 402 | `insufficient_balance`, `budget_day`, `budget_month`, `key_budget_month` | Balance, job budget or the grant's monthly cap; do not retry until it changes |
| 403 | `account_not_linked` | Link the DBA account on cronly first |
| 403 | `insufficient_scope` | Outside the grant (wrong namespace, action or route) |
| 403 | `resource_scoped_action` | An action saved by an app must be HTTP and use no variables or secrets |
| 403 | `gate_pending`, `dba_denied`, `online_required`, `online_decision_required` | Grants only DBA decides ([details](devicebasedauth.md#grants-that-need-dba-online)) |
| 404 | `not_found` | No such job, action or run of a granted job |
| 409 | `overlap`, `idempotency_conflict` | A run is unfinished, or an idempotency key was reused for something else |
| 429 | `rate_limited` | Too many requests; wait |
| 503 | `dba_unavailable`, `jwks_unavailable`, `status_unavailable`, `catalog_unavailable` | DBA could not be reached; nothing was charged for verification |

Frame errors (`forbidden_destination`, `gate_denied`, `consent_declined`, …) come from the frame,
not from cronly.
