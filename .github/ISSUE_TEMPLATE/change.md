---
name: Change request
about: A new capability, improvement, removal or refactor with a real outcome
title: ""
labels: ["type:change"]
required: ["Objective", "Proposed change", "Success criteria", "Acceptance criteria", "Verification"]
---

## Objective
<the outcome and why it matters now, 1–3 sentences>

## Proposed change
Files: <known file or folder to start from, if useful>
<what changes for users or operators; include a relevant route or owning record when it helps locate the work>

## Working (omit facts already in the claim or linked work record)
Executor: <exposed provider/session/host fields missing from the claim; name an accountable owner only if different>
Approach / progress / next action: <one short current note; no approval, clock wait or heartbeat>

## Success criteria
<target or explicit decision rule, evidence source, observation window and when it will be checked. Keep later proof on this issue unless a separately owned or independently managed check is needed>

## Acceptance criteria
- [ ] AC1: <one atomic observable claim with material input/scope and a pass rule; use plain prose or Given/When/Then>.
- [ ] AC2: <additional applicable risk criterion; remove this example if none applies and record excluded cases with a reason under Out of scope>

## Verification
<exact command, URL or named manual check and expected result. If unknown, name the discovery step>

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
