# devicebasedauth.org credentials

[devicebasedauth.org](https://devicebasedauth.org) ("DBA") issues device-bound credentials:
the private key is generated on the device and never leaves it, and the credential lists what
that device may do, for which site, when and where. cronly accepts them instead of API keys,
and as a device session. Design, owner steps and open items:
[`todo/dba_integration.md`](../todo/dba_integration.md) (task S5). Modeled on hashbin's
`docs/devicebasedauth.md`.

## Using one

1. Link your DBA account once, signed in to cronly: **Account → devicebasedauth.org → Link**.
   Linking costs one change (the review dialog shows the price). A first link starts free;
   after OIDC verifies its payer, the charge and link activation commit together against that
   payer's cronly allowance. Fund that allowance in tally first. Failed or abandoned first links
   are free. Later links are charged at start; their finish and unlinking are free.
   Link approval windows default to 15 minutes; choose up to 96 hours on the Account page
   (`approval_timeout_seconds` on the start API). One DBA account links to at most one cronly account; credentials from
   unlinked DBA accounts get `403 account_not_linked`.
2. Create a credential for audience `cronly.org` at DBA, granting the cronly scopes it needs as
   actions named `cronly:<scope>`, e.g. `dba enroll --aud cronly.org --action cronly:run`.
3. Send it with a fresh DPoP proof per request: `Authorization: DBA <credential>` and
   `DPoP: <proof>` (DBA's SDK and CLI do this). A credential with periodic confirmation also
   sends `DBA-Confirmation: <confirmation>`.

Short-lived DBA access tokens (`dba token --aud cronly.org`) are accepted as
`Authorization: Bearer <token>` (JWS `typ` `dba-access+jwt`), with the same grants and no
device binding. Connector tokens DBA issues AI clients for `https://cronly.org/mcp` (JWS `typ`
`at+jwt`, `svc: "connector"`, DBA spec/credential.md §6d) are accepted on `/mcp` only; see
"Connector tokens on /mcp" below. Any other bearer token is still a Clerk session.

## What a credential may do

- **Scopes.** Each `cronly:<scope>` action (`read`, `run`, `change`, `prose`, `secrets:write`)
  its grants allow right now (time windows, places, expiry, confirmation) is a scope it holds,
  checked against `API_ROUTES` exactly like an API key's.
- **Job and action resources.** A grant limited by `resources` (`["job:nightly-*"]`,
  `["job:pages--*", "action:pages--*"]`) grants nothing at authentication; a route decides it
  again with what the route acts on as the resource (a trailing `*` matches a prefix):
  - `job:<name>`: `GET`/`PUT`/`DELETE /api/jobs/<name>`, `POST /api/jobs/<name>/run`, `pause`,
    `resume`, `/api/jobs/<name>/triggers…`, `GET /api/runs?job=<name>`, and
    `GET /api/runs/<id>` for a run of that job. `PUT /api/jobs/<name>` also needs
    `action:<its action>`: jobs name their action (there are no inline actions), so a job grant
    alone cannot point a job at an account action it was not given.
  - `action:<name>`: `GET`/`PUT`/`DELETE /api/actions/<name>`, `POST /api/actions/<name>/test`
    and its history `GET /api/runs?job=_test:<name>`. Actions saved this way must be HTTP actions
    that use no `{{var.…}}` or `{{secret.…}}` (JavaScript actions receive every secret), else
    `403 resource_scoped_action`, refused before any online decision is bought.
  - Lists are filtered, not refused: `GET /api/jobs` and unfiltered `GET /api/runs` show only the
    jobs the grant allows, and meter only those. With `?prefix=<p>` the list is decided with
    resource `job:<p>*`; a prefix the grant does not cover shows the granted jobs under it.
  - `GET /api/quote` decides `job=<name>` (and the jobs counted for `resource=runs`) offline
    only; `?dry_run=1` works on every route above.

  Everywhere else (the account, configuration, variables, secrets, upcoming, costs, ledger,
  prose, MCP) it grants nothing. Its other constraints still apply. One that needs DBA online is
  asked with the resource (one billed decision per resource; lists only with `?prefix=`), and only
  after a free offline grant and an unrestricted online one have had their turn. Browser apps use
  these grants per namespace: [`browser-apps.md`](browser-apps.md).
- **Network rules** (`net.client`, credential vocabulary 2). Address rules match the peer
  address Cloudflare reports (`CF-Connecting-IP`): `cidrs` directly, and `dns` names after
  cronly resolves them over DNS-over-HTTPS (1.1.1.1, cached 30–300 s per isolate; `dnssec: true`
  needs a validated answer). A name that does not resolve matches nothing. cronly does not fetch
  DBA's named lists (addresses, areas or hours), so they match nothing either. **Latency** rules (`max_rtt_ms`,
  `samples`, `reuse_s`) are timed with a challenge: when a route needs a scope only such a grant
  could allow, cronly answers `401 use_dpop_nonce` with a `DPoP-Nonce` header (also in the body
  as `dpop_nonce`), and the device retries at once with a proof carrying it; the round trip is
  the measured latency. DBA's CLI and browser SDK answer by themselves. A nonce is good for 10
  seconds, only for the key and address it was sent to; `samples` allows that many tries, the
  best counting; a pass is reused for `reuse_s` seconds from the same key and address. Each
  challenge answered adds one `dbaRequest` to the read or run that finally passes; abandoned
  challenges cost nothing. Grants scoped to `resources`, and grants that also need DBA online,
  are not challenged. Route rules need relays, so they are refused. `net.server` is the
  device's own check of cronly and is ignored here.
- **Device session & stepped-up account authority.** `cronly:session` makes the credential a
  device session: every user scope and `SESSION` routes (key list, link status, logout), with
  free single-object reads matching Clerk and DBA OIDC sessions (unfiltered `GET /api/runs` is
  metered for every session). It never reaches `ACCOUNT_SESSION` routes on its own.
  `cronly:account` reaches `ACCOUNT_SESSION` routes (export, close, API keys, job adoption, DBA
  link) one request at a time, and **only** via an online DBA step-up approval (`require.step_up`,
  answered by a person — never offline, never by timeout, and never for connectors).
- **Direct DBA sign-in (no Clerk needed).** `POST /api/auth/dba/start` and
  `POST /api/auth/dba/finish` let any devicebasedauth.org user create or open their cronly account
  (`dba_<acct>`, or their already-linked account) and receive a revocable `crs_` account-session
  bearer token (`ACCOUNT_SESSION`, 12 hours, ended immediately by `POST /api/auth/logout` or
  account closure).
- **Spending.** The credential id (`crd_…`) is the request's key id, so reads are metered and
  every hold and charge counts against the credential. The tightest
  `limits.spend_usd_per_month` among its `cronly:` grants becomes its UTC-month cap in µ$
  (rounded down); refusals are `402 key_budget_month`. Device sessions spend the same way.
- **Retries** a credential's runs queued re-check it before they are reserved: unlinked,
  expired or revoked (status list or webhook) credentials have their retries dropped.

## Set up an account from a terminal

Run the helper from this checkout. Open its approval URL in a browser on the same computer and
approve at devicebasedauth.org. The registered callback returns the one-time code to the waiting
loopback listener. The terminal completes the existing sign-in or link flow.

```sh
session="$(node scripts/dba-terminal.mjs)"
```

This opens the account already linked to your DBA identity or creates a DBA-only account. It
writes the 12-hour revocable session token to stdout for capture or direct storage. For an
existing cronly account, supply that account's session to the linking command:

```sh
CRONLY_SESSION_TOKEN="$session" node scripts/dba-terminal.mjs --link
```

Set `--wait` in seconds if needed. Sign-in lasts up to 900 seconds. Linking can wait up to
345600 seconds. First-link funding and charges are identical to the workspace flow.

If something breaks, the script offers to send a problem report, after showing it;
`node scripts/dba-terminal.mjs --report` makes one ([what it holds](pages/problem-reports.md)).

A terminal client can pass its bound IPv4 loopback port as `terminal_port` to the existing start
route. Check that the callback's state matches the returned `terminal_state`, then POST the code
and state to the matching finish route. Include the start ticket for sign-in or the same account
authorization for linking.

## Grants that need DBA online

Grants with `require.step_up`, `require.gates`, `require.online` or `limits.uses`, and actions
whose cronly.org catalog entry requires gates (`{ action, gates: { require: true } }`), can only
be decided by DBA. When a route needs such a scope, cronly holds one `dba_decision` price under
the credential's cap, then asks DBA (`POST /api/v1/authorize`, which DBA bills to cronly.org):

| Answer | Means | Charged |
|---|---|---|
| The route runs | DBA allowed it; the response's `cost_microdollars` includes the decision | decision + route |
| `403 gate_pending` with `gate_request` | The grant's gates have not approved yet. Retry with a fresh proof (DBA's `fetchWithGates()` and `dba curl --dba-wait` do this) | decision |
| `403 dba_denied` with `dba_code` and `reasons` | DBA refused | decision |
| `401 invalid_auth` with `dba_code` | DBA refused the credential itself | decision |
| `503 dba_unavailable` | DBA could not decide (5xx, 429, other 4xx, unfunded operator account, unreachable) | nothing |
| `403 online_decision_required` | A dry run needed an online decision; dry runs never ask DBA | nothing |
| `403 online_required` | cronly has no `DBA_API_KEY`, so these grants cannot be used | nothing |
| `402 key_budget_month` | The decision would pass the credential's cap; DBA is not asked | nothing |

Only the scope the route needs is checked online; scopes allowed offline never are, and
`ACCOUNT_SESSION` routes never ask for a session.

## Revocation

cronly verifies credentials offline with DBA's keys, status lists and the cronly.org action
catalog (each cached per isolate). DBA also pushes revocations to `POST /api/dba/events`
(signed `dba-event+jwt`, spec/events.md at DBA); they are recorded in `DbaRevocationsDO` and
every isolate picks them up within 30 seconds. If DBA's keys, status lists or catalog cannot be
fetched, verification fails closed with `503`. Each DPoP proof is accepted once across all
isolates (`DbaReplayCacheDO`).

## Signing in to the workspace with devicebasedauth.org

The workspace (`/app.html`) offers **Continue with devicebasedauth.org** (OIDC account sign-in:
works with no Clerk account, creates or opens your cronly account directly, and reaches every
`ACCOUNT_SESSION` route with a revocable `crs_` session token) and **Use a device key** (enrolls
this browser for `cronly:session` with a non-extractable WebCrypto key in IndexedDB).

- **Session read pricing is unified (§4.2.3a):** single-object reads are free for Clerk, DBA
  OIDC sign-in, and DBA device sessions alike. Unfiltered cross-job `GET /api/runs` is metered
  for every session.
- **Device sessions** (`cronly:session`) leave out `ACCOUNT_SESSION` actions unless the device
  steps up online with `cronly:account`. **Sign out** revokes the `crs_` session server-side and
  deletes device keys locally. **Account → End every sign-in**
  (`POST /api/auth/logout {"everywhere":true}`) revokes every `crs_` session of the account.
- **The SDK** is DBA's released v1.4.0 bundle, vendored unmodified at
  `frontend/vendor/devicebasedauth.js` and pinned by its SRI hash
  (`src/vendor/devicebasedauth.test.js`). It is served from cronly's own origin and loaded only
  when a device session is in use or offered, so the workspace never depends on
  devicebasedauth.org serving it.

## Browser apps on any site

API and `/mcp` calls carrying `Authorization: DBA` get `Access-Control-Allow-Origin: *` (no
cookies; the key cannot be exported from the page that holds it). Preflights on `/api/` and
`/mcp` that ask to send `DPoP` are allowed from any origin. Clerk sessions, API keys and DBA
bearer access tokens get no CORS. Responses expose `X-Next-Before`, `X-Next-Cursor`, `X-Cost-Microdollars`,
`X-Balance-Microdollars`, `DPoP-Nonce` and `WWW-Authenticate`.

Apps that should not hold a credential on their own origin go through the devicebasedauth.org
frame with a grant limited to their namespace (`job:<ns>--*`, `action:<ns>--*`); see
[`browser-apps.md`](browser-apps.md) for the routes, quotes, results and errors.

## Connector tokens on /mcp

AI clients (Claude, ChatGPT, Claude Code) connect to `https://cronly.org/mcp` with
devicebasedauth.org as their OAuth authorization server (DBA STATUS B17 VX6/AN2; cronly B4). A
`401` from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="https://cronly.org/.well-known/oauth-protected-resource/mcp"`;
that RFC 9728 document (also at `/.well-known/oauth-protected-resource`) names
`https://devicebasedauth.org` (locally, `DBA_ISSUER`) and lists the scope values DBA accepts for
cronly: `account:read`, `read`, `run`, `change`, `prose`, `secrets:write`. The owner approves at
DBA, and the client gets an hour-long connector token (`Bearer`, `typ` `at+jwt`,
`svc: "connector"`, `aud: ["cronly.org"]`, `cronly:<scope>` grants, no device key), renewed with
a refresh token.

- Grants become scopes exactly as for device credentials; the DBA account must be linked
  (`403 account_not_linked` otherwise), and `spend_usd_per_month` is the connector's monthly cap.
- Every route except `/mcp` refuses it (`403 connector_token_mcp_only`); `cronly:session` is
  ignored, so it never opens a session. Tool calls run as forwarded API requests under it.
- Its row under "Credentials used here" is the connector record (`kind: "connector"`,
  `client_id`, no device); it holds the cap and status entry. Revoking the connection at DBA (or
  the webhook) refuses it like any credential.
- Grants that only DBA can decide online open nothing for a connector: DBA's online decisions
  take device credentials and access tokens only.
- A job saved through a connector is bound to it (see "Authority for unattended jobs"); its row
  expires an hour after the client last used it, so such a job stops running unless the client
  keeps renewing. Adopt it from the workspace to run it on account authority.

## Routes

| Route | Access | Does |
|---|---|---|
| `GET /api/dba/link` | session | `{ linked, dba_account, linked_at, superseded, credentials }` |
| `POST /api/dba/link/start` | account session | `{ url }`: send the browser there; DBA returns it to `/auth/dba/callback`. Charged as a change; `?dry_run=1` quotes it |
| `POST /api/dba/link/finish` | account session | Body `{ code, state }` from the callback. `409 dba_account_linked` if another cronly account holds the DBA account |
| `DELETE /api/dba/link` | account session | Unlink; that DBA account's credentials stop working here at once |
| `GET /.well-known/oauth-protected-resource[/mcp]` | public | RFC 9728 metadata for `/mcp` (see "Connector tokens on /mcp") |
| `POST /api/dba/events` | public (DBA-signed) | DBA's revocation webhook; `204` when applied, `400 invalid_event` otherwise |

"Session" is the account's own sign-in or a device session; "account session" is the
account's own sign-in only.

## Errors

| Code | Status | Means |
|---|---|---|
| `proof_required`, `invalid_proof`, `stale_proof`, `key_mismatch`, `replayed_proof` | 401 | Missing, wrong, stale or replayed DPoP proof |
| `revoked`, `expired`, `wrong_audience`, `invalid_signature` | 401 | The credential itself is not acceptable here |
| `invalid_auth` | 401 | Revoked, expired or unlinked when a hold or queued retry re-checked it |
| `connector_token_mcp_only` | 403 | A DBA connector token was sent somewhere other than `/mcp` |
| `account_not_linked` | 403 | The credential's DBA account (`dba_account`) is not linked |
| `jwks_unavailable`, `status_unavailable`, `catalog_unavailable`, `dba_unavailable` | 503 | DBA could not be reached; nothing was charged for verification |
| `gate_pending`, `dba_denied`, `online_required`, `online_decision_required` | 403 | See "Grants that need DBA online" |
| `resource_scoped_action` | 403 | An action saved through a resource-scoped grant uses JavaScript, variables or secrets |
| `use_dpop_nonce` | 401 | A latency rule needs a timed retry: resend at once with a proof carrying `DPoP-Nonce` |

## Prices

See [`docs/business/pricing.md`](business/pricing.md): reads and runs by a DBA
caller add `dbaRequest` (7 µ$) for verifying the credential, once more per timed challenge
answered (at most 5); an online decision is `dbaDecision`
(59 µ$); linking is priced on its own (`dbaLink`, 59 µ$).

## Operating it

- `DBA_ISSUER` (variable, optional): the issuer, default `https://devicebasedauth.org`. Local
  mode also accepts `http://localhost…`.
- `DBA_API_KEY` (secret, optional, pushed by CI): a DBA API key of the cronly.org audience owner,
  for online decisions. Without it, online-only grants answer `online_required`.
- `DBA_RTT_SECRET` (secret, optional, pushed by CI): at least 32 random characters, sealing timed
  DPoP nonces for latency rules. Without it, grants with `net.client.latency` are refused.
- At DBA, as the cronly.org audience owner: register `https://cronly.org/auth/dba/callback` for
  client `cronly.org`, and set the revocation webhook to `https://cronly.org/api/dba/events`
  (`PATCH /api/v1/audiences/cronly.org` with `{"revocation_webhook": …}`; test it with
  `POST /api/v1/audiences/cronly.org/webhook-test`). Fund the operator account: DBA bills each
  link sign-in and online decision.
- Durable Objects (migration `v4` adds the last two): `DBA_LINKS` (`DbaLinkDO`),
  `DBA_REVOCATIONS` (`DbaRevocationsDO`) and `DBA_REPLAY` (`DbaReplayCacheDO`). List all three
  in `CRONLY_DO_NAMESPACES` so the cost monitor counts them.

## Authority for unattended jobs

A job saved by a scoped API key or DBA credential retains a read-only `creator_key_id`.
Schedules, webhook invocations and retries reserve against that creator’s current UTC-month
allowance across all its jobs. DBA attempts also pay the normal 7 µ$ verification fee. Expired
or revoked creators stop before customer HTTP or JavaScript executes. A status-provider outage
on a scheduled or webhook run produces a paid failure without customer execution or JavaScript
activation. The existing pre-reservation retry credential check remains in place as well.

Editing a delegated job through an account session preserves its creator. To take over its
future authority and billing explicitly, use `POST /api/jobs/:name/adopt`; quote with
`?dry_run=1` first. Adoption costs one normal change. DBA device sessions and API keys cannot
adopt jobs. A fresh credential can instead reapprove the job by saving its definition again.

Legacy jobs without stored provenance cannot spend unattended (their schedules, webhooks, retries
and broker renewals pause before any hold) until an explicit adoption or a fresh scoped save, so
every recurring charge is attributed. Unattended creator checks wait inside JobDO for at most two
status fetches bounded by a 2-second timeout; `dbaUnattendedCheck` (9 µ$, the lowest integer passing
the floor) prepays them on every DBA-attributed scheduled, webhook or retry run. A status outage
during a retry's pre-check no longer causes unpaid redelivery: the retry reserves and its post-hold
check settles the outage as one paid failure without customer execution. Discovery therefore
advertises `credential_spend_covers_recurring: true` (DBA B11 J5).

## Job credentials for other sites

A job can hold a credential for any site registered as an audience at devicebasedauth.org, not only
the ones cronly knows. The action sends it as its whole Authorization header, to that site's exact
HTTPS origin:

```
POST /api/jobs/<name>/dba
{ "access": { "aud": ["tasks.example.com"],
  "grants": [{ "actions": ["todospace:system:run"], "resources": ["org:org_…"],
               "limits": { "spend_usd_per_month": 1 } }] } }

{ "type": "http", "method": "POST", "url": "https://tasks.example.com/…",
  "headers": { "Authorization": "{{dba.tasks.example.com}}" } }
```

- cronly reads the site's action namespace from its public registration
  (`GET /api/v1/audiences/<name>` at DBA) before charging anything, and seals it with the job's key.
  `400 unknown_audience` means the site is not registered; `503 job_issuer_unavailable` means DBA
  did not answer.
- Grants name a namespace, not a site, so one job cannot hold two sites that share one (two
  todospace instances, say). Use a job for each.
- Refused: a site registered under a namespace cronly already knows, cronly.org itself, hosts
  cronly never calls (such as `*.workers.dev`), and tally, which moves the owner's money outside
  any budget a job has here. Vendor audiences (`github.com` and the like) are used only by
  provider actions, never in a header.

## HashBin living documents

A HashBin living document (its `docs/living.md`; DBA B17 VX12) is a page a model rewrites from
fresh data and republishes under an alias. A plain `http` job runs it, with no special action:
`POST https://hashbin.org/api/living/<id>/run` with `Authorization: {{dba.hashbin.org}}`, and job
access granting `hashbin:content:write`. HashBin's create answer includes both, as `cronly.job`
(one entry for `jobs`) and `cronly.dba` (the body for `POST /api/jobs/<name>/dba`). The model runs
on HashBin's publish-step credential, so the job needs no `dba:models:invoke`. The run continues on
HashBin after the 30-second HTTP timeout. A failure answers `4xx`/`5xx`, so the run fails and
retries as configured; a retry during a run is refused with `409 living_running`.

## Prose through the Claude broker (DBA B13)

Prose (`POST /api/prose/to-cron`, `ask`, `change`, and the `prose_to_cron` MCP tool) calls
devicebasedauth.org's Claude broker, never Anthropic with a cronly key. Each account sets up **prose
access** once: a cronly-held credential (device `cronly.org prose`) that the owner approves on
devicebasedauth.org for `dba:models:invoke` on `claude/<prose model>`, with `limits.tools` naming
the three read-only tools, `max_output_tokens` and a monthly budget.

1. `POST /api/prose/access` `{ "budget_usd_per_month": 1, "payers": ["link", "balance"] }`
   (Idempotency-Key; 102 µ$) returns `approval_url`. `payers` is optional; without it only the
   owner's provider link pays.
2. Approve on devicebasedauth.org, then `POST /api/prose/access/finish` (102 µ$).
3. Prose then costs a flat 500 µ$ per request. The model is paid by the owner's link (or DBA balance
   when the grant lists it) and DBA's broker fee by their DBA balance, within the budget.
   `dba_cost_microdollars` in each answer reports DBA's charge.

`GET /api/prose/access` shows its state and `renew_at`; `POST /api/prose/access/renew` (102 µ$)
renews it before it ends, and `DELETE /api/prose/access` forgets and revokes it, as unlinking, linking another account and
closing the account do. Without active
access prose answers `409 prose_access_needed` before any hold; when DBA refuses the credential it
becomes `needs_reapproval` (`409 prose_access_refused`), and a refused payment answers
`402 prose_broker_refused` with DBA's code. Neither refusal is charged.

## Model calls (`ai` actions)

An action `{ "type": "ai", "provider": "anthropic" | "openai" | "google", "model", "prompt",
"system"?, "max_tokens"? (1–8192, default 1024), "output_schema"?, "link"?, "timeout_seconds"?
(1–60, default 30) }` makes one model call through devicebasedauth.org's model broker
(`/api/v1/claude/messages`, `/openai/responses` or `/gemini/generate`). The job needs access to
`devicebasedauth.org` with the single action `dba:models:invoke`, its resources naming the models
(`claude/claude-haiku-*`, `openai/gpt-5-mini`, `gemini/*`), and a monthly budget. The call is
signed with the job's own credential and a fresh DPoP proof; no vendor key exists in cronly.

- **Who pays.** The vendor bills the owner's provider link (Anthropic, OpenAI, Google Vertex or
  Azure Foundry on devicebasedauth.org). DBA charges its `broker_fee` to the owner's DBA balance and
  counts it against the job grant's monthly budget (`credential_budget_reached`, 402) and the
  link's own cap. Cronly charges the normal run price plus the 22 µ$ job-proof surcharge.
- **Hygiene.** Prompts may use `{{var.*}}` and run built-ins, never secrets or trigger input. The
  run's input goes to the model as a separate block labelled as data, not instructions. Tools are
  off (the broker refuses them).
- **Output.** The run's output is the model's text, typed `ai` in run results. With
  `output_schema` (a JSON Schema of type object) the vendor's structured-output mode is requested
  and cronly checks the answer too: a run whose output is not JSON or does not match fails, as do
  refusals and answers cut off at `max_tokens`. Broker refusals keep their code in the run's error.

## Claude agent sessions (`agent_session` actions)

An action `{ "type": "agent_session", "provider": "anthropic", "agent": "agent_…", "agent_version"?,
"environment_id": "env_…", "prompt", "outcome_rubric"?, "budget_cents"? (1–100000), "wait"?
(default true), "timeout_seconds"? (5–60, default 60), "link"? }` starts a session of one of the
owner's own Claude Managed Agents through devicebasedauth.org (`POST /api/v1/claude/sessions`),
paid by their Anthropic link. The job needs `devicebasedauth.org` access with `dba:models:invoke`
and the agent as resource (`claude-agents/agent_…`).

- The prompt follows the `ai` hygiene (variables, no secrets or input); the run input is a
  separate data block. With `outcome_rubric`, the prompt becomes a graded outcome
  (`user.define_outcome`). `budget_cents` sets the session's spend cap at Anthropic.
- With `wait`, cronly polls the session (within the timeout and the run's six signed requests)
  and reads its final agent message. The output is JSON `{ session_id, status, stop_reason,
  message }`. A session left waiting for a tool confirmation, at its budget, or reporting an error
  fails the run; one still running at the timeout fails it too and keeps running at Anthropic, so
  use `wait: false` (output: the session id) for long tasks, and no retries if a duplicate session
  would matter.
- Each broker call is one DBA `broker_fee` (start, each poll, the events read), counted against
  the job grant's monthly budget; the session's own cost is billed by Anthropic to the link's
  organization. OpenAI agent sessions are not available yet.

### Finishing long sessions from Anthropic's webhooks (`mode: "result"`)

A waiting run gives up after 60 seconds. For longer tasks, start with `wait: false` and let a
second job finish the session when Anthropic says it stopped, instead of polling:

1. In the Claude Console, add a Managed Agents webhook pointing at a Subetha ingest source:
   `POST https://subetha.us/v1/ingest-sources` with `{ "provider": "anthropic", "topic":
   "@you/claude", "secret": "whsec_…" }` (the secret the Console shows). Subetha verifies each
   delivery and republishes a thin event on the topic, tagged `ingest`, `anthropic` and the
   event type (`session.status_idle`, `session.status_terminated`, …).
2. A job whose action is `{ "type": "agent_session", "mode": "result", "agent": "agent_…",
   "timeout_seconds"?: 5–60 (default 30) }`, with devicebasedauth.org access granting the same
   `claude-agents/agent_…` resource, and a Subetha-verified trigger
   (`POST /api/jobs/<name>/triggers` with `{ "verify": { "subetha": true } }`).
3. A Subetha webhook endpoint in `cronly` format for that trigger, subscribed to the topic with
   the tag filter `["anthropic", "session.status_idle"]` (and another for
   `session.status_terminated`).

Each delivery runs the job: it reads the session named in the event (`data_id`) and its events
through devicebasedauth.org (two broker fees) and succeeds or fails as a waiting run would, with
output `{ session_id, status, stop_reason, message, started_by? }` (`started_by` names the job and
run that started it). A manual run with input `{ "session_id": "sesn_…" }` does the same. Events
it cannot finish succeed with `skipped`: `not_finished` (still running), `not_a_session`,
`not_started_here` (not started through devicebasedauth.org by this account) and `other_agent`
(another agent's session; give each agent its own result job). A job runs at most once a minute,
so sessions ending closer together are delivered again by Subetha's retries.

## Registering the audience

`GET /.well-known/dba-audience.json` publishes cronly's action catalog, redirect URI and revocation
webhook as [DBA's setup file](https://github.com/curtcox/device-based-auth/blob/main/spec/audience-setup.md),
with the account ids in the `DBA_AUDIENCE_ACCOUNTS` variable (comma-separated) as those that may
register it. The owner enters `cronly.org` at <https://devicebasedauth.org/app.html#audiences>, chooses
Register, and applies the differences shown. Do it again when `src/api/audience-setup.js` changes.

## Automated DBA domain ownership proof

Publication is available only on the deployment’s `APP_ORIGIN`. Configure a separate origin and publishing key for staging.

Set the optional Worker secret `DBA_DOMAIN_PROOF_KEY` to a unique random base64url value of 32–128
characters for this deployment. Use a different secret in each environment. The publishing API
requires it in `X-DBA-Domain-Proof-Key`. Account keys, browser sessions and MCP tokens do not
authorize this operator API.

1. Get the challenge document from DBA's
   [domain proof API](https://github.com/curtcox/device-based-auth/blob/main/spec/domain-proof.md).
2. `PUT /api/dba/domain-proof` with the returned `document` as the JSON body. Save the
   returned `ETag`. `GET /api/dba/domain-proof` checks the active document using the same secret.
3. DBA fetches `GET /.well-known/devicebasedauth.json` from the exact configured origin without
   credentials. The operator can request DBA verification before registering the audience.
4. After registration, `DELETE /api/dba/domain-proof` with `If-Match` set to the saved
   ETag. A stale ETag returns `412 proof_changed` so one run cannot delete another run's proof.
   A repeated cleanup of an absent proof returns 204. Proofs stop being served at expiry.

From the DBA checkout, set `DBA_API_KEY` and `DBA_DOMAIN_PROOF_KEY` in the environment and run
the [publish, verify and remove example](https://github.com/curtcox/device-based-auth/blob/main/docs/samples/domain-proof.mjs).
This verifies publication without registering an audience. Add `--mcp` to use DBA's MCP tools
for challenge issuance and verification.

```sh
node docs/samples/domain-proof.mjs https://cronly.org/api/dba/domain-proof
```
