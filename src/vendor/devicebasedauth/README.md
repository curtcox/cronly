# Vendored `@devicebasedauth/verify`

These files are an unmodified copy of `packages/verify/src/*.js` (tests excluded) from the
devicebasedauth.org repository (`device-based-auth`), at commit
`4ad8c30` ("B11 J7: resolve @me/ event topics to the linked subetha handle at consent time"),
which adds the `events.consent` webhook type (spec/events.md). The `4cd85ec` refresh added shared
site events (`site-events.js`: `signSiteEvent`, `verifySiteEvent`; spec/site-events.md) and the files the package index now exports: org
requirements, linked subjects, provenance statements and the Web Bot Auth verifier. The previous
copy was `f49baad` (connector tokens, address lists, JWT helpers, Standard Webhooks).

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
| credential.js | `166aa5793a87f02632202c977a905572b901baa50877212902ab740cbec2ad4b` |
| dns.js | `aa65f416683001401c60211b863dbe5713a61166f7f9632985f668c906be69f5` |
| events.js | `7d1026bd7495c6e0cacf96bbeb628a19403e52bfa9ecc8cfef016ddee9691002` |
| grants.js | `3f808a39fc26b9796e8c58e7d731aff4ebdb148151a7e2b5953cccdd011dbc2d` |
| index.js | `9e001079eab89dad60b00614ed6c7e43acd65af7fa94dccc2ed5a2ae112168cd` |
| ip.js | `4912227a9a7768f1481407dc57c5b4f65f933aac147cc831349385c448218d03` |
| issuer.js | `7c84e019a432a3e240434a13997a2f953ab4ccc17c0a846691c34c7cc953e59d` |
| jose.js | `ea684eaca177d01e65fb2e5810cfd467025cfc65406a09dfe239102a8ca17816` |
| jwt.js | `ee3cce2967b441a4435ae828a5eb31256a7e1a0c571fda6a687c779bc5950534` |
| net.js | `81e9c6f3348a57aa173316ac85a9bc11cb3c085e0420d15e4c60bbedeb6d201b` |
| org-requirements.js | `d3a8927c7a7c3a8fe739240630cb4a4145c444093f8cc07bfdcf99d487558b44` |
| provenance.js | `e4352fe2c90f864aef9cfcc935a3bfb8bc8c97d3c92cf4fff2ea1673e6398476` |
| replay-do.js | `5c9d5b9ea7d467e4653bc1ca97736e682233655023e1d0c1f325e936d36ce43c` |
| rtt.js | `423915025857f5293bb9b2824d3619fe9d57ff51466e408046e4b32b698562d4` |
| site-events.js | `b991cb18326292658114d4cc0f9b356617c6ac8855c8b27257274eded892a64d` |
| site.js | `591e5fd8b25ab0b8ba7bc51c3e4fc4c818b063e244489b702357efbdec19543c` |
| standard-webhooks.js | `2c437432d8c55771640153767ba7f2da3e08d4bef724159fd01b108e54081e61` |
| status-list.js | `85da1479c03641bd4b0159304115057da425f88ae1cac267b5b172d848da34cc` |
| subjects.js | `4853ed501741c458da428b93a6268f00af5760dda073178d5e9d9e430e06190d` |
| verifier.js | `4d15c27dc52f655c812494fb4f23d2bb980c05745898ebd19df99a338bc8f195` |
| web-bot-auth.js | `8c0f8b98aca0ee19179b1d7a0912e38a228da4753d59fc6bff845a65a51eb384` |

To refresh (from a checkout of both repositories side by side):

```sh
for f in ../device-based-auth/packages/verify/src/*.js; do
  case "$f" in *.test.js) ;; *) cp "$f" src/vendor/devicebasedauth/ ;; esac
done
(cd src/vendor/devicebasedauth && sha256sum *.js)
git -C ../device-based-auth rev-parse HEAD
```
