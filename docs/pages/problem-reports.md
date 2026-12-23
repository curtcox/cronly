---
id: cronly:guide/problem-reports
title: Report a problem
summary: "What a problem report from the workspace or a terminal holds, who can read it, how long it is kept, and how the operator of a deployment turns reports on."
lead: Tell the people who run this site that something went wrong. You see exactly what is sent, and nothing is sent until you press Send.
---
Press **Report a problem** at the bottom of the [workspace](/app.html), or accept the offer the page makes after something breaks. It works signed out. If there is no button, this deployment takes no reports.

## What a report holds

- the release of cronly, the page's address without anything after `?` or `#`, your browser, language and screen size
- the last steps you took, by fixed names: which page you opened and which kind of button you pressed
- the API requests the page made: the route, how it ended, its error code and Cloudflare's request ID
- errors: their kind, code and place in cronly's program, not their text
- for a failed [run](cronly:concept/run) you looked at: its outcome, HTTP status, and its ID or scheduled time
- what you write yourself

It never holds secrets, variables, a job's input or output, or the names of your jobs, actions, variables and secrets, unless you type them. Sign-in tokens, API keys and trigger tokens are removed. Ordinary words can't be recognized as private, so read the report before you send it.

## Who can read it

It is encrypted on your device to the key of the people who run the deployment, and carried by [SubEtha](https://subetha.us), which can't open it. SubEtha sees when it was sent, its size, which topic it is for and your network address, which it keeps only as a keyed hash for less than two days. The dialog says how many days a report is kept. To have one deleted sooner, give its number to the people who run the site. You can send 5 an hour and 20 a day from one device, free of charge.

## From a terminal

`node scripts/dba-terminal.mjs` offers a report after a fault, and `node scripts/dba-terminal.mjs --report` makes one. Both print the report and ask before sending. They need a person at the terminal: a script or an agent is never asked, and nothing is sent.

## Turning reports on

A deployment takes no reports until its operator gives it a topic of their own:

1. Run `subetha reports init @you/cronly-reports`. It keeps the private key on your device and prints the topic and the public key.
2. Add the days the topic keeps a report, and set the result as the variable `PROBLEM_REPORTS`. The deployment workflow reads it from the repository variable `CRONLY_PROBLEM_REPORTS`:

```json
{ "topic": "@you/cronly-reports", "key": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" }, "days": 30 }
```

A private key (`d`), an unknown field or a missing one turns reports off, and stops the deployment workflow. Never commit the topic: a fork would send its people's reports to you. Reading reports is described in [SubEtha's guide](https://subetha.us/docs/).
