# Operator public facts

The public business facts that hashbin.org, cronly.org and later apps print on their
Terms and Privacy pages. Each site copies `operator.json` into its own repository and
pins the exact gist revision it copied, so editing this gist changes no site until that
site takes the new revision in a reviewed commit.

## Before publishing

Replace every placeholder in `operator.json`:

| Field | What to put |
|-------|-------------|
| `operator.legal_name` | The entity's legal name, exactly as registered. |
| `operator.postal_address` | A postal address you are willing to publish. |
| `operator.governing_jurisdiction` | The law that governs the terms. |
| `operator.dispute_venue` | The courts where disputes are heard. |
| `apps.<domain>.support_email` | A working support mailbox for that app. |
| `apps.<domain>.privacy_email` | Where privacy requests for that app go. |

- Placeholders are in `[brackets]`, and placeholder emails end in `.invalid`. None may
  remain when you publish; a site's launch check counts any that do as missing.
- Use `null` for a fact that is not decided yet. A site will not launch with a `null`
  in its own fields, and one app's missing emails do not block another app.
- The `operator` fields are shared: every app uses them, with no per-app overrides.
  Emails are per app; add a block under `apps` for each new app's domain.
- Publish only facts meant to be public: no credentials, account IDs, EINs, private
  addresses or financial records. Service rules, refunds, liability terms and
  effective dates stay in each app's own repository.
- Keep the field names and `schema_version` as they are; the sites reject any
  other fields.

## How a site takes an update

1. Note the gist's URL and the full 40-character revision of the version to adopt
   (the gist's Revisions tab, or `git log` in a clone of the gist).
2. In the site's repository, set the snapshot's `profile` to this `operator.json`
   and its `source` to that URL and revision.
3. Regenerate and check the legal pages, then commit the snapshot and pages together.

In cronly that is `docs/operator/profile.json`, then `npm run legal:generate` and
`npm run legal:check`.
