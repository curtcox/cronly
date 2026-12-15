---
title: Action
summary: An action is what a job does when it runs, an HTTP request or a bundled JavaScript module, saved by name and filled in from templates.
links:
  see_also: [cronly:concept/job, cronly:concept/variable]
---
Save an HTTP action with a method, URL, headers and an optional body, or a bundled JavaScript
ES module. Names use lowercase letters, numbers and hyphens, up to 64 characters.

Templates fill in values when the action runs: `{{var.base-url}}`, `{{secret.api-token}}`,
`{{run.id}}`, `{{run.scheduled_at}}`, `{{run.trigger}}`, `{{job.name}}`, `{{account.id}}` and
`{{input.message}}`. Unknown [variables and secrets](cronly:concept/variable) are refused on save.

A JavaScript action exports `run(ctx)`; `ctx` holds vars, secrets, run, input, job, account and
`fetch`, a counted gateway that follows no redirects. Native networking is off and there is no npm
resolution. Configure 10–30,000 ms of CPU and 0–50 subrequests; both are priced per run.
