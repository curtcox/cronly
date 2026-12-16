---
id: cronly:guide/getting-started
title: Documentation
summary: "Define an action, then decide when it runs: templates, GitHub and Subetha webhooks, schedules and failures, JavaScript, retention and export."
lead: Define an action, then decide when it runs.
search: true
links:
  explains: [cronly:concept/action, cronly:concept/job, cronly:concept/schedule, cronly:concept/run, cronly:concept/trigger]
---
[API reference](/docs/api/) · [Concepts](/docs/concepts/) · [API and agent guide](/docs/agents.html)

## Getting started

1. Sign in with your invitation and add prepaid credit on Account. The minimum is $5; card payment costs, and any top-up fee tally charges, are shown on top before you pay.
2. Save an HTTP [action](cronly:concept/action) with a method, URL, headers and optional body. Or save a bundled JavaScript ES module.
3. Create a [job](cronly:concept/job) referencing that action. Use a five-field cron and an IANA time zone, or leave cron blank for on-demand and webhook use.
4. Review the quote before saving or running. Set a daily and monthly budget. Inspect Runs for the outcome and charge.

## Templates

```
{{var.base-url}}
{{secret.api-token}}
{{run.id}}  {{run.scheduled_at}}  {{run.trigger}}
{{job.name}}  {{account.id}}  {{input.message}}
```

Total account definitions are bounded to 1 MB. Names use lowercase letters, numbers and hyphens, up to 64 characters. Unknown variables and secrets are rejected on save. Webhook input is a small JSON object with string values; missing fields refuse the run before execution.

## GitHub webhooks

Create a [trigger](cronly:concept/trigger) with `{"verify":{"github":true}}` ([POST /api/jobs/{name}/triggers](cronly:op/post__api_jobs__name_triggers)). Put its `url` and `github_secret` (shown once) in the repository's webhook settings, content type `application/json`. cronly runs the job only when `X-Hub-Signature-256` matches, once per `X-GitHub-Delivery`, accepts bodies up to 1 MiB, answers `ping` without running, and passes a summary by id, never the payload: `{{input.github_event}}`, `github_action`, `github_repository_id`, `github_repository`, `github_ref`, `github_after`, `github_sender_id`, and for pull requests, issues, releases and workflow runs `github_number`, `github_title`, `github_state`, `github_head_sha`.

To act on GitHub from a job, use the `github` action, which goes through devicebasedauth.org with the job's own credential, so cronly holds no GitHub token ([Building with GitHub](dba:guide/github)).

## Subetha webhooks

A trigger made with `{"verify":{"subetha":true}}` returns a `url` and `subetha_secret`. Configure a Subetha webhook endpoint with `format:cronly` and that URL and secret ([Cronly job triggers](subetha:guide/cronly-webhooks) on subetha.us). Only fresh `X-Subetha-Signature` HMACs over the exact body run the job, once per signed message id; `{{input.subetha_message}}` holds the original message JSON (up to 8 KiB) and `{{input.subetha_message_id}}` its id.

## Schedules and failures

Runs normally start within a few seconds of the scheduled minute. Time zones and daylight saving follow the pinned croner engine; preview the next five fires. Seconds cron is rejected. Overlap may skip or allow. Missed runs may skip or run once. Up to three immediate retries are separately reserved and billed. A revoked or expired API key, exhausted budget or missing required input ends that retry.

Insufficient funds or budgets pause a schedule. New money in your cronly allowance at tally resumes balance-paused schedules (at the next lease renewal, or within an hour); budget windows reset at UTC day/month boundaries. An HTTP schedule that requires webhook input pauses with `missing_input` and records one free history entry. Correct the action and save the job to resume, or leave cron blank for on-demand and webhook use. Manual runs can still supply input while that schedule is paused. Queue delivery is deduplicated before external execution. An uncertain or lost result expires at the held maximum; a redelivery does not repeat a claimed external call. Downstream services should also use the run ID as an idempotency key.

## JavaScript

```js
export default async function run(ctx) {
  const response = await ctx.fetch(ctx.vars["base-url"]);
  console.log("status", response.status);
  return { status: response.status };
}
```

`ctx` contains `vars`, `secrets`, `run`, `input`, `job`, `account` and `fetch`. No npm resolution: bundle dependencies yourself. Native networking is disabled. `ctx.fetch` uses a counted gateway and follows no redirects automatically. Configure 10–30,000 ms of CPU and 0–50 subrequests. Logs and return values are bounded and redacted.

## Retention and export

Run logs retain at most 30 days or the latest 1,000 runs per job. Logs total at most 16 KB including metadata. Ledger and audit history are permanent, with cursor pagination. Export config JSON on Account ([GET /api/config](cronly:op/get__api_config)), or runs as paged NDJSON ([GET /api/runs](cronly:op/get__api_runs)); filter by job for complete retained log pages. Secret values cannot be exported.

[API and agent guide →](/docs/agents.html)
