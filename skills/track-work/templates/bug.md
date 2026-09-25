---
name: Bug
about: Something is broken or wrong (including a live incident)
title: ""
labels: ["type:bug"]
required: ["What is wrong", "Expected", "Impact", "Acceptance criteria", "Verification"]
---

## What is wrong
<observed behaviour, where (URL / page / job / file), since when>

## Expected
<what should happen instead>

## Impact
<who or what is affected. Broken for users right now (seen by you, or reported and you can't check)? → priority:P0. Checked and working? → no P0; say when it will be re-checked>

## Evidence
Checked by me: <time (UTC) and what I saw on the exact page/command reported — or "Not reproduced by me">
<links to the page / log / run / screenshot; steps to reproduce if known>

## Root cause
<trigger · enabling condition · systemic gap — "unknown yet" is fine when filing>

## Acceptance criteria
- [ ] AC1: <observable result once fixed>
- [ ] AC2: A regression test or check fails before the fix and passes after (or: why that is not feasible)

## Verification
<exact command, URL or check that proves it>

## Out of scope
<what the fix must not touch>
