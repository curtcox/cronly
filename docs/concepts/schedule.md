---
title: Schedule
summary: A schedule is a five-field cron expression in an IANA time zone; runs start within seconds of the scheduled minute.
links:
  see_also: [cronly:concept/job, cronly:concept/run]
---
Runs normally start within a few seconds of the scheduled minute. Seconds cron is refused.
Preview the next five fires before saving.

When the clocks go back, a schedule that lists its hours and minutes (`0,30 1 * * *`) runs once for
each listed time, and one with `*` or a step (`0 * * * *`) runs in both repeated hours. When they go
forward, a listed time that is skipped runs right after the gap, and other schedules skip it.
 A job chooses whether overlapping runs are skipped or allowed, and whether missed runs
are skipped or run once. `GET /api/cron/explain` describes an expression for free.
