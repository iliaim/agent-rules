---
name: Task
about: One unit of work an agent can pick up cold — one PR or one piece of evidence
title: ""
labels: ["type:task"]
required: ["Objective", "Acceptance criteria", "Verification"]
---

## Objective
<one outcome: one PR or one piece of evidence>

## Context
<links only: parent issue, files, decision records, runbooks, earlier PRs. If this can only start after another task, file it with --blocked-by rather than saying so here>

## Steps
1. <optional when obvious; required when order matters>

## Acceptance criteria
- [ ] AC1: <yes/no, checkable>

## Verification
<exact command(s), URL or check to run — and report the output of. Name it; "the relevant test" is not a check>

## Out of scope
<what this task must not touch>

## Stop and ask if
<when to stop and file a Decide: task instead of guessing>
