---
name: Task
about: One independently verifiable outcome an agent can pick up cold
title: ""
labels: ["type:task"]
required: ["Objective", "Touch surface", "Acceptance criteria", "Verification"]
---

## Objective
<one independently verifiable outcome; delivery may take one or several PRs, or a piece of evidence>

## Working (omit if already recorded in the claim or linked work record)
Executor: <provider, exact session and host when available; never invent an identity>
Approach / next action: <one short line; update at meaningful milestones, no approval or clock wait>

## Touch surface
- `<path/to/file>` (`<create|modify|delete|migrate|config|docs|read-only>`) — <what changes, or `- None — <reason>`>

## Context
<relevant facts and source links, such as the route, fixture or owning record>

## Steps
- [ ] 1. <optional when obvious; required when order matters; tick each step when it lands>

## Acceptance criteria
- [ ] AC1: <one atomic observable claim with material input/scope and a pass rule; use plain prose or Given/When/Then>.
- [ ] AC2: <additional applicable risk criterion; remove this example if none applies and record excluded cases with a reason under Out of scope>

## Verification
<exact command, URL or named manual check and expected result. If unknown, name the discovery step>

## Epistemic status (only if applicable)
Assumed: <assumption, owner and consequence if false>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Out of scope
<what this task must not touch; inapplicable risk cases and why>

## Stop and ask if
<when to stop and file a Decide: task instead of guessing>
