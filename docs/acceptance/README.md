# Acceptance records

Dated evidence that tasks were built and verified: what was tested, against what, and what
was deliberately not claimed. [`TASKS.md`](../../TASKS.md) stays the source of truth for
status; these files hold the detail behind it.

| File | Covers |
|------|--------|
| [2026-11-15](2026-11-15.md) | First full acceptance record |
| [2026-11-16, part 1](2026-11-16-part-1.md) | S1, S4 billing and run-cost work, L4–L10 recovery and redaction, up to atomic completion publication |
| [2026-11-16, part 2](2026-11-16-part-2.md) | S4 completion cost audit onward: run history, action changes, account wakeups, retries, config and credential recovery, Cloudflare runtime |
| [2026-11-17](2026-11-17.md) | Production setup: Clerk, Google OAuth, support email, Cloudflare tokens, Stripe, deployment and proposal review |
| [2026-11-18](2026-11-18.md) | S5 devicebasedauth.org integration (device-bound keys, account linking) |
| [2026-11-22](2026-11-22.md) | S5 devicebasedauth.org: hashbin parity, device sessions, online decisions |
| [2026-11-23](2026-11-23.md) | S5 resource-scoped grants, network rules, Stage B device sign-in and production deploy; S4 run price 85 → 79 µ$; L14 clerk-js v6 |
| [2026-11-28](2026-11-28.md) | L3/L8 itemized review and ledger-confirmed Checkout returns; L12/L14 deployment namespace coverage |
| [2026-11-29](2026-11-29.md) | D7/L13 effective policies; L8/L14 production Clerk sign-in and Checkout launch |
| [2026-12-06](2026-12-06.md) | L14 latest main deployed; automatic production deployments enabled |
| [2026-12-20](2026-12-20.md) | Exact-version browser SDK, derived job prices and the operation registry |
| [2026-12-24](2026-12-24.md) | B5 P2PMFA joined check at current commits, and the one-shot definition hash fix |
| [2026-12-25](2026-12-25.md) | S2 CPU time reported for sandboxed JavaScript, the 2,000 ms over its limit, and charging the measured time; audit of the remaining principle sections; cheaper JavaScript subrequests |

**Adding a record:** append a `## <IDs> <what> — <date>` section to that day's file (create
`YYYY-MM-DD.md` and add it to the table if it is new). Link evidence under `docs/ops/evidence/`
with paths relative to this folder. Files share the 48 KiB prose limit; when a day's file
would pass it, start `YYYY-MM-DD-part-N.md`.
