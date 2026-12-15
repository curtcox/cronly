---
title: Schedule
summary: A schedule is a five-field cron expression in an IANA time zone; runs start within seconds of the scheduled minute.
links:
  see_also: [cronly:concept/job, cronly:concept/run]
---
Runs normally start within a few seconds of the scheduled minute. Time zones and daylight saving
follow the pinned croner engine; preview the next five fires before saving. Seconds cron is
refused. A job chooses whether overlapping runs are skipped or allowed, and whether missed runs
are skipped or run once. `GET /api/cron/explain` describes an expression for free.
