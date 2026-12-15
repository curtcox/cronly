---
title: Prose
summary: Prose turns plain language into cron, answers questions about the account, and proposes changes that are applied only by a separate, billed request.
links:
  uses: [cronly:price/proseBase]
  see_also: [cronly:concept/schedule, cronly:concept/api-key]
---
`/api/prose/to-cron`, `/api/prose/ask` and `/api/prose/change` take `{"text":"…","timezone":"UTC"}`.
Quote the maximum first. Questions use read-only tools scoped to the account. A change returns a
proposal: concrete operations, before and after diffs, an explanation, an expiry and an
application quote. Applying it is a separate `POST /api/changes/{id}/apply`; any configuration
change in between makes it stale. Model text never authorizes anything by itself. The model runs
through devicebasedauth.org's broker and is paid by the user's provider link or DBA balance.
