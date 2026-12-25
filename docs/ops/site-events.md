# Shared site event signing

cronly implements the bounded `site-event+jwt` envelope from devicebasedauth.org's
[site-event specification](https://github.com/curtcox/device-based-auth/blob/main/spec/site-events.md)
(DBA B11 J7). `GET /.well-known/jwks.json` publishes public signing keys with a 60-second cache
lifetime, and `/.well-known/dba-site.json` names it as `events_jwks_url`. An unconfigured
deployment returns `{"keys":[]}`. Events are sent, and charged for, only with both secrets below
and the owner's consent at DBA; other runs incur no event fee.

The signer (`src/services/site-events.js`, `signCronlyEvent`) signs only cronly's own types —
`balance.low`, `account.frozen`, `account.link_removed`, `run.finished`,
`run.failed` — with the issuer fixed to `APP_ORIGIN` and a fresh `iat`. Callers cannot set the
issuer, time or extra claims.

## Key configuration and rotation

The optional Worker secret `SITE_EVENT_KEYS` is a JSON array of at most four entries:
`{ "kid": "cronly-events-1", "jwk": <P-256 private JWK> }`. Generate independent keys in
operator-controlled secret tooling, for example straight into the GitHub secret, so the private
key never reaches disk or a terminal:

```bash
node scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/cronly
```

That makes a new keyring with one key. GitHub secrets can't be read back, so a rotation that keeps
the old key as retired needs a copy saved elsewhere; running the command again instead replaces
the key, and events signed with the old one stop verifying. Never reuse DBA's issuer key, `TOKEN_SIGNING_KEY`, a job's
broker key, or another site's key. Never put the private JWK in this repository or log it.
`scripts/push-worker-secrets.mjs` uploads the GitHub secret of the same name when present and
`scripts/check-deployment-secrets.mjs` refuses a malformed one. Omitting the GitHub secret leaves
an already-installed Worker secret unchanged.

The first entry with neither `retired:true` nor `withdrawn:true` signs new events. Published JWKS
includes only kty/crv/x/y, kid, alg and use. A retired entry stays in JWKS so existing signatures
verify; its private `d` may be removed. A withdrawn entry is excluded from JWKS and cannot sign.
Duplicate ids, malformed fields and oversized configurations fail closed with a generic 503.

For a routine rotation, append a newly generated active key and mark the old entry retired.
Keep the retired public entry through the bounded delivery and verifier cache horizon. A
compromised key must be marked withdrawn promptly. To turn signing off, install an empty array or
retire every key. Public-key readiness alone never grants permission to publish to a user's topic.

## Producing run events

With both `SITE_EVENT_KEYS` and `DBA_EVENTS_KEY` (a devicebasedauth.org API key of the cronly.org
audience owner with scope `events:issue`), cronly produces `run.finished` and `run.failed`:

1. devicebasedauth.org sends a signed `events.consent` webhook to `/api/dba/events` when the owner
   turns site events on, changes or stops them. cronly stores the newest version for the cronly
   account linked to that DBA account (`site-events` row); other accounts are ignored.
2. A run's settlement (or the expiry of one that never answered), in the same transaction, charges `site_event` (53 µ$, the lowest integer
   passing the cost floor) and stages one message when the owner consented to that outcome, the
   balance covers it and fewer than 50 are pending. A replayed settlement stages nothing. Event
   data is `{ job, run_id, outcome, charged_microdollars }`: `run_id` is the id `GET /api/runs/<id>`
   takes and `{{run.id}}` gives an action (left out above 512 characters), and `outcome` is
   `success` (`run.finished`), or `failure` or `expired` (`run.failed`). The stable `jti` derives
   from the run id. The event for a run that expired on the account's own alarm is staged just after
   its settlement, best effort.
3. The account alarm moves it to `cronly-runs`; the consumer asks devicebasedauth.org for a
   5-minute publish token (DBA charges cronly 10 µ$), signs the event at that moment and posts the
   compact JWS to the token's subetha topic (paid from the owner's subetha balance there).
   One retry a minute later; a 4xx from subetha is final. A DBA refusal (`events_paused`,
   `source_not_allowed`) clears the stored types until DBA's next consent notice.

A run refused before it starts (an empty allowance, a budget, a revoked credential) is not a run:
it sends no event, and with no money left there would be nothing to pay for one. `balance.low` comes
before an empty allowance, and a paused job shows its reason as `runtime.paused` in `GET /api/jobs`.

Tokens and events are never logged or stored.

## Producing account events

The same keys and consent also produce two account events, each charged `account_event`
(71 µ$, the lowest integer passing the cost floor with the receipt below) and staged in the
transaction that caused it, idempotent on its stable `jti`:

| Type | When | Data |
|------|------|------|
| `balance.low` | A run's settlement leaves spendable credit (balance less holds) below $1; sent once, re-armed when cronly next sees $1 or more (a tally lease renewal or refresh; money is added in tally, so there is no deposit event) | `balance_microdollars`, `threshold_microdollars` |
| `account.link_removed` | Unlinking, or linking a different DBA account; sent to the account being left | `{}` |

cronly has no account freeze, so it never sends `account.frozen`, and deposits happen in tally, so it no longer sends `balance.deposited`; consent for either is dropped.
After an account event is published, the consumer also posts it to devicebasedauth.org's
`POST /api/v1/joined/event-receipt` (DBA charges cronly 10 µ$), so the joined view refreshes its
cached cronly summary. Receipts are best effort and never retried: the cache expires in a minute.

## Remaining delivery work

Receivers must still verify the issuer/JWKS, account, age and replay id.
