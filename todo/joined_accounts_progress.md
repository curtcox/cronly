# Joined accounts with DBA (B3): progress

Moved verbatim from STATUS.md, where it followed the backlog table, when work tracking
moved to [TASKS.md](../TASKS.md) (2026-12-12). Whether B3 is done is told by its task
there. The shared plan is `../device-based-auth/todo/joined_accounts.md`.

B3 / joined J5: summaries accept at most 32 distinct `credentials=crd_…,…` filters and return current UTC-month per-credential spend, without scanning jobs or exposing another account. Discovery advertises credential_spend_version 1.

B3 / joined J5 recurring work: saved jobs now retain the credential that authored their definition. Scheduled/webhook/retry holds enforce that credential’s caps and attribute spend to it; revoked/expired creators stop unattended work. Only an ACCOUNT_SESSION can explicitly adopt a delegated job. Device sessions cannot turn their permissions into permanent account authority. 1102 tests cover creator caps across jobs, expiry/revocation, provider failures, explicit adoption and accurate quotes. Full recurring readiness remains closed pending legacy attribution migration and retry cost review.

B3 / joined J6 identity foundation: `executor/job-identity.js` creates per-job P-256 keys sealed
with the existing versioned AES-GCM/HKDF keyring, under a separate job/account-bound name.
Broker code reopens non-extractable keys; customer secrets/config exports never receive them.
Enrollment requests pin the already-linked DBA account and notify Cronly on revocation without
adding audience authority. Explicit sibling grants and finite micro-dollar budgets are bounded
to 4 KiB; master-key rotation preserves the device identity. Crypto/rotation tests pass. This
foundation is not yet exposed by an API; enrollment polling, renewal, templates and UI remain.

B3 / joined J6 issuer boundary: bounded enrollment/poll helpers reject redirects and foreign
issuer URLs; returned credentials must pass real signature/status verification plus saved
owner/key, audience, action/resource/budget and lifetime checks. Owner-narrowed audiences are
accepted. These helpers remain internal; paid state/queue/runtime integration is next. External
issuer HTTP must stay in Worker/queue turns so Durable Objects do not wait on remote networks.

B3 / joined J6 paid state: private AccountDO broker rows now keep key creation and its fixed
prepayment atomic, encrypt poll tokens and issued credentials, bound same-operation retries,
and separate verified approval from activation so a concurrent revocation wins. Quotes preserve
state; failed key sealing rolls back the charge. Setup/completion/rotation use the existing
100 µ$ change price, with normal DBA verification fees when applicable; the bounded operation
model passes the floor at 61 µ$ worst-case cost. This private foundation has no public routes yet;
retention, retirement, queue renewal, coordinator, execution templates and UI remain before rollout.

B3 / joined J6 revocation watches: private cid-to-job registrations are installed before
activation and report earlier signed revocations. Renewals cannot clear a revocation. Failed
AccountDO notifications return 503 so the issuer retries; duplicate callbacks do not rewrite
job state. Watches expire with the credential and pruning is transactional. The 100 µ$ broker
operation still passes its minimum cost floor with watch storage included. Setup routes remain
private pending coordinator, retention/retirement and runtime integration.

B3 / joined J6 coordinator: Worker-only setup/completion/rotation now select public response
fields, confirm both link halves and the configured issuer, and refuse Cronly self-call grants.
Issuer I/O runs after atomic prepayment, outside AccountDO transactions. Completion polls once,
verifies the real signature/key/account/grants and registers a revocation watch before activation.
Retry after watch failure reuses the saved verified approval without polling or charging twice;
earlier revocation and a callback during activation both win. No public route is exposed yet;
retention/retirement, renewal and execution are still required.

B3 / joined J6 retention: setup prepays a <=20 KiB encrypted row and <=256-byte sorted expiry
index. Account alarms prune at most 25 expired keys per turn, preserving earlier run-hold
alarms and permanent billing receipts. Interrupted/denied/expired enrollment keys are retained
through the last possible credential expiry (requested lifetime plus bounded enrollment/skew),
and cannot be silently replaced. This closes indefinite key storage and premature key loss;
early upstream retirement, renewal and runtime integration remain before public setup.

B3 / joined J6 retirement: private Worker cleanup stops access before network I/O, uses fresh
DPoP proofs bound to the issuer self-revoke endpoint, and handles nonce challenges in at most
five prepaid attempts. It also works after job deletion or unlink. Pending approval can be
collected solely to revoke it, never activated; ambiguous expired tickets and exhausted cleanup
retain keys with needs_attention until safe expiry. Confirmed single-ticket revocation frees
the encrypted key. Signed webhook confirmation avoids redundant issuer calls. Public routes,
automatic maintenance/renewal, template execution and UI still remain.

B3 / joined J6 HTTP runtime: only whole Authorization headers may use {{dba.hashbin.org}} or
{{dba.subetha.us}}. A claimed prepaid hold binds the job/key/template; at most six fresh proofs
are signed for exact method/audience URLs, including nonce retries and same-origin redirects.
Cross-origin forwarding is refused. Local/global links, revocation watch, enabled job and
creator-key expiry/revocation are checked; broker material never enters customer secret context.
Echoed credentials/proofs are redacted without replacing customer redaction labels. Runs reserve
a minimum-floor 20 µ$ surcharge before signing (six writes, 18 private requests). Public broker
routes, automatic renewal/retirement queue and UI remain.

B3 / joined J6 renewal foundation: private paid maintenance reuses one receipt for at most
three issuer attempts, answers nonces with fresh proofs, verifies stable identity/narrowed
approval, and extends key retention before upstream work (including a lost reply). Watch
registration retries do not renew or charge again. Job/creator caps, expiry and DBA revocation
are checked; disabled/unlinked jobs cannot renew. Refusal/exhaustion stops further automatic
billing and retains the old key/credential for revoking the same cid. Queue scheduling at
two-thirds lifetime and public surfaces are still unbuilt.

B3 / joined J6 scheduling: Account alarms prepay one renewal at two-thirds lifetime, then a
secret-free Queue message performs at most three issuer attempts under the same receipt.
Deleted/unlinked jobs stop in the definition/link transaction and queue at most five prepaid
retirement attempts. Disabled jobs leave the renewal schedule. Empty wallets/caps pause once;
failed or interrupted enqueue has a watchdog, and stale/replayed queue messages cannot create
new billing or use a replacement key. Issuer HTTP stays in Worker turns. Bounded watch/status
metadata, schedule/outbox/watchdog sizes and a month-rollover/redelivery test preserve the
100 µ$ broker cost floor. Public routes/UI, rotation tooling and real J9 job checks remain.

B3 / joined J6 public broker API: declared scopes, paid-operation idempotency, free mutation
quotes, metadata-only status and bounded retirement are exposed under /api/jobs/:name/dba.
Issuer failures report the prepaid broker cost. Public JSON cannot supply trusted approval
payloads or billing authority. Retained-key inventory is paginated and requires secrets:write;
master rotation/script includes deleted/unlinked jobs, preserves identity and skips current
versions. Full suite: 1,195 tests; lint and file sizes pass. UI and the real local broker
scenario remain; production deployment stays gated.

B3 / joined J6 editor: saved jobs now offer explicit sibling actions/resources/monthly budgets,
a separate paid approval check, same-operation retries and cleanup with retained-key status.
No background approval polling. Approval links are issuer-bound and metadata is escaped.
Run maxima include broker proof and DBA creator verification prices. Mobile browser checks
cover both color preferences, quote/apply separation, no polling, cleanup and unsafe metadata.
The interrupted-setup check reuses its original payment identity/grants. Full unit/integration
suite: 1,195 tests; full browser suite: 43 tests plus the targeted retry check; lint/sizes pass.

B3 / joined J9 broker transport: local mode can map canonical sibling URLs to the configured
four-site loopback origins. AccountDO still checks the frozen audience before signing the
actual transport URL. Nonces and same-site redirects get fresh proofs; arbitrary loopback,
cross-site redirects and ordinary-action internal requests remain refused. Production ignores
the mapping. Full suite: 1,198 tests; lint/sizes pass. The real local job enrolls and uploads
to Hashbin; the complete four-Worker scenario is under acceptance.

B3 / joined J5 legacy authority: newly owner-created/adopted jobs record creator_key_id:null.
Missing legacy authority pauses unattended runs/retries and broker renewal before any hold or
issuer call. Ordinary owner edits preserve the unknown state; an explicit paid account-session
adoption or a fresh scoped save establishes authority. The editor explains the pause and offers
quoted adoption with account sign-in. Config imports ignore readonly provenance during diffing,
so unchanged exports remain free. Full 1,202 tests, 45 browser tests, lint and file sizes pass.
Recurring discovery remains gated on the retry-cost audit.

B3 / joined J5 cost audit: pushed-revocation checks now perform one indexed status lookup, with
a bounded per-status 30-second cache. Authentication and unattended creator checks no longer
scan or copy the revoked fleet. Verified events still invalidate immediately; provider status
remains authoritative on storage outages. Large-fleet, expiry and concurrent-binding regressions
pass; full 1,206 tests, lint and file sizes pass. Retry provider-wait/recovery budgeting closed 2026-12-01: DBA fetches time out at 2 s, a retry's pre-check outage reserves and settles as one paid failure, and DBA-attributed unattended runs/hooks add `dbaUnattendedCheck` 11 µ$ (lowest passing the floor). Discovery advertises `credential_spend_covers_recurring: true`.

B3 / joined J8 account lifecycle (2026-12-01): `GET /api/account/export` (account session, free:
definitions with secrets redacted, key metadata without hashes, DBA link, ledger and audit first
pages) and `DELETE /api/account` (`{"confirm":"delete"}`, refused to agent browsers; only with a
zero balance and no holds, so no money changes hands; deletes definitions, stops jobs, revokes keys,
unlinks DBA; ledger/audit kept; later sign-ins answer 403 `account_closed`).

B3 / joined J8 conventions: JSON replies and errors mirror integer money in standard cost/balance
headers; MCP aggregates nested tool billing. Free quotes retain quote_microdollars and add
operation/price_microdollars/sufficient. Read previews return only a free quote, without the
paid payload or balance. Insufficient balance includes the full required price,
existing shortfall field and a deployment-bound deposit link. MCP balance now uses the narrow
account:read summary without job scans; existing read keys and the id alias still work. The
workspace offers balance-only keys. Full 1,213 tests, 45 existing browser checks plus the new
real key/MCP flow, lint and file sizes pass. Prices are unchanged. Root gateway catalog scope
changes wait for the existing Cronly production release gate.

B3 / joined J7 trigger foundation: `verify:{subetha:true}` creates a per-trigger HMAC secret
for a Subetha webhook endpoint. Only fresh, exact-body signatures reach a prepaid run; the
HMAC-covered message id controls deduplication. Plain hooks and GitHub triggers cannot bypass
that check. Embedded site-event claims remain untrusted until separately verified. Producers,
consent, event tokens and delivery pricing remain in DBA's shared plan. Production remains gated.
