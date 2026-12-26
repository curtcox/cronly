# Definitions stored on hashbin (`^hashbin-storage`)

Written to be picked up cold. Nothing is built yet. Status lives in [`TASKS.md`](../TASKS.md).

## Decided (owner, 2026-12-25, asked in session)

- **All definitions** (actions, jobs, variables and secrets) are stored on hashbin.org. Receipts
  and audit rows stay in cronly.
- **cronly pays hashbin and rebills the user** in its own price. No hashbin or devicebasedauth.org
  account is needed.
- **hashbin's upload price changed first.** Its 1¢ minimum is gone (hashbin task `^upload-price`).

## What hashbin charges

cronly uploads with `include_downloads=false`, which hashbin sells since 2026-12-25 (its task
`^bare-upload`, asked for by the owner for this): 76 µ$ an upload plus 28,500 µ$ a GB-month, with no
minimum. An ordinary upload costs 465 µ$, mostly for 100 included downloads cronly would barely use.

cronly's price must be at least 1.5 × cost ÷ 0.92, so this decides what a saved change costs. These
amounts are for one upload kept ten years. cronly's part is added once per saved change, however many
definitions the change touches, on top of today's 71 µ$ for each.

| Definitions in the account | hashbin charges | cronly adds |
|---:|---:|---:|
| 5 KB | 94 µ$ | 154 µ$ |
| 50 KB | 247 µ$ | 403 µ$ |
| 1 MB (the most allowed) | 3,496 µ$ | 5,700 µ$ |

**Reading a file back is not free.** Such a file has almost no downloads of its own, so cronly pays
as the requester: 3 µ$ a download, but at least 129 µ$ for each lease (hashbin `/v1/prices`,
`funded_lease_minimum`), so a single read back can cost 129 µ$, or 211 µ$ at cronly's floor. It
happens when an account comes back after its working copy was dropped (step 4 below). Decide in step 1
of the work who pays: the run or change that needs the file, or the price of every change. An
ordinary upload is cheaper only when one version is read back four times or more.

## Proposed design

1. **One encrypted file per account version.** Every change writes the whole set as one file, so a
   batch is one upload and validation still sees the whole graph. The account object keeps a small
   row: the content id, size, hash and the file's key.
2. **A new random key for every file.** Anyone who learns a content id can download the file, so
   it is encrypted, and only cronly holds the key, wrapped by the master key. Replacing a version or
   closing the account deletes its key, which makes the old file unreadable. Secret values stay
   encrypted inside the file as they are today, and are never decrypted outside the executor.
3. **Retention is bought for ten years with each version.** That makes the change itself prepay the
   rent (§4.1.4), with no renewals for an unfunded account to miss.
4. **A working copy stays in the account object while the account is active,** so runs and reads
   neither download anything nor stop when hashbin is down. It is dropped after 7 days without a
   run or a change, and loaded again when next needed. The price of a change covers those days.
5. **Saving is hold, upload, commit.** The change is validated and its full price held in one
   transaction, the file is uploaded with `max_cost`, then the new row, receipt and audit commit
   together. A failed upload releases the hold and changes nothing. A retry first asks hashbin
   whether the content id exists, so a lost reply is not paid for twice. A second change that
   started from an older version is refused with `config_conflict`.
6. **hashbin sits behind one adapter** (`src/services/providers/hashbin.js`), configured by
   `HASHBIN_ORIGIN` and `HASHBIN_API_KEY`. Without them an instance keeps definitions in the account
   object, as now. Local mode and tests use a fake.

What this must not break: job schedules live in each job's own object and do not need the file;
secret rotation, imports, proposals, pauses and leaked-credential handling all write definitions
and must go through the same path; export must include them.

## Steps

1. Put hashbin's rate in `src/utils/cost-policy.js` and the per-change part in
   the operation registry, with quotes and the price-floor test.
2. Adapter, file format, encryption and fake, with tests for a wrong hash, a lost reply and an outage.
3. Move every definition write to hold, upload, commit; then reads and runs to the working copy.
4. Move existing accounts over at cronly's cost, verify each file reads back, then delete old rows.
5. Update pricing docs, self-hosting, the privacy page and the reserve model (cronly now prepays
   hashbin).

## Owner steps

- A hashbin account for cronly with a balance, and an API key limited to `content:write` and
  `downloads:spend`, with a download budget (account and key) and a monthly spending limit, stored as
  the deploy secret `HASHBIN_API_KEY` (`^hashbin-account`).
- Approve naming hashbin.org in the privacy page (`^hashbin-privacy`).

Done means: every definition is stored on hashbin.org and read back after its working copy is dropped, in
production, and each change is charged at a price that passes the floor test.
