---
title: API key and scopes
summary: An API key carries scopes (account:read, read, run, change, prose, secrets:write), an optional daily spend cap and an expiry within a year.
links:
  see_also: [cronly:concept/prose, dba:concept/credential, dba:concept/dpop-proof]
---
Create a key on Account (or with [POST /api/keys](cronly:op/post__api_keys)) and send `Authorization: ApiKey crk_…`. Scopes are `account:read`,
`read`, `run`, `change`, `prose` and `secrets:write`. Keys may have UTC daily spend caps and expire
within one year; sessions manage keys, delegated keys cannot.

Instead of a copyable key, a device can hold a [devicebasedauth.org credential](dba:concept/credential) whose private key
never leaves it: actions `cronly:read`, `cronly:run`, `cronly:change`, `cronly:prose` and
`cronly:secrets:write` become the same scopes, and a grant's monthly spend cap becomes the
credential's cap. AI clients can connect to `/mcp` over OAuth the same way, with a
[connector token](dba:concept/sign-in) from devicebasedauth.org.
