---
id: cronly:guide/agents
title: Scripts, agents & web pages
summary: "The quoted API for scripts and agents: keys and scopes, device-bound keys, browser apps, quote-review-apply, account as code, prose and MCP."
lead: The same quoted API powers the workspace and your scripts.
links:
  explains: [cronly:concept/api-key, cronly:concept/prose]
  see_also: [dba:concept/credential, dba:guide/static-web-apps, dba:concept/broker]
---
Every route, with its access and price, is in the [operations reference](/docs/api/operations.html); every MCP tool in the [tools reference](/docs/api/tools.html); error codes in the [errors reference](/docs/api/errors.html).

## Credentials and scopes

Create a key on Account ([POST /api/keys](cronly:op/post__api_keys)). Send `Authorization: ApiKey crk_…`. Scopes are `account:read`, `read`, `run`, `change`, `prose` and `secrets:write`. `account:read` permits balance summaries and the MCP balance tool; `read` also opens jobs, runs and configuration. Basic reads cost the published [read price](cronly:price/read); aggregate history adds the published [per-job scan allowance](cronly:price/readJob), reserved before reading logs. API keys may have UTC daily spend caps and expire within one year. Sessions can manage keys; delegated keys cannot. Money is added at tally, not through cronly's API. Use the [pricing page](/pricing.html) for current read and operation prices.

## Device-bound keys (devicebasedauth.org)

Instead of a copyable API key, a device can hold a [devicebasedauth.org credential](dba:concept/credential) whose private key never leaves it. First link your devicebasedauth.org account on Account (once; starting a link with [POST /api/dba/link/start](cronly:op/post__api_dba_link_start) is charged as one change). Then [enroll](dba:concept/enrollment) the device for audience `cronly.org` with actions `cronly:read`, `cronly:run`, `cronly:change`, `cronly:prose` or `cronly:secrets:write`; they become the same scopes as above. Send `Authorization: DBA <credential>` with a fresh [DPoP proof](dba:concept/dpop-proof) per request, or a ten-minute `Authorization: Bearer` access token from `dba token`. Reads and runs cost slightly more than with an API key, for [verifying the credential](cronly:price/dbaRequest); a grant's `spend_usd_per_month` becomes the credential's UTC-month cap, and [revocation](dba:concept/revocation) at devicebasedauth.org takes effect here within a minute, including queued retries. With `cronly:session` a device can also use session routes, but never manage API keys or the link. Grants only devicebasedauth.org can decide (step-up, [gates](dba:concept/gate), use limits) are billed [one decision](cronly:price/dbaDecision) per check and may answer 403 `gate_pending` until approved; retry with a fresh proof. Requests with `Authorization: DBA` are allowed from any web origin. Credentials from unlinked accounts get 403 `account_not_linked`.

```sh
dba enroll --aud cronly.org --action cronly:read --action cronly:run
dba curl https://cronly.org/api/account
curl -H "Authorization: Bearer $(dba token --aud cronly.org)" https://cronly.org/api/runs
```

## Browser apps

A static web app on any site can use cronly for its user without an API key: it embeds the devicebasedauth.org frame, which holds a per-origin device credential and signs requests to cronly.org ([Static web apps](dba:guide/static-web-apps) on devicebasedauth.org). Ask for `cronly:read`, `cronly:run` and `cronly:change` with `resources` `["job:<ns>--*", "action:<ns>--*"]` and a `spend_usd_per_month` cap, and name jobs and actions `<ns>--<name>` (namespaces never contain `--`, so `pages--*` never reaches `pages-pro--x`). Such a grant reaches only those jobs and actions: [GET /api/jobs](cronly:op/get__api_jobs) `?prefix=<ns>--` and [GET /api/runs](cronly:op/get__api_runs) `?prefix=<ns>--` list only them, [GET /api/runs/{id}](cronly:op/get__api_runs__id) opens their runs, and [GET /api/quote](cronly:op/get__api_quote) and `?dry_run=1` quote them for free. Saving a job needs its action in the grant too, and actions saved this way must be HTTP actions without variables or secrets (403 `resource_scoped_action`). Everything else answers 403 `insufficient_scope`. `GET /api/runs/{id}` returns a bounded `result` (status, timing, cost, HTTP status and `output`: up to 8,192 characters of text, its content type and whether it was truncated); treat that text as untrusted and render it as text.

## Quote, review, apply

```sh
curl -X PUT 'https://cronly.org/api/variables/base-url?dry_run=1' \
 -H 'Authorization: ApiKey YOUR_KEY' \
 -H 'Content-Type: application/json' \
 -d '{"value":"https://api.example.com"}'

curl -X PUT 'https://cronly.org/api/variables/base-url' \
 -H 'Authorization: ApiKey YOUR_KEY' \
 -H 'Content-Type: application/json' \
 -H 'Idempotency-Key: set-base-url-v1' \
 -d '{"value":"https://api.example.com"}'
```

Dry runs validate and return `quote_microdollars` without changing or charging ([PUT /api/variables/{name}](cronly:op/put__api_variables__name)). Applying is a separate request. Idempotency keys are limited to 128 characters; reuse only for the same intent. All money is integer micro-dollars. 402 reports insufficient balance or budget; 409 reports conflicting idempotency, stale proposals or overlap; 429 reports rate limits. Do not loop on a 402.

## Account as code

[GET /api/config](cronly:op/get__api_config) exports variables, actions, jobs and secret metadata. [PUT /api/config](cronly:op/put__api_config) with `?dry_run=1` validates a diff, then PUT applies it atomically. Omitted collections remain unchanged; supplied collections replace that collection. Secret values must be created through the write-only [secret endpoint](cronly:op/put__api_secrets__name). Removing a secret requires `secrets:write`. A repeated import with the same idempotency key returns its original result, including a no-op import, even after later account edits. Changed documents need a new key. Dry runs always quote the current account and do not consume the key.

## Prose

Use [POST /api/prose/{mode}](cronly:op/post__api_prose__mode) (`to-cron`, `ask` or `change`) with JSON `{"text":"…","timezone":"UTC"}`. It costs the flat [prose fee](cronly:price/proseBase) and needs prose access first ([POST /api/prose/access](cronly:op/post__api_prose_access), approved on devicebasedauth.org); the model runs through devicebasedauth.org's [model broker](dba:concept/broker) and is paid by your [provider link](dba:concept/provider-link) or DBA balance. Quote the maximum first. Translation explanations are regenerated from cron. Questions use read-only tools scoped to this account. Changes return a proposal, concrete operations, normalized before/after diffs from the reserved account snapshot, an explanation, expiry and a server application quote. The prose charge is separate from that application quote. A separate [POST /api/changes/{id}/apply](cronly:op/post__api_changes__id_apply) applies it. Any intervening configuration change makes it stale. Never treat model text as authorization.

## Remote MCP

Endpoint: `https://cronly.org/mcp`, Streamable HTTP with the API-key (or devicebasedauth.org credential and DPoP) Authorization header. Stateless JSON responses, protocol 2025-11-25. Initialize, send `notifications/initialized`, then `tools/list` or `tools/call`. GET returns 405 because this server does not provide an SSE stream. Foreign Origin headers are rejected.

AI clients such as Claude, ChatGPT and Claude Code can connect with OAuth instead of an API key. An unauthenticated request gets `401` with `WWW-Authenticate: Bearer resource_metadata="https://cronly.org/.well-known/oauth-protected-resource/mcp"`; [that document](cronly:op/get___well_known_oauth_protected_resource_mcp) names devicebasedauth.org as the authorization server. The owner approves the connection there ([Sign in with devicebasedauth.org](dba:concept/sign-in); scopes `read`, `run`, `change`, `prose`, `secrets:write`, `account:read`), and the client receives an hour-long connector token for `https://cronly.org/mcp`, sent as `Authorization: Bearer`. Link the devicebasedauth.org account on Account first. The grant's monthly spend cap applies to every tool call; the token never opens a browser session and is refused on every route except `/mcp`. Revoke the connection at devicebasedauth.org.

Tools: [list_jobs](cronly:tool/list_jobs), [upcoming](cronly:tool/upcoming), [recent_runs](cronly:tool/recent_runs), [get_run](cronly:tool/get_run), [list_one_shots](cronly:tool/list_one_shots), [quote_one_shot](cronly:tool/quote_one_shot), [schedule_one_shot](cronly:tool/schedule_one_shot), [cancel_one_shot](cronly:tool/cancel_one_shot), [explain_cron](cronly:tool/explain_cron), [prose_to_cron](cronly:tool/prose_to_cron), [quote](cronly:tool/quote), [apply_change](cronly:tool/apply_change), [run_job](cronly:tool/run_job), [balance](cronly:tool/balance), [docs_search](cronly:tool/docs_search). `docs_search` is free and searches these docs (concepts, operations, error codes, prices and tools). Each tool uses the same ordinary API and scopes. `apply_change` requires the reviewed `quote_microdollars` and checks it again before applying.

## Shared response conventions

Use `?dry_run=1` to quote billable operations without charging. Read previews return only a quote. Quotes retain `quote_microdollars` and add `operation`, `price_microdollars` and `sufficient`. Money responses expose `X-Cost-Microdollars` and, when a balance is returned in JSON, `X-Balance-Microdollars`. An insufficient-balance response includes the full `required_microdollars`, additional `needed_microdollars` and a `topup_url` (also `deposit_url`) where money and the cronly allowance are added at tally. The MCP balance tool accepts `account:read` or existing `read` keys, and retains its `id` account alias.

## Browser triggers

Create a trigger token in a job editor. It can only run that job and may be revoked. Each token has a per-minute rate limit; the job also has a one-run-per-minute limit and its normal budgets. Never place an API key in a public page.

Pin the exact SDK release and its SHA-384 integrity value when embedding the classic script. [integrity.json](/sdk/integrity.json) lists the current release. The existing `/sdk/v1/cronly.js` and `/sdk/cronly.js` paths continue to serve 1.0.0.

```html
<script src="https://cronly.org/sdk/v1.0.0/cronly.js"
 integrity="sha384-ttAOsc8gZqEbck0nbPidgwrgFR87NwYuaWAAo6zouhkJezxzjlk+e72P3v+4U9t0" crossorigin="anonymous"></script>

// Run from your page's own script:
await cronly.trigger('tk_…', { message: 'hello' });
```

CORS is open for hook requests and the public SDK asset, never for authenticated account APIs. [Costs](cronly:op/get__api_costs) accept UTC date windows up to 366 days. [Upcoming](cronly:op/get__api_upcoming) windows are bounded to 31 days and results indicate truncation. Use transactions' `next_cursor` to page permanent billing history. The unfiltered runs feed returns compact summaries across up to 100 recently run jobs. Filter by job for full logs, up to 100 per page; send `cursor=next_cursor` with the same job and filters for the next page. Cursors include a stable tie breaker so immediate retries sharing a timestamp are not skipped. NDJSON uses the same paging, with `X-Next-Cursor` in its response headers. Legacy `before=next_before` timestamp paging remains supported.

[OpenAPI contract](/openapi.json) · [llms.txt](/llms.txt) · [llms-docs.txt](/llms-docs.txt)
