---
name: Change request
about: A new capability, improvement, removal or refactor with a real outcome
title: ""
labels: ["type:change"]
required: ["Objective", "Proposed change", "Success criteria", "Acceptance criteria"]
---

## Objective
<the outcome and why it matters now, 1–3 sentences>

## Working (omit if already recorded in the claim or linked work record)
Executor: <provider, exact session and host when available; never invent an identity>
Approach / next action: <one short line; update at meaningful milestones, no approval or clock wait>

## Proposed change
<what changes for users or operators — not how to build it>

## Working (omit if already recorded in the claim or linked work record)
Executor: <provider, exact session and host when available; never invent an identity>
Approach / next action: <one short line; update at meaningful milestones, no approval or clock wait>

## Success criteria
<target or explicit decision rule, evidence source, observation window and when it will be checked. Keep later proof as an unchecked criterion with its review trigger; create a `Verify:` child only when it needs its own owner, worker or independently managed check, following deliver-change>

## Acceptance criteria
- [ ] AC1: <one atomic observable claim with material input/scope and a pass rule; use plain prose or Given/When/Then>.
- [ ] AC2: <additional applicable risk criterion; remove this example if none applies and record excluded cases with a reason under Out of scope>

## Risk and rollback
<what could go wrong; rollback trigger and exact mechanism, including data/configuration implications and the forward-fix path. A PR revert is not universal>

## Epistemic status (only if applicable)
Assumed: <assumption, owner and consequence if false>
Decided: <chosen interpretation, decider/date/link>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Out of scope
<what this change must not touch; inapplicable risk cases and why>

Appetite (optional): <e.g. "one PR" — if it outgrows this, stop and re-shape>
