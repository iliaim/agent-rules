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
<the measurable outcome this exists for, and when it will be checked. A check that can only happen after release gets its own `new verify --parent <this issue>` child with a Check when>

## Acceptance criteria
- [ ] AC1: <yes/no, checkable at delivery>

## Risk and rollback
<what could go wrong; how to undo it (usually: revert the PR)>

## Out of scope
<what this change must not touch>

Appetite (optional): <e.g. "one PR" — if it outgrows this, stop and re-shape>
