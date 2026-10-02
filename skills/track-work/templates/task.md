---
name: Task
about: One independently verifiable outcome an agent can pick up cold
title: ""
labels: ["type:task"]
required: ["Objective", "Acceptance criteria", "Verification"]
---

## Objective
<one independently verifiable outcome; delivery may take one or several PRs, or a piece of evidence>

## Context
<links only: parent issue, files, decision records, runbooks, earlier PRs. If this can only start after another task, file it with --blocked-by rather than saying so here>

## Steps
1. <optional when obvious; required when order matters>

## Acceptance criteria
- [ ] AC1: Given <material precondition/input and scope>, when <actor/action>, then <one observable result> meets <threshold/pass rule>.
- [ ] AC2: <applicable risk case or n/a with a reason>

## Verification
<exact command(s), URL or named manual check; report expected/observed result and revision/environment when material. Name it; "the relevant test" is not a check>

## Epistemic status (only if applicable)
Assumed: <assumption, owner and consequence if false>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Out of scope
<what this task must not touch>

## Stop and ask if
<when to stop and file a Decide: task instead of guessing>
