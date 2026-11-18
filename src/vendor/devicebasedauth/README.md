# Vendored `@devicebasedauth/verify`

These files are an unmodified copy of `packages/verify/src/*.js` (tests excluded) from the
devicebasedauth.org repository (`device-based-auth`), at commit
`a6c0d77d6305cdd93d247b2f4bf3cd2e86a85df0` ("S1/S2: verify fixes from the cronly integration").

**Do not edit these files here.** devicebasedauth.org requires one evaluator implementation that
passes every vector in its `spec/vectors/`; a local fix would fork it. Fix the upstream package,
then re-copy all files and update the commit and hashes below in the same commit.

cronly uses `site.js` (`createSiteAuth`, `createOidcClient`) from `src/auth/dba.js`, and
`issuer.js` only in tests (to act as a fake issuer). The code is zero-dependency and uses only
WebCrypto, `CompressionStream`/`DecompressionStream` and `fetch`.

| File | SHA-256 |
|------|---------|
| credential.js | `413edcc0c7403d3e83593555ccd971c946dba3eeb67f17a73a55d4b832eec5cd` |
| grants.js | `be2b50bbc905e54a2829c86c7c2a09db616ebc6d0de1b585ed03b053cef5654b` |
| index.js | `1f6085a895afe38b27e6e858759a3b5f97c093399df17b5aea560a4ba3316ab7` |
| issuer.js | `65072ae1ffd393577327489a08d4a3453e3f7cd3893f133315c64cb8647140f2` |
| jose.js | `1955ec8a5d20636a0c63b5060593ab993a265bbf968725c0fb20f39063af0ed2` |
| site.js | `591e5fd8b25ab0b8ba7bc51c3e4fc4c818b063e244489b702357efbdec19543c` |
| status-list.js | `c8a1c550dd137fce9379d91a421542eb9ddf44ba81937e37f3a09f3fcaa41b7f` |
| verifier.js | `b97b147fe1a1e108a67a673f77f6d201000e6a0495c9ecc5b8d6c148b13c7cc5` |

To refresh (from a checkout of both repositories side by side):

```sh
for f in ../device-based-auth/packages/verify/src/*.js; do
  case "$f" in *.test.js) ;; *) cp "$f" src/vendor/devicebasedauth/ ;; esac
done
(cd src/vendor/devicebasedauth && sha256sum *.js)
git -C ../device-based-auth rev-parse HEAD
```
