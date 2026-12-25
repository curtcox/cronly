# Vendored `@devicebasedauth/verify`

These files are an unmodified copy of `packages/verify/src/*.js` (tests excluded) from the
devicebasedauth.org repository (`device-based-auth`), at commit
`17982ee1` (2026-12-24, package version 0.3.1).

Earlier copies: `f49baad` (connector tokens, address lists, JWT helpers, Standard Webhooks),
`4cd85ec` (shared site events), `4ad8c30` (the `events.consent` webhook type) and `5a63cad`
(leaked-key notices). What changed for cronly at `17982ee1`: polygon areas are evaluated;
`CF-Connecting-IP` counts only on requests that carry `request.cf`; and the audience record's
`grantable_by`, when set, refuses other accounts' credentials with 403 `grantor_not_accepted`.
cronly calls `authenticateRequest` and `decide` itself and passes only DNS answers, so named
lists, roles and relay routes are never fetched and a grant that needs one refuses.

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
| address-lists.js | `41dfbfcc7df2819809a8a81f2bc8b4cc0104a593cb67cfa0767063a24cd48d8d` |
| client-cert.js | `69cee6d6935b959012c39f6dbdd2eb244bb07603fee49745c834506745d59683` |
| confirm-proposal.js | `57946f931fa431e7971e58ce50d78daf19a0960e81f4df40e583a69949064f8a` |
| credential.js | `3226d807745373ef45ea7586094a3058992a0c57607020e33cce13912f714c3e` |
| dbsc.js | `9673189c29e10eb63c46adac12c8519e9b313e6b3f1f6924dab4a9f9e0fb84df` |
| device-jws.js | `f83326fd73ec00cd4f65bc41f830854f6f8ce6704614e59289b97690efc9b702` |
| device-key.js | `2ebba558013ffdde5536deee3dc33d5cf3a5ec31a4d70f98599ddb88beb49cb3` |
| device-sessions.js | `6f2612282033279fa76dbf94ff2d181a7ffc9b9f0b2d2b27f4c0de003a14d97e` |
| dns.js | `06b0f97630c1b51cd1f64597d7a42c398fc0510b28a35ca4689650430208b119` |
| events.js | `83fbd778eedc6e55febe5ccfae3c4479f1834375fad7d78527893004c100598b` |
| grant-evaluation.js | `f605854015ca17f5e99e212099baa91c151c39116953d55384da6510d44ee9b4` |
| grant-validation.js | `93d9564e180d9410576e61ba9bd624108e4bb0f0d7bb1ed724c15f63256bd38a` |
| grantors.js | `590e95ec12a1293b722acd31bb99844eac2d55b835d92fa683c44deb95ed500b` |
| grants.js | `3ab8935ee4fb915cb5436771f3fb310689994d2287832a81acb2e0da7af78d05` |
| index.js | `5d81636300831afe67645affa4a1a83551b4280fbd4ae5c13d6ac3294d06e97d` |
| ip.js | `4912227a9a7768f1481407dc57c5b4f65f933aac147cc831349385c448218d03` |
| issued.js | `49c246544ce693d8e0340119e68c5b2b1dce4880d0673bcb85e73e4d918dba02` |
| issuer.js | `7c84e019a432a3e240434a13997a2f953ab4ccc17c0a846691c34c7cc953e59d` |
| jose.js | `ea684eaca177d01e65fb2e5810cfd467025cfc65406a09dfe239102a8ca17816` |
| jwt.js | `9b7761a7b082df637a2efd59209f8a744ebc03707d94742b426dd9f03ecaa726` |
| leaked-keys.js | `844abadaf3ae2a4cca0d75ded8e0701a2d013d4bb88d792fc3c91e30c6a13b4c` |
| local.js | `64aa917ebb52c2e7ed31d22916067dbda465545867b6299e27059843369a2fc9` |
| message.js | `0ac95bacbbc856dad3c7053158bfa07c81a1423b28760af660fc5392541f295a` |
| model-limits.js | `cad6c490c4ba4b4e8114b53c5ecf0e189a576aef4320fc47e93183481bc62027` |
| named-lists.js | `f86029cd622b34dcb2958cfa18d6c7c5a62022235ab1d730120a98c614c6ac0a` |
| net.js | `9016f19d8652fb51080e8dc3e49bcce135bcb4126b69ae78e564fbe2c6402cbc` |
| org-requirements.js | `27b8c2bea817ebaa8f4af3deb33673589450d4c660a87127ea65840ff9aa75da` |
| peer.js | `46aeb021797a829cd321b5f243101de00c43f24f9a173e3721efd2054ebacec8` |
| places.js | `3c7e1e897dd007bff4824d61cc121fe1b7750768e1d6fc9cf9c2afb2bbe2e449` |
| provenance.js | `f8868f8e06214cdd3d575f40a6bcf41ecd6399308376bbcc8b5a0fad2ac49149` |
| qr.js | `a6dd90237652955ca05f53464f9c41ccf9e21632b2654d95d3a81c26d457e9b7` |
| relay-hop.js | `19fd282781e9f5ae3f747b1c7f527bb85051f38affda1ec5ccccc6b8a0861c88` |
| reliability.js | `d0e9e865c1911911c4734650b672b11d352df1a4bf4dd6328fa3dbf3b6dcf4bb` |
| replay-do.js | `0db2901072a2554e45689de2941949efa232442db554105fd8710ea41070caa8` |
| response-route.js | `fd12749c6a8148b9211d7698a464419082f3ed8c204e0e6aab9583928263d2fd` |
| roles.js | `bca552f5a59971d3ffcbf0d7ca54ce00b573e7c60b0f4960e6f1665e6fb2a9c0` |
| route.js | `e54c97db37e952cfc096808fa9009d4293ee9650ce3a61cbbf3c59e1a68d8d39` |
| rtt.js | `95ae22fbc743e18bb40255603375ce071e7793b0b7a3f3fe517f03a78e15fbd0` |
| sealed.js | `35b063991d8f2a8c1727523999db003bfc6c81a6519e77bf6bc6c770641d1a0e` |
| server-net.js | `eaa1c2d0a6f076ccc730153e272389493afe8d346697f518f3bad499a193f048` |
| shapes.js | `ccd9b369bfa532524b16f5cb7eea9d9534932f5e19274da5eb57d643eed7589b` |
| signed-notice.js | `b65b1ed6aaee97020567eceacdce5d20f38f556bf25b12ffc492371d2368ef66` |
| site-events.js | `2cc971726a3e88aa498658ec60acf8d7e074c061c7fca5e82ccf7abb5973f8a0` |
| site.js | `b8b3429361b7747185f4f778ec3b91d3c980745e5597d69783b3d1ad51a2e4e7` |
| standard-webhooks.js | `cf5de34cc37e1b5ab1d3a09f7da32f39fd04a3693a6225cf3ea108df1c80313f` |
| statement.js | `19e88a4046300f84e4c04f714b43b4ac4352c062437f66152456efd1e0790673` |
| status-list.js | `85da1479c03641bd4b0159304115057da425f88ae1cac267b5b172d848da34cc` |
| subjects.js | `3011712543920c9b71e443c08b1722cd476ca8c0016b80ed9cc9aa0ff7721457` |
| verifier-issuer.js | `6246a8ed8442d17eec1cc9715c1a86d7f3cf037a58ef08a2a4a9bed70170ef42` |
| verifier-lookups.js | `4bdd2e2ba8b72e866bb8b733ac589ca6f5f94ca08e43f4e554e80ae53f10566b` |
| verifier-request.js | `6642f0f9c7c5ae436efc3d9000d0009f43479e2d7196789ec127fcae8d94c355` |
| verifier.js | `0110098337cd432d79dce7b3a52ec2ce6444bf5879709b5d497068dcada9520f` |
| vocabulary.js | `36065996b16919b9b45678d05243e01c7f7e44476e8608fe7c2f501bd1f92db3` |
| web-bot-auth.js | `bafcf5944436cad96ee9b0297efb9ddd4e855e85998be56e27a70f269304d004` |
| windows.js | `3340a9b1e32d5829925c7d0da3e388e535736cd20945b56a33f6b0da631be1b5` |

To refresh (from a checkout of both repositories side by side):

```sh
for f in ../device-based-auth/packages/verify/src/*.js; do
  case "$f" in *.test.js) ;; *) cp "$f" src/vendor/devicebasedauth/ ;; esac
done
(cd src/vendor/devicebasedauth && sha256sum *.js)
git -C ../device-based-auth rev-parse HEAD
```
