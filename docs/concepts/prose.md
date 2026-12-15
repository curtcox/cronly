---
title: Prose
summary: Prose turns plain language into cron, answers questions about the account, and proposes changes that are applied only by a separate, billed request.
links:
  uses: [cronly:price/proseBase]
  see_also: [cronly:concept/schedule, cronly:concept/api-key, dba:concept/broker, dba:concept/provider-link]
---
[`POST /api/prose/{mode}`](cronly:op/post__api_prose__mode) (`to-cron`, `ask` or `change`) takes `{"text":"…","timezone":"UTC"}`.
Quote the maximum first. Questions use read-only tools scoped to the account. A change returns a
proposal: concrete operations, before and after diffs, an explanation, an expiry and an
application quote. Applying it is a separate [`POST /api/changes/{id}/apply`](cronly:op/post__api_changes__id_apply); any configuration
change in between makes it stale. Model text never authorizes anything by itself. The model runs
through devicebasedauth.org's [model broker](dba:concept/broker) and is paid by the user's
[provider link](dba:concept/provider-link) or DBA balance; set up access first with
[`POST /api/prose/access`](cronly:op/post__api_prose_access).
