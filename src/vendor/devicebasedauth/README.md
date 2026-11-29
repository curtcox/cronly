# Vendored `@devicebasedauth/verify`

These files are an unmodified copy of `packages/verify/src/*.js` (tests excluded) from the
devicebasedauth.org repository (`device-based-auth`), at commit
`f49baadeba68c20337ccb3ebf6fcf4cffd5d7991` ("B17 VX6: connector records — one per AI client, grants
per site, at+jwt tokens sites verify offline"). This refresh adds connector tokens
(`acceptConnectorTokens`, `signConnectorToken`; spec/credential.md §6d) and brings along the files
the package index now exports: named address lists (`address-lists.js`), JWT helpers (`jwt.js`)
and the Standard Webhooks verifier (`standard-webhooks.js`). The previous copy was `829d033`
(credential `ver` 2, the `net` grant constraint, timed DPoP nonces and the DNS address source).

**Do not edit these files here.** devicebasedauth.org requires one evaluator implementation that
passes every vector in its `spec/vectors/`; a local fix would fork it. Fix the upstream package,
then re-copy all files and update the commit and hashes below in the same commit.

cronly uses `verifier.js` (`createVerifier`), `site.js` (`createOidcClient`) and `replay-do.js`
(`ReplayCacheDO`, `durableReplayCache`) from `src/auth/dba.js`, `dns.js`
(`createDohResolver`, `grantDnsNames`), and `issuer.js` and `events.js` only
in tests (to act as a fake issuer). The code is zero-dependency and uses only
WebCrypto, `CompressionStream`/`DecompressionStream` and `fetch`.

| File | SHA-256 |
|------|---------|
| address-lists.js | `a5fdd7b8d6bd2b5b19a9ff6bc4505370e5ce119ab91847c42c1081bce240ded6` |
| credential.js | `72a76df08f20357d7954f86035926a7e2c55581ab534700898c645cd591de9b2` |
| dns.js | `aa65f416683001401c60211b863dbe5713a61166f7f9632985f668c906be69f5` |
| events.js | `1bfa7c11f9069ee0b6ffb20f0eaedc987380324c6f1a3c81a70adb0645ab5284` |
| grants.js | `bd986ce9747f66cdd3142594269e1953f066c5aad412dc83e4914198a7b412e8` |
| index.js | `a250a7eda9615965bfef75cd514b2a50d8006c13de19f5a3291a4ab53aa57238` |
| ip.js | `4912227a9a7768f1481407dc57c5b4f65f933aac147cc831349385c448218d03` |
| issuer.js | `78180287fd923ae0ce1d20244b8471b2c2cb227263aa5975180cbdb82132672e` |
| jose.js | `ea684eaca177d01e65fb2e5810cfd467025cfc65406a09dfe239102a8ca17816` |
| jwt.js | `d378536dddc730b4c89bf58d92f1780f431b0b5b6fd98b71de216535c5a04ffa` |
| net.js | `81e9c6f3348a57aa173316ac85a9bc11cb3c085e0420d15e4c60bbedeb6d201b` |
| replay-do.js | `5c9d5b9ea7d467e4653bc1ca97736e682233655023e1d0c1f325e936d36ce43c` |
| rtt.js | `423915025857f5293bb9b2824d3619fe9d57ff51466e408046e4b32b698562d4` |
| site.js | `591e5fd8b25ab0b8ba7bc51c3e4fc4c818b063e244489b702357efbdec19543c` |
| standard-webhooks.js | `2c437432d8c55771640153767ba7f2da3e08d4bef724159fd01b108e54081e61` |
| status-list.js | `85da1479c03641bd4b0159304115057da425f88ae1cac267b5b172d848da34cc` |
| verifier.js | `9fc700f4544b91c559d952c8099dbfcac77a9ab95075b49d2ae9d8e9ad0823e4` |

To refresh (from a checkout of both repositories side by side):

```sh
for f in ../device-based-auth/packages/verify/src/*.js; do
  case "$f" in *.test.js) ;; *) cp "$f" src/vendor/devicebasedauth/ ;; esac
done
(cd src/vendor/devicebasedauth && sha256sum *.js)
git -C ../device-based-auth rev-parse HEAD
```
