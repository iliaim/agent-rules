---
name: Verify (deferred check)
about: A check that can only happen later — after the next run, event or real traffic
title: "Verify: "
labels: ["type:task"]
required: ["What to confirm", "Check when", "How to check"]
---

## What to confirm
<the remaining AC numbers or a copy of the parent success target for #N. When both remain, put the success target on a separate line>

## Check when
<YYYY-MM-DD, or a recognisable event such as "the first production deploy after #N merges" — only a date gets flagged overdue>

## How to check
<target version/deployment, observation window, minimum traffic/sample when material, exact command / URL / observation, and what pass, fail and inconclusive look like>

## Who checks
<person, role or canonical assignment. If the check cannot run as planned or is inconclusive, name when they revisit it and what they do next>

## If it fails
<reopen the original issue when its original contract was not met; otherwise file a bug linked to the original. No-data is inconclusive, not pass>
