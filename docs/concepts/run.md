---
title: Run
summary: A run is one execution of a job's action, with its outcome, charge, bounded logs and up to three separately billed retries.
links:
  see_also: [cronly:concept/job, cronly:concept/trigger]
---
Inspect Runs for each outcome and its charge. Up to three immediate retries are reserved and
billed separately; a revoked or expired API key, an exhausted budget or missing required input
ends the retries. Delivery is deduplicated before the external call, and an uncertain result
expires at the held maximum, so a redelivery never repeats a claimed call. Downstream services
should also use the run ID as an idempotency key.

Run logs keep at most 30 days or the latest 1,000 runs per job, at most 16 KB each including
metadata. The ledger and audit history are permanent. Runs export as paged NDJSON.
