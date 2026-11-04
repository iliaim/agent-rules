---
name: Change request
about: A new capability, improvement, removal or refactor with a real outcome
title: ""
labels: ["type:change"]
required: ["Objective", "Proposed change", "Success criteria", "Acceptance criteria"]
---

## Objective
<the outcome and why it matters now, 1–3 sentences>

## Proposed change
<what changes for users or operators — not how to build it>

## Working (omit facts already in the claim or linked work record)
Executor: <exposed provider/session/host fields missing from the claim; name an accountable owner only if different>
Approach / progress / next action: <one short current note; no approval, clock wait or heartbeat>

## Success criteria
<target or explicit decision rule, evidence source, observation window and when it will be checked. A check that depends materially on production data/configuration, migrations, external services, traffic, performance or monitoring gets its own `new verify --parent <this issue>` child with a Check when, target version, pass/fail/inconclusive rule and failure route>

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
