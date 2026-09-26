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
<links to the page / log / run / screenshot; steps to reproduce if known>

## Epistemic status (only if applicable)
Verified: <fact, source and observation time>
Assumed: <assumption, owner and consequence if false>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Root cause
<trigger · enabling condition · systemic gap — "unknown yet" is fine when filing>

## Acceptance criteria
- [ ] AC1: Given <material precondition/input and scope>, when <actor/action>, then <one observable result> meets <threshold/pass rule>.
- [ ] AC2: <applicable negative, boundary, permission, state, retry, accessibility or recovery case — or n/a with a reason>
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
<what the fix must not touch>
