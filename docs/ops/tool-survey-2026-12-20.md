# Architecture & static-analysis tool survey (2026-12-20)

Survey for `^tool-survey` (`^arch-tools`): each candidate tool was run against the
current tree (`1038cbe`, right after closing `^arch`) and evaluated against the
2026-12-20 architecture review findings (`^max-run-price`, `^op-registry`,
`^metered-helper`, `^route-handlers`, `^do-ops`, `^layering`, `^dense-code`).

## Summary of selections

| Tool / check | Decision | Task | Why |
|---|---|---|---|
| `jscpd` + shrinking baseline | **Adopt** | `^tool-duplication` | 29 ms, 7 genuine clones (0.34%); catches copy-paste billing/form/handler drift with very low noise. |
| AST import-layer checker (`eslint` parser) | **Adopt** | `^tool-layers` | Enforces `AGENTS.md` layer table + acyclicity in <200 ms with zero new dependencies (`dependency-cruiser` works too, but adds ~100+ devDeps for one static graph). |
| ESLint hard limits + ratcheted density check | **Adopt** | `^tool-lint` | Hard `max-len` (300) and `no-restricted-syntax` in `.eslintrc.cjs`, plus a shrinking baseline for `max-len` (160), `max-statements-per-line` (1) and `complexity` (15). |
| `tsc --noEmit --checkJs` with JSDoc unions | **Adopt** | `^tool-types` | Only ~80 diagnostics in non-vendor `src/`; checks operation names (`^op-registry`) and DO RPC bindings/ops (`^do-ops`) at call sites. |
| Vitest + ESLint `Linter` architecture tests | **Adopt** | `^tool-arch-tests` | Zero extra toolchain; extends the pattern already used by `metered.test.js` and `rpc-client.test.js`. |
| `knip` | **Skip for CI** | — | High false-positive rate on static `<script type="module">` frontend files and test-only exports; does not catch `^arch` drift findings. Useful ad-hoc only. |
| `semgrep` | **Skip for CI** | — | Requires external Python/binary toolchain in CI; ESLint AST rules in Vitest cover all custom JS invariants faster and with zero extra install. |

## Measured results on `1038cbe`

### 1. `jscpd` (duplication)

Command: `npx jscpd --min-tokens 50 --min-lines 5 --ignore "**/vendor/**,**/docs-kit/**,**/*.test.js,**/node_modules/**" src frontend/js scripts`

- Runtime: 29 ms across 158 files (13,980 lines, 135,301 tokens).
- Result: **7 clones** (47 duplicated lines, 0.34%; 442 duplicated tokens, 0.33%):
  - `frontend/js/history.js` (filter submit boilerplate)
  - `scripts/docs/docs-site.mjs` (concept vs Markdown front-matter loading, 2 clones)
  - `src/api/config.js` vs `src/api/jobs.js` (handler wrapper)
  - `src/durable-objects/account-read-operations.js` (read metering wrapper)
  - `src/durable-objects/job-schedule.js` vs `src/durable-objects/site-event-outbox.js` (alarm scheduling)
  - `src/executor/ai.js` vs `src/executor/provider.js` (provider response handling)
- Coverage against `^arch`: directly flags repeated `price()`/`dry_run`/`charge()` boilerplate (`^metered-helper`), duplicated route/handler scaffolding (`^route-handlers`), and copy-pasted UI helpers.
- Plan: add `jscpd` devDependency + `scripts/check-duplication.mjs` with a shrinking baseline (`scripts/duplication-baseline.json`).

### 2. `dependency-cruiser` vs AST layer checker (import layers)

- `dependency-cruiser --no-config --do-not-follow node_modules --metrics src`: cruised 275 modules and 1,316 edges in ~1 s with 0 default violations.
- Coverage against `^arch`: enforces the declared production import layers in `AGENTS.md` (`^layering`) and detects circular dependencies.
- Trade-off: `dependency-cruiser` works well, but brings a heavy devDependency graph just to enforce an 8-layer table that already lives in `AGENTS.md`. Because `eslint` is already installed and used programmatically in `metered.test.js` and `rpc-client.test.js`, a dedicated `scripts/check-layers.mjs` (backed by ESLint's AST parser) checks static `import`, `export ... from`, dynamic `import()`, and cycles across all `src/` production files in <200 ms with zero added dependencies and full unit test coverage.

### 3. Stricter ESLint rules (density, complexity, repeated literals)

Measured across non-vendor, non-test JS files (`src`, `scripts`, `frontend/js`, `test-utils`):

| Rule | Threshold | Hits | Files |
|---|---|---:|---:|
| `max-len` (strict, `ignoreUrls: true`) | 300 | 0 | 0 |
| `max-len` (strict, `ignoreUrls: true`) | 240 | 74 | 51 |
| `max-len` (strict, `ignoreUrls: true`) | 200 | 175 | 74 |
| `max-len` (strict, `ignoreUrls: true`) | 160 | 382 | 90 |
| `max-len` (code-only, strings/templates ignored) | 120 | 169 | 67 |
| `max-statements-per-line` | 1 | 352 | 80 |
| `max-statements-per-line` | 2 | 129 | 56 |
| `complexity` | 15 | 46 | 40 |
| `complexity` | 20 | 25 | 23 |
| `complexity` | 25 | 16 | 15 |

- Top complexity hotspots: `job-do.js` `start` (38), `auth/dba.js` `authenticateDba` (35), `durable-objects/definitions.js` `mutate` (34), `api/prose.js` `prose` (29), `api/reporting.js` `reports` (27).
- Plan:
  - Enforce zero-violation rules directly in `.eslintrc.cjs`: `max-len: ['error', { code: 300, ignoreUrls: true }]` (prevents any return of `^dense-code` 300+ char packing) and `no-restricted-syntax` for inline operation-name surcharge arrays outside `operation-registry.js`.
  - Add `scripts/check-lint-ratchet.mjs` + `scripts/lint-baseline.json` to ratchet stricter per-file counts for `max-len` (160), `max-statements-per-line` (1), and `complexity` (15) downward over time without scattering `eslint-disable` comments.

### 4. `tsc --noEmit --checkJs` with JSDoc types

Command: `tsc --noEmit --allowJs --checkJs --strict false --noImplicitAny false` over `src/**/*.js` (excluding tests and `src/vendor/**`).

- Total diagnostics: 187 — of which 34 came from followed vendored `frontend/docs-kit/`, ~55 from followed `src/vendor/devicebasedauth/`, and ~80 from first-party `src/` code.
- Most first-party diagnostics were missing JSDoc `@param` optionality on `metered()` (~20 hits), `ApiError.headers`, and option objects in `openapi.js` / `job-credentials.js`.
- Coverage against `^arch`: catches invalid operation names passed to `price()`, `operationCost()`, `meterQuote()`, `metered()` (`^op-registry`), and invalid binding/operation names passed to `doRpc()` (`^do-ops`).
- Plan: add `typescript` devDependency, `tsconfig.json` (`checkJs: true`, `noEmit: true`, `strict: false`, ignoring vendored code), add JSDoc string-literal unions derived from `OPERATION_REGISTRY` and `RPC_OPERATION_NAMES`, fix the ~80 first-party JSDoc/shape annotations so `npm run check:types` passes at **0 errors**.

### 5. `knip` (dead code)

Command: `npx knip --no-exit-code`

- Flagged 33 "unused files" (false positives: all browser ES modules loaded by HTML `<script type="module">` in `frontend/js/`, `frontend/sdk/`, `frontend/vendor/`, `frontend/docs-kit/`), 1 "unused devDependency" (`todo`, invoked via `npx tasklines`), 2 unresolved Playwright URL imports, and 46 "unused exports" (mostly vendored `docs-kit` and constants/helpers imported only by tests).
- Coverage against `^arch`: does not detect drift, layer bypasses, density packing, or missing metering.
- Decision: skip as a CI gate; run ad-hoc during maintenance sweeps when pruning dead code.

### 6. `semgrep` vs repo Vitest architecture tests

- `semgrep` is not installed locally and requires an external Python/binary runtime in CI.
- Vitest + ESLint's programmatic `Linter` API already enforces `API_ROUTES` (`src/api/routes.test.js`), raw `charge()` isolation (`src/durable-objects/metered.test.js`), and `doRpc()` call-site validation (`src/rpc/rpc-client.test.js`).
- Decision: extend the repo's Vitest architecture suite (`src/architecture.test.js`) rather than adding `semgrep`, covering:
  - Production import layers and acyclicity (`^tool-layers`)
  - No writing/storing derived money fields (`max_run_price_microdollars`) in storage or job definitions (`^max-run-price`)
  - Single-home ownership of policy tables (`PRICES`, `COST_POLICY`, `MODEL_RATES`, `OPERATION_REGISTRY`) and no raw `charge()` or raw `rpc.js` imports.
