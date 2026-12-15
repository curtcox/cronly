---
title: Variables and secrets
summary: Variables and secrets are named values actions read through templates; secret values are write-only, encrypted at rest and never exported.
links:
  see_also: [cronly:concept/action]
---
Actions read `{{var.<name>}}` and `{{secret.<name>}}`. Variables are ordinary configuration and
export with `GET /api/config`. Secret values are set through the write-only secret endpoint (scope
`secrets:write`), encrypted at rest, decrypted only in the executor, redacted from logs and never
exported; only their metadata appears in the configuration export. Total account definitions are
bounded to 1 MB.
