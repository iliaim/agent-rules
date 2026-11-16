---
name: Verify (deferred check)
about: A check that can only happen later — after the next run, event or real traffic
title: "Verify: "
labels: ["type:task"]
required: ["What to confirm", "Check when", "How to check"]
---

## What to confirm
<the exact missing AC, or the concrete success target after #N; do not write only "success criteria for #N">

## Check when
<YYYY-MM-DD, or a recognisable event such as "the first production deploy after #N merges" — only a date gets flagged overdue>

## How to check
<target version/deployment, observation window, minimum traffic/sample when material, exact command / URL / observation, and what pass, fail and inconclusive look like>

## Who checks
<who performs the check: a person, a session role or "owner"; `sweep` lists this issue with this line once the Check when date has passed>

## Responsibility and continuation
<check owner or link to the canonical assignment. When the trigger may not occur or the result may be inconclusive, name the next check/review trigger and action; include a deadline or escalation when material. Leave unknown ownership/timing visibly pending instead of guessing>

## If it fails
<reopen the original issue when its original contract was not met; otherwise file a bug linked to the original. No-data is inconclusive, not pass>
