# Shared site event signing

cronly implements the bounded `site-event+jwt` envelope from devicebasedauth.org's
[site-event specification](https://github.com/curtcox/device-based-auth/blob/main/spec/site-events.md)
(DBA B11 J7). `GET /.well-known/jwks.json` publishes public signing keys with a 60-second cache
lifetime, and `/.well-known/dba-site.json` names it as `events_jwks_url`. An unconfigured
deployment returns `{"keys":[]}`. No event producer or background delivery is enabled by this
foundation; ordinary runs incur no additional event fee.

The signer (`src/services/site-events.js`, `signCronlyEvent`) signs only cronly's own types —
`balance.low`, `balance.deposited`, `account.frozen`, `account.link_removed`, `run.finished`,
`run.failed` — with the issuer fixed to `APP_ORIGIN` and a fresh `iat`. Callers cannot set the
issuer, time or extra claims.

## Key configuration and rotation

The optional Worker secret `SITE_EVENT_KEYS` is a JSON array of at most four entries:
`{ "kid": "cronly-events-1", "jwk": <P-256 private JWK> }`. Generate independent keys in
operator-controlled secret tooling. Never reuse DBA's issuer key, `TOKEN_SIGNING_KEY`, a job's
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

## Remaining delivery work

Before enabling any producer: DBA's explicit account/site/type/topic consent, short-lived
Subetha publish tokens from `POST /api/v1/joined/event-token`, a bounded prepaid outbox and retry
policy, and replay-safe receivers. Prices and worst-case costs must include signing, storage,
token acquisition and delivery attempts. Normal Subetha publishing fees and caps still apply.
