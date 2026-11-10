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
Checked by me: <time (UTC), exact page/command, and what I saw — or "Not reproduced by me">
<material environment/version, inputs and ordered reproduction steps when known; observed frequency if intermittent; links to retained page/log/run/screenshot evidence. Mark unavailable details unverified; omit irrelevant fields>

## Epistemic status (only if applicable)
Verified: <fact, source and observation time>
Assumed: <assumption, owner and consequence if false>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Working (omit if already recorded in the claim or linked work record)
Executor: <provider, exact session and host when available; never invent an identity>
Approach / next action: <one short line; update at meaningful milestones, no approval or clock wait>

## Root cause
<supported cause and source; "unknown yet" is fine when filing. Expand trigger/enabling condition/systemic gap only when useful>

## Working (omit if already recorded in the claim or linked work record)
Executor: <provider, exact session and host when available; never invent an identity>
Approach / next action: <one short line; update at meaningful milestones, no approval or clock wait>

## Acceptance criteria
- [ ] AC1: <one atomic observable claim with material input/scope and a pass rule; use plain prose or Given/When/Then>.
- [ ] AC2: <additional applicable risk criterion; remove this example if none applies and record excluded cases with a reason under Out of scope>
- [ ] AC3: A regression check reproduces the reported failure or precise contract violation on the pre-fix revision and passes on the fix (or: why this is infeasible and the alternative proof)

## Verification
<exact command, URL or named manual check; include scenario, expected/observed result, revision/environment and UTC time when material>

## Incident handling (required for live/P0 incidents)
Impact: <affected users/scope and detection time>
Owner: <incident owner>
Mitigation: <current safe mitigation>
Communication: <who was informed and when>
Recovery proof: <deployment/runtime receipt and follow-up>

## Out of scope
<what the fix must not touch; inapplicable risk cases and why>
