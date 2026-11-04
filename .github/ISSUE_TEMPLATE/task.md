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
<relevant requirements, files, decision records, runbooks and earlier PR links. Native --parent and --blocked-by hold hierarchy/dependencies; cite a parent here only as a substantive requirements source>

## Steps
- [ ] 1. <optional when obvious; required when order matters; tick when complete>

## Working (omit facts already in the claim or linked work record)
Executor: <exposed provider/session/host fields missing from the claim; name an accountable owner only if different>
Approach / progress / next action: <one short current note; no approval, clock wait or heartbeat>

## Acceptance criteria
- [ ] AC1: <one atomic observable claim with material input/scope and a pass rule; use plain prose or Given/When/Then>.
- [ ] AC2: <additional applicable risk criterion; remove this example if none applies and record excluded cases with a reason under Out of scope>

## Verification
<exact command(s), URL or named manual check; report expected/observed result and revision/environment when material. Name it; "the relevant test" is not a check>

## Epistemic status (only if applicable)
Assumed: <assumption, owner and consequence if false>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Out of scope
<what this task must not touch; inapplicable risk cases and why>

## Stop and ask if
<when to stop and file a Decide: task instead of guessing>
