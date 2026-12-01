# Subetha webhook triggers (joined accounts J7)

Create a trigger for an existing job with `POST /api/jobs/<name>/triggers` and
`{"verify":{"subetha":true}}`. Quote with `?dry_run=1` first; the ordinary change price applies.
The create response includes `url` and `subetha_secret`. Configure a Subetha `webhook` endpoint
with `format:"cronly"`, that address and `secret:subetha_secret`. The preset preserves the
ordinary signed JSON envelope; chat-specific formats cannot authenticate it. This needs the
Subetha release that implements the Cronly preset. Subscribe that endpoint to the desired
topic with Subetha's existing filters. Treat both URL and secret as credentials.

Cronly checks `X-Subetha-Signature: t=<unix>,v1=<HMAC-SHA256 hex>` over the exact UTF-8
`<t>.<body>`, with a five-minute clock tolerance. It accepts POST only and at most 8192 bytes.
The JSON envelope must contain a bounded message id. Deduplication uses that signed body id,
not `Idempotency-Key` or the unsigned message-id header; retrying a delivery cannot enqueue
another run, including after a cold restart. Existing run-history/receipt retention bounds
still apply, and very late/re-signed messages are subject to those normal replay rules.

The job receives `input.subetha_message_id` and `input.subetha_message` (the exact JSON body).
Templates can use the id directly; JavaScript can parse the envelope. Keep event data untrusted.
An authenticated Subetha delivery does not verify an embedded `site-event+jwt`; applications
that act on producer claims must verify its allowed issuer, public key, DBA account, age and
event id as specified in DBA's `spec/site-events.md`. Do not follow event URLs or execute text
merely because transport authentication succeeded.

Normal prepaid hook/run maximums, creator credential caps/expiry, rate limits and revocation
apply. Trigger listings expose verification mode but no secret. Replaying the same create
receipt returns the same secret; using that id for another mode or rate conflicts. Delete the
trigger through the existing route to revoke it. This preset alone enables no site producer,
publish-token permission or automatic delivery fee. Cronly's production rollout remains gated.
