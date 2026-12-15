---
title: Trigger
summary: A trigger token runs one job from outside, from a browser page or a GitHub webhook, rate-limited and revocable.
links:
  see_also: [cronly:concept/job, cronly:concept/run, subetha:guide/cronly-webhooks]
---
Create a trigger in a job editor or with [`POST /api/jobs/{name}/triggers`](cronly:op/post__api_jobs__name_triggers). It can run only that
job, has a per-minute rate limit, and can be revoked; the job keeps its one-run-per-minute limit
and its budgets. Never put an API key in a public page: use a trigger.

Webhook input is a small JSON object with string values; missing required fields refuse the run
before it executes. A trigger made with `{"verify":{"github":true}}` runs the job only when
GitHub's `X-Hub-Signature-256` matches, once per delivery, and passes a summary of the event by
id (repository, ref, sender, number, title, state), never the payload. One made with
`{"verify":{"subetha":true}}` runs it from a signed Subetha message
([Cronly job triggers on subetha.us](subetha:guide/cronly-webhooks)).
