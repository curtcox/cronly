# Cronly protocol specification

- [`protocol.md`](protocol.md): actions and definitions, triggers, quotes and dry runs, and
  prepaid holds (version 1).
- [`vectors/`](vectors/): implementation-neutral conformance suites in format `cronly-http-v1`,
  one file per area (`actions.json`, `triggers.json`, `quotes.json`, `holds.json`).
- [`run-vectors.mjs`](run-vectors.mjs): a runner that knows nothing about cronly's code. Supply
  an adapter for your server (`origin`, `headers(identity)`, optional `fetch`).

Run the conformance vectors against cronly's in-process Worker and Durable Objects (included in
`npm test`):

```bash
npx vitest run spec/run-vectors.test.js
```

Run them against a live local or self-hosted server:

```bash
npm run dev:local
npm run test:conformance
```

`scripts/check-conformance.mjs` accepts `CRONLY_ORIGIN` (default `http://localhost:8787`). A
behavior change that breaks a vector must update the spec, the vectors, and the implementation
together.
