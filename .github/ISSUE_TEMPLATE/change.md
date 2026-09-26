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

## Success criteria
<target or explicit decision rule, evidence source, observation window and when it will be checked. A check that depends materially on production data/configuration, migrations, external services, traffic, performance or monitoring gets its own `new verify --parent <this issue>` child with a Check when, target version, pass/fail/inconclusive rule and failure route>

## Acceptance criteria
- [ ] AC1: Given <material precondition/input and scope>, when <actor/action>, then <one observable result> meets <threshold/pass rule>.
- [ ] AC2: <applicable negative, boundary, permission, state, retry, accessibility or recovery case — or n/a with a reason>

## Risk and rollback
<what could go wrong; rollback trigger and exact mechanism, including data/configuration implications and the forward-fix path. A PR revert is not universal>

## Epistemic status (only if applicable)
Assumed: <assumption, owner and consequence if false>
Decided: <chosen interpretation, decider/date/link>
Open: <question or blocker and resolution trigger>
Evidence limits: <what the current evidence cannot establish>

## Out of scope
<what this change must not touch>

Appetite (optional): <e.g. "one PR" — if it outgrows this, stop and re-shape>
