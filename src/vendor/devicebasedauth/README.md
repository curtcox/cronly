# Vendored `@devicebasedauth/verify`

These files are an unmodified copy of `packages/verify/src/*.js` (tests excluded) from the
devicebasedauth.org repository (`device-based-auth`), at commit
`4ad8c30` ("B11 J7: resolve @me/ event topics to the linked subetha handle at consent time"),
which adds the `events.consent` webhook type (spec/events.md). The `4cd85ec` refresh added shared
site events (`site-events.js`: `signSiteEvent`, `verifySiteEvent`; spec/site-events.md) and the files the package index now exports: org
requirements, linked subjects, provenance statements and the Web Bot Auth verifier. The previous
copy was `f49baad` (connector tokens, address lists, JWT helpers, Standard Webhooks). The `5a63cad`
refresh adds leaked-key notices (`leaked-keys.js`: `verifyLeakedKeys`; spec/leaked-keys.md) for
`POST /api/dba/leaked-keys`, with every other file as it was upstream at that commit.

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
| credential.js | `69c6739b1be59e8dc70056f50ad417af21a042a8f01556e247c0f7f815a6e7e5` |
| dns.js | `aa65f416683001401c60211b863dbe5713a61166f7f9632985f668c906be69f5` |
| events.js | `7d1026bd7495c6e0cacf96bbeb628a19403e52bfa9ecc8cfef016ddee9691002` |
| grants.js | `088c535cc57cb8c68ab22ddce5ec031909aa669f8ecf95e651fba369a8c479e2` |
| index.js | `436a25fa621c1522ef831bd9abd908f1be36cbbd6fafa505d7dccbb27d82991c` |
| ip.js | `4912227a9a7768f1481407dc57c5b4f65f933aac147cc831349385c448218d03` |
| issuer.js | `7c84e019a432a3e240434a13997a2f953ab4ccc17c0a846691c34c7cc953e59d` |
| jose.js | `ea684eaca177d01e65fb2e5810cfd467025cfc65406a09dfe239102a8ca17816` |
| jwt.js | `ee3cce2967b441a4435ae828a5eb31256a7e1a0c571fda6a687c779bc5950534` |
| leaked-keys.js | `308867208c43c9490482132c9687906a019d834fe41c87051a5f0ef8092528df` |
| model-limits.js | `7f55f0725d93e7a6a9680f858022c53071377a680adf3debf71979962d41f680` |
| net.js | `81e9c6f3348a57aa173316ac85a9bc11cb3c085e0420d15e4c60bbedeb6d201b` |
| org-requirements.js | `15a85a0e9845565e96d2c2eac59113d88485c2e64c186f1c7886734fe934101c` |
| provenance.js | `9848fb8e1d7c65bc13f9a5bf5244f7ccd23bed5aea7ea6ea0fb71188bf17517e` |
| replay-do.js | `5c9d5b9ea7d467e4653bc1ca97736e682233655023e1d0c1f325e936d36ce43c` |
| rtt.js | `423915025857f5293bb9b2824d3619fe9d57ff51466e408046e4b32b698562d4` |
| site-events.js | `2480d22a3090a9ffdd53db5a3a7b1685c3378801724c2969d6fe49b17c409adb` |
| site.js | `591e5fd8b25ab0b8ba7bc51c3e4fc4c818b063e244489b702357efbdec19543c` |
| standard-webhooks.js | `2c437432d8c55771640153767ba7f2da3e08d4bef724159fd01b108e54081e61` |
| status-list.js | `85da1479c03641bd4b0159304115057da425f88ae1cac267b5b172d848da34cc` |
| subjects.js | `4853ed501741c458da428b93a6268f00af5760dda073178d5e9d9e430e06190d` |
| verifier.js | `707f4dce635c303b354f2fc662c30c32430aef0810824f757dec88027345772c` |
| web-bot-auth.js | `8c0f8b98aca0ee19179b1d7a0912e38a228da4753d59fc6bff845a65a51eb384` |

To refresh (from a checkout of both repositories side by side):

```sh
for f in ../device-based-auth/packages/verify/src/*.js; do
  case "$f" in *.test.js) ;; *) cp "$f" src/vendor/devicebasedauth/ ;; esac
done
(cd src/vendor/devicebasedauth && sha256sum *.js)
git -C ../device-based-auth rev-parse HEAD
```
